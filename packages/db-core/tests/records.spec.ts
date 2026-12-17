import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  discardChanges, getRecord, putRecord, withRecords, withRecordsOnClient, type Pool, type PoolClient, type Records,
} from '../src/index.ts';
import { decode, encode, scopedCodec } from '../src/record-codec.ts';
import { organiser } from './fixtures.ts';

const key = randomBytes(32);
const service = 'events';
const scope = [service, organiser.tenant, organiser.campus];
const bindings = 'rmzRuntimeReceiptBindings';

describe('structured record encoding', () => {
  it('preserves user content and types without prototype mutation or reserved data fields', () => {
    const payload = {
      __version: 1, tag: 'date', data: ['undefined'], missing: undefined, negative: -0,
      raw: Buffer.from([0, 255]), at: new Date('2026-12-16T00:00:00Z'),
      grouped: new Map([[10n, new Set([0n, 1n, 2n ** 100n])]]),
      dict: Object.assign(Object.create(null), { key: false, other: null }),
      proto: Object.fromEntries([['__proto__', { x: 1 }]]),
    };
    const result = decode(encode(payload)) as typeof payload;
    expect(result).toStrictEqual(payload);
    expect(Object.getPrototypeOf(result.proto)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(result.dict)).toBeNull();
    expect(Object.hasOwn(result.proto, '__proto__')).toBe(true);
    expect(result.raw).not.toBe(payload.raw);
    expect(result.grouped).not.toBe(payload.grouped);
  });

  it('never executes getters, instances, callbacks or a toJSON hook', () => {
    const action = vi.fn();
    const getter = Object.defineProperty({}, 'secret', { get: action, enumerable: true });
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    for (const bad of [action, { toJSON: action }, getter, Promise.resolve(1), new (class Model {})(),
      Infinity, NaN, Symbol('x'), { [Symbol('test')]: true }, cyclic, new Array(3), /x/, new Date(NaN)]) {
      expect(() => encode(bad)).toThrow();
    }
    expect(action).not.toHaveBeenCalled();
  });

  it('rejects unknown versions, invalid tokens and lossy encodings', () => {
    for (const text of ['{}', '[2,0]', '[1,["bad"]]', '[1,["date","bad"]]', '[1,["undefined",true]]',
      '[1,["object",[["x",1],["x",2]]]]', '[1,["set",[1,1]]]', '[1,["buffer","**"]]', '[1,{}]']) {
      expect(() => decode(Buffer.from(text))).toThrow('Invalid repository value');
    }
  });
});

describe('scope and purpose separation', () => {
  it('binds derived secrets, keyed indexes and sealed values to service, tenant, campus and purpose', () => {
    const here = scopedCodec(key, scope);
    const secret = here.secret('purpose');
    const value = { order: 'hidden' };
    const sealed = here.seal('purpose', value);
    expect(secret).toHaveLength(32);
    expect(here.secret('purpose')).toEqual(secret);
    expect(here.secret('other')).not.toEqual(secret);
    expect(sealed).not.toEqual(here.seal('purpose', value));
    expect(here.open('purpose', sealed)).toEqual(value);
    expect(() => here.open('other', sealed)).toThrow();
    expect(() => here.open('purpose', sealed + '=')).toThrow();
    expect(() => here.open('purpose', 'AA')).toThrow();
    expect(() => here.secret('')).toThrow();
    const digest = here.identity('Jobs', 'map', 'key');
    expect(here.identity('Jobs', 'set', 'key')).not.toBe(digest);
    for (const index of [0, 1, 2]) {
      const elsewhere = scopedCodec(key, scope.with(index, 'another'));
      expect(elsewhere.secret('purpose')).not.toEqual(secret);
      expect(elsewhere.identity('Jobs', 'map', 'key')).not.toBe(digest);
      expect(() => elsewhere.open('purpose', sealed)).toThrow();
    }
    here.close();
    expect(() => here.secret('purpose')).toThrow();
  });

  it('authenticates collection, kind, opaque index, position, revision and ciphertext', () => {
    const codec = scopedCodec(key, scope);
    const parts = ['Orders', 'map', 'index', 0, 1];
    const bytes = encode(['job', 'private order']);
    const encrypted = codec.encrypt(parts, bytes);
    expect(codec.decrypt(parts, encrypted)).toEqual(bytes);
    for (const i of parts.keys()) expect(() => codec.decrypt(parts.with(i, 'other'), encrypted)).toThrow();
    for (const i of [0, 1, 13, 29]) {
      const changed = Buffer.from(encrypted);
      changed[i] ^= 1;
      expect(() => codec.decrypt(parts, changed)).toThrow();
    }
  });
});

interface Stored {
  collection: string;
  kind: string;
  key_hash: string;
  position: number;
  version: number;
  ciphertext: Buffer;
}

// Scripted query responses expose write parameters and relative statement order.
// Real role isolation and transaction behaviour run in postgres.integration.ts.
function lease(rows: Stored[] = [], missingWrite = false) {
  const writes: Stored[] = [];
  const statements: string[] = [];
  let open = false;
  const query = vi.fn(async (text: string, values: unknown[] = []) => {
    statements.push(text);
    if (text === 'BEGIN') open = true;
    if (text === 'COMMIT' || text === 'ROLLBACK') open = false;
    if (text.includes('FROM rmz_records') && text.includes('SELECT')) {
      const matches = rows.filter(row => values.length === 3
        ? row.collection !== bindings : row.collection === values[3] && (values.length === 4 || row.key_hash === values[4]));
      if (text.includes('DESC')) matches.reverse();
      const selected = text.includes('LIMIT 1') ? matches.slice(0, 1) : matches;
      return { rows: selected, rowCount: selected.length };
    }
    if (/INSERT INTO rmz_records|UPDATE rmz_records/.test(text)) {
      for (let i = 3; i < values.length; i += 6) {
        const [collection, kind, key_hash, position, version, ciphertext] = values.slice(i);
        writes.push({ collection, kind, key_hash, position, version, ciphertext } as Stored);
      }
      return { rowCount: (values.length - 3) / 6 - (missingWrite ? 1 : 0) };
    }
    return { command: text, rowCount: 1 };
  });
  const client = { getTransactionStatus: () => open ? 'T' : 'I', query, release: vi.fn() } as unknown as PoolClient;
  const pool = { connect: vi.fn(async () => client) } as unknown as Pool;
  return { query, pool, client, statements, writes };
}

describe('transactional collections', () => {
  it('round trips individual rows and only updates and deletes changed items', async () => {
    const first = lease();
    const entity = { count: 1 };
    const old = await withRecords(first.pool, organiser, service, key, async records => {
      expect(records.client).toBe(first.client);
      expect(records.map('Jobs')).toBe(records.map('Jobs'));
      records.map('Jobs').set('job', entity).set('other', { count: 7 });
      records.set('Roles').add('front').add('back');
      records.list('Events').push('first', 'second');
      return records;
    });
    expect(first.writes).toHaveLength(6);
    expect(first.statements.findIndex(text => text.includes('advisory_xact_lock'))).toBeLessThan(
      first.statements.findIndex(text => text.includes('FROM rmz_records')));
    expect(() => old.secret('label')).toThrow();
    expect(() => old.client).toThrow();
    expect(() => old.map('Jobs')).toThrow();
    entity.count++;
    const second = lease(first.writes);
    await withRecords(second.pool, organiser, service, key, async r => {
      const jobs = r.map<string, typeof entity>('Jobs');
      expect(jobs.get('job')).toEqual({ count: 1 });
      jobs.get('job')!.count++;
      expect([...r.set('Roles')]).toEqual(['front', 'back']);
      r.set('Roles').delete('front');
      expect(r.list('Events').pop()).toBe('second');
    }, async () => {
      expect(second.writes).toHaveLength(1);
      expect(second.statements).not.toContain('COMMIT');
    });
    expect(second.writes[0]).toMatchObject({ version: 2, key_hash: first.writes[0].key_hash });
    expect(second.statements.filter(s => s.includes('DELETE FROM rmz_records'))).toHaveLength(2);
    expect(second.statements.at(-1)).toBe('COMMIT');
  });

  it('rejects invalid configuration before leasing and a bare client before SQL', async () => {
    const f = lease();
    for (const invalid of [new Uint8Array(0), new Uint8Array(31), new Uint8Array(33)]) {
      await expect(withRecords(f.pool, organiser, service, invalid, vi.fn())).rejects.toThrow();
    }
    await expect(withRecords(f.pool, organiser, 'private/db', key, vi.fn())).rejects.toThrow();
    await expect(withRecordsOnClient(f.client, organiser, service, key, vi.fn())).rejects.toThrow();
    expect(f.pool.connect).not.toHaveBeenCalled();
    expect(f.query).not.toHaveBeenCalled();
  });

  it('enforces names, collection types, and individual serializable entities', async () => {
    const f = lease();
    await withRecords(f.pool, organiser, service, key, async r => {
      for (const invalid of ['', 'A'.repeat(64), '1Job', 'Not valid', 'a.b']) expect(() => r.map(invalid)).toThrow();
      r.set('A123_');
      expect(() => r.list('A123_')).toThrow();
      expect(r.map('A'.repeat(63))).toBeInstanceOf(Map);
    });
    for (const stage of [
      (r: Records) => r.list('Bad').push({ f: () => {} }),
      (r: Records) => r.map('Bad').set({ id: 1 }, 1).set({ id: 1 }, 2),
    ]) {
      const failing = lease();
      await expect(withRecords(failing.pool, organiser, service, key, async r => stage(r))).rejects.toThrow();
      expect(failing.statements.at(-1)).toBe('ROLLBACK');
    }
  });

  it('does not run work for a swapped record or commit a missing write', async () => {
    const missing = lease([], true);
    await expect(withRecords(missing.pool, organiser, service, key, async r => r.list('Jobs').push('job'))).rejects.toThrow();
    expect(missing.statements.at(-1)).toBe('ROLLBACK');
    const corrupt = lease([{ ...missing.writes[0], position: 1 }]);
    const callback = vi.fn();
    await expect(withRecords(corrupt.pool, organiser, service, key, callback)).rejects.toThrow();
    expect(callback).not.toHaveBeenCalled();
    expect(corrupt.statements.at(-1)).toBe('ROLLBACK');
  });

  it('batches imports by count and encrypted byte size and rejects a partial batch', async () => {
    const run = async (size: number, data: string, short = false) => {
      const f = lease([], short);
      const pending = withRecords(f.pool, organiser, service, key, async r => {
        for (let i = 0; i < size; i++) r.map('Imports').set(i, data);
      });
      if (short) {
        await expect(pending).rejects.toThrow();
        expect(f.statements.at(-1)).toBe('ROLLBACK');
      } else {
        await pending;
        expect(f.writes).toHaveLength(size);
      }
      return f.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO rmz_records'))
        .map(([, values]) => (values!.length - 3) / 6);
    };
    expect(await run(31, 'small')).toEqual(new Array(31).fill(1));
    expect(await run(32, 'import')).toEqual([32]);
    expect(await run(513, 'import')).toEqual([256, 256, 1]);
    expect(await run(32, 'x'.repeat(65536))).toEqual([15, 15, 2]);
    expect(await run(32, 'short', true)).toEqual([32]);
  });

  it('reads a legacy encrypted binding by its original hash, excluding unrelated journal rows', async () => {
    const codec = scopedCodec(key, scope);
    const legacy = (id: string, position: number) => {
      const hash = codec.identity(bindings, 'map', id);
      const ciphertext = codec.encrypt([bindings, 'map', hash, position, 3], encode([id, 'binding']));
      return { collection: bindings, kind: 'map', key_hash: hash, position, version: 3, ciphertext };
    };
    const first = legacy('old-key', 42);
    const invalid = { ...legacy('damaged', 78), ciphertext: randomBytes(90) };
    const f = lease([first, invalid]);
    const closed = await withRecords(f.pool, organiser, service, key, async r => {
      expect(() => r.map(bindings)).toThrow();
      expect(() => r.set(bindings)).toThrow();
      expect(await getRecord(r, bindings, 'old-key')).toBe('binding');
      expect(await getRecord(r, bindings, 'never-used')).toBeUndefined();
      await putRecord(r, bindings, 'new-key', 'new-binding');
      return r;
    });
    expect(f.statements.some(sql => sql.includes("collection <> 'rmzRuntimeReceiptBindings'"))).toBe(true);
    expect(f.query.mock.calls.some(([sql, values]) => sql.includes('key_hash=$5')
      && values?.[4] === first.key_hash && !values.includes('old-key'))).toBe(true);
    expect(f.writes).toHaveLength(1);
    const row = f.writes[0];
    expect(row).toMatchObject({ collection: bindings, kind: 'map', position: 79, version: 1 });
    expect(decode(codec.decrypt([bindings, 'map', row.key_hash, 79, 1], row.ciphertext)))
      .toEqual(['new-key', 'new-binding']);
    await expect(getRecord(closed, bindings, 'old-key')).rejects.toThrow();
    await expect(putRecord(closed, bindings, 'new-key', true)).rejects.toThrow();
    expect(() => discardChanges(closed)).toThrow();
    await expect(withRecords(f.pool, organiser, service, key, r => getRecord(r, bindings, 'damaged'))).rejects.toThrow();
    await expect(withRecords(f.pool, organiser, service, randomBytes(32), vi.fn())).rejects.toThrow();
    codec.close();
  });

  it('abandons only unflushed domain state and rejects invalid keys or a copied capability', async () => {
    const f = lease();
    await withRecords(f.pool, organiser, service, key, async r => {
      const other = 'Orders' as typeof bindings;
      await expect(getRecord(r, other, 'a')).rejects.toThrow();
      await expect(putRecord(r, other, 'a', 'b')).rejects.toThrow();
      await expect(getRecord(r, bindings, '')).rejects.toThrow();
      await expect(putRecord(r, bindings, 'a', undefined)).rejects.toThrow();
      await expect(putRecord({ ...r }, bindings, 'a', 'b')).rejects.toThrow();
      const retained = r.map('Orders').set(1, { state: 'refused' });
      discardChanges(r);
      retained.set(2, { state: 'too-late' });
      expect(() => r.list('Orders')).toThrow();
      await putRecord(r, bindings, 'a', 'b');
    });
    expect(f.writes).toHaveLength(1);
    expect(f.writes[0].collection).toBe(bindings);
    expect(f.statements.at(-1)).toBe('COMMIT');
  });
});
