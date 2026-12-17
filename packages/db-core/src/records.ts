import { authority, type Authority } from '@rmz/contracts/core';
import type { Pool, PoolClient } from 'pg';
import { withScope } from './index.ts';
import { authorityFingerprint, decode, encode, scopedCodec } from './record-codec.ts';

export type { Pool, PoolClient } from 'pg';
export const recordsMigrationUrl = new URL('../migrations/002.sql', import.meta.url);

export interface Records {
  readonly client: PoolClient;
  readonly actor: Authority;
  readonly service: string;
  map<K, V>(name: string): Map<K, V>;
  list<V>(name: string): V[];
  set<V>(name: string): Set<V>;
  secret(purpose: string): Buffer;
  seal(purpose: string, value: unknown): string;
  open<T>(purpose: string, encoded: string): T;
}

type Collection =
  | { kind: 'map'; data: Map<unknown, unknown> }
  | { kind: 'set'; data: Set<unknown> }
  | { kind: 'list'; data: unknown[] };
interface Row {
  collection: string;
  kind: Collection['kind'];
  key_hash: string;
  position: number;
  version: number;
}
type Stored = Row & { ciphertext: Buffer };

// The runtime's append-only receipt index is never exposed as a mutable
// collection. Use the original lease so a copied or stale context cannot flush.
const bindings = 'rmzRuntimeReceiptBindings';
const access = Symbol('lease');
interface Lease extends Records {
  [access](source: Records): {
    get(key: string): Promise<unknown>;
    put(key: string, value: unknown): Promise<void>;
    discard(): void;
  };
}
export async function getRecord<V>(records: Records, name: typeof bindings, key: string): Promise<V | undefined> {
  ensure(name === bindings);
  return await (records as Lease)[access](records).get(key) as V | undefined;
}
export async function putRecord<V>(records: Records, name: typeof bindings, key: string, value: V): Promise<void> {
  ensure(name === bindings && value !== undefined);
  await (records as Lease)[access](records).put(key, value);
}
/** Permanently abandon this lease's domain flush after ROLLBACK TO SAVEPOINT. */
export function discardChanges(records: Records): void {
  (records as Lease)[access](records).discard();
}

function ensure(condition: unknown): asserts condition {
  if (!condition) throw new Error('Repository scope or record unavailable');
}
function identity(row: Row) {
  return [row.collection, row.kind, row.key_hash, row.position, row.version];
}

// Keep small command writes simple. On imports cap both bind count and the
// aggregate ciphertext per statement. A single larger entity travels alone.
async function insertRows(client: PoolClient, scope: string[], rows: Stored[]) {
  const limit = rows.length >= 32 ? 256 : 1;
  for (let start = 0; start < rows.length;) {
    const params: (string | number | Buffer)[] = [...scope];
    const tuples: string[] = [];
    let bytes = 0;
    while (start < rows.length && tuples.length < limit) {
      const row = rows[start];
      bytes += row.ciphertext.length;
      if (tuples.length && bytes > 1024 * 1024) break;
      const placeholders = [...identity(row), row.ciphertext].map(value => '$' + params.push(value));
      tuples.push('($1,$2,$3,' + placeholders.join(',') + ')');
      start++;
    }
    const result = await client.query(`INSERT INTO rmz_records
      (service_id, tenant_id, campus_id, collection, kind, key_hash, position, version, ciphertext)
      VALUES ${tuples.join(',')}`, params);
    ensure(result.rowCount === tuples.length);
  }
}

function repository(client: PoolClient, actor: Authority, service: string, root: Buffer) {
  const scope = [service, actor.tenant, actor.campus];
  const codec = scopedCodec(root, scope);
  const collections = new Map<string, Collection>();
  const original = new Map<string, Row & { plain: Buffer }>();
  let live = true;
  let discarded = false;

  function collection(name: string, kind: Collection['kind']) {
    ensure(live && !discarded && name !== bindings && typeof name === 'string' && /^[a-zA-Z][a-zA-Z0-9_]{0,62}$/.test(name));
    let current = collections.get(name);
    if (!current) {
      if (kind === 'map') current = { kind, data: new Map() };
      else if (kind === 'set') current = { kind, data: new Set() };
      else if (kind === 'list') current = { kind, data: [] };
      else throw new Error('Invalid record collection');
      collections.set(name, current);
    }
    ensure(current.kind === kind);
    return current;
  }

  const records: Lease = Object.freeze({
    get client() { ensure(live); return client; },
    [access](source: Records) {
      ensure(live && source === records && client.getTransactionStatus() === 'T');
      return { get, put, discard() { discarded = true; } };
    },
    actor, service,
    map: <K, V>(name: string) => collection(name, 'map').data as Map<K, V>,
    set: <V>(name: string) => collection(name, 'set').data as Set<V>,
    list: <V>(name: string) => collection(name, 'list').data as V[],
    secret: codec.secret, seal: codec.seal, open: codec.open,
  });

  function authenticate(raw: Stored) {
    // pg returns int8 as text. Require a lossless conversion before authenticating.
    const { collection: name, kind, key_hash: hash } = raw;
    const row = { collection: name, kind, key_hash: hash, position: Number(raw.position), version: Number(raw.version) };
    ensure(Number.isSafeInteger(row.position) && row.position >= 0 && Number.isSafeInteger(row.version) && row.version > 0);
    const plain = codec.decrypt(identity(row), raw.ciphertext);
    const tuple = decode(plain);
    ensure(Array.isArray(tuple) && tuple.length === (kind === 'set' ? 1 : 2));
    const [key, value] = tuple;
    ensure(codec.identity(name, kind, key) === hash);
    return { row, plain, key, value };
  }

  async function get(key: string) {
    ensure(live && typeof key === 'string' && key.length > 0);
    const hash = codec.identity(bindings, 'map', key);
    const { rows } = await client.query<Stored>(`
      SELECT collection, kind, key_hash, position, version, ciphertext FROM rmz_records
       WHERE service_id=$1 AND tenant_id=$2 AND campus_id=$3 AND collection=$4 AND key_hash=$5`,
    [...scope, bindings, hash]);
    if (rows.length === 0) return undefined;
    const item = authenticate(rows[0]);
    ensure(rows.length === 1 && item.row.collection === bindings && item.row.kind === 'map'
      && item.key === key && item.value !== undefined);
    return item.value;
  }

  async function put(key: string, value: unknown) {
    ensure(live && typeof key === 'string' && key.length > 0);
    const hash = codec.identity(bindings, 'map', key);
    const plain = encode([key, value]);
    const { rows } = await client.query<{ position: string }>(`
      SELECT position FROM rmz_records WHERE service_id=$1 AND tenant_id=$2 AND campus_id=$3
        AND collection=$4 ORDER BY position DESC LIMIT 1`, [...scope, bindings]);
    const position = rows.length ? Number(rows[0].position) + 1 : 0;
    ensure(live && Number.isSafeInteger(position) && position >= 0);
    const row: Row = { collection: bindings, kind: 'map', key_hash: hash, position, version: 1 };
    await insertRows(client, scope, [{ ...row, ciphertext: codec.encrypt(identity(row), plain) }]);
  }

  async function load() {
    const { rows } = await client.query<Stored>(`
      SELECT collection, kind, key_hash, position, version, ciphertext FROM rmz_records
       WHERE service_id=$1 AND tenant_id=$2 AND campus_id=$3 AND collection <> 'rmzRuntimeReceiptBindings'
       ORDER BY collection, position`, scope);
    if (!rows.length) {
      // A scope containing only receipts must still reject a wrong key before
      // work runs. Authenticate one indexed row without populating a collection.
      const witness = await client.query<Stored>(`
        SELECT collection, kind, key_hash, position, version, ciphertext FROM rmz_records
         WHERE service_id=$1 AND tenant_id=$2 AND campus_id=$3 AND collection=$4
         ORDER BY position LIMIT 1`, [...scope, bindings]);
      if (witness.rows.length) {
        const { row } = authenticate(witness.rows[0]);
        ensure(row.collection === bindings && row.kind === 'map');
      }
    }
    for (const raw of rows) {
      const { row, plain, key, value } = authenticate(raw);
      const { collection: name, kind, key_hash: hash } = row;
      ensure(!original.has(hash));
      const target = collection(name, kind);
      if (target.kind === 'map') target.data.set(key, value);
      else if (target.kind === 'set') target.data.add(key);
      else {
        ensure(key === target.data.length && key === row.position);
        target.data.push(value);
      }
      original.set(hash, { ...row, plain });
    }
  }

  // Snapshot all entities synchronously before the first write. Retained domain
  // references cannot mutate an in-flight write. A deletion leaves stable order
  // tokens on surviving map/set rows. Lists are explicitly addressed by index.
  async function flush() {
    if (discarded) return;
    const inserted: Stored[] = [];
    const updated: Stored[] = [];
    const removed = new Map(original);
    const seen = new Set<string>();
    for (const [name, { kind, data }] of collections) {
      let ordinal = 0;
      for (const [key, value] of data.entries()) {
        const hash = codec.identity(name, kind, key);
        ensure(!seen.has(hash));
        seen.add(hash);
        const prior = original.get(hash);
        const position = Math.max(ordinal, prior?.position ?? 0);
        ordinal = position + 1;
        removed.delete(hash);
        const plain = encode(kind === 'set' ? [key] : [key, value]);
        if (prior && prior.position === position && prior.plain.equals(plain)) continue;
        const row = { collection: name, kind, key_hash: hash, position, version: (prior?.version ?? 0) + 1 };
        ensure(Number.isSafeInteger(position) && Number.isSafeInteger(row.version));
        (prior ? updated : inserted).push({ ...row, ciphertext: codec.encrypt(identity(row), plain) });
      }
    }
    for (const row of removed.values()) {
      const deleted = await client.query(`
        DELETE FROM rmz_records WHERE service_id=$1 AND tenant_id=$2 AND campus_id=$3
          AND collection=$4 AND key_hash=$5 AND version=$6`, [...scope, row.collection, row.key_hash, row.version]);
      ensure(deleted.rowCount === 1);
    }
    await insertRows(client, scope, inserted);
    for (const row of updated) {
      const written = await client.query(`UPDATE rmz_records
        SET position=$7, version=$8, ciphertext=$9, updated_at=statement_timestamp()
        WHERE service_id=$1 AND tenant_id=$2 AND campus_id=$3
          AND collection=$4 AND kind=$5 AND key_hash=$6 AND version=$8::bigint-1`,
      [...scope, ...identity(row), row.ciphertext]);
      ensure(written.rowCount === 1);
    }
  }

  function close() {
    live = false;
    codec.close();
    original.clear();
    collections.clear();
  }
  return { records, load, flush, close };
}

function configuration(actor: Authority, service: string, key: Uint8Array) {
  ensure(typeof service === 'string' && /^[a-z][a-z0-9-]{0,62}$/.test(service));
  ensure(key instanceof Uint8Array && key.byteLength === 32);
  const verified = authority.parse(actor);
  Object.freeze(verified.permissions);
  return { actor: Object.freeze(verified), root: Buffer.from(key) };
}

type Work<T> = (records: Records) => Promise<T>;
type Check = () => Promise<void>;

async function operate<T>(client: PoolClient, actor: Authority, service: string, root: Buffer,
  work: Work<T>, beforeCommit?: Check) {
  ensure(client.getTransactionStatus() === 'T');
  const binding = await client.query(`
    SELECT set_config('app.service_id', service_id, true),
           set_config('app.repository', current_user, true)
      FROM rmz_repository_roles
     WHERE role_name = current_user AND current_user = session_user AND service_id = $1
       AND current_setting('transaction_isolation') = 'read committed'
       AND current_setting('transaction_read_only') = 'off' AND NOT pg_is_in_recovery()
       AND nullif(current_setting('app.repository', true), '') IS NULL
       AND nullif(current_setting('app.service_id', true), '') IS NULL
       AND current_setting('app.tenant_id', true) = $2
       AND current_setting('app.campus_id', true) = $3
       AND current_setting('app.actor_id', true) = $4
       AND current_setting('app.resource_id', true) = $5
       AND current_setting('app.role', true) = $6
       AND current_setting('app.shift_id', true) = $7
       AND current_setting('app.grant_id', true) = $8
       AND current_setting('app.grant_version', true) = $9
       AND current_setting('app.authority_fingerprint', true) = $10
       AND NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname=current_user AND (rolsuper OR rolbypassrls))
       AND NOT EXISTS (SELECT FROM pg_catalog.pg_class WHERE relrowsecurity AND pg_has_role(relowner,'MEMBER'))`,
  [service, actor.tenant, actor.campus, actor.principal, actor.resource, actor.role,
    actor.shiftId ?? '', actor.grantId, String(actor.grantVersion), authorityFingerprint(actor)]);
  ensure(binding.rowCount === 1);
  // The next READ COMMITTED statement sees the preceding lock holder's commit.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [JSON.stringify([service, actor.tenant, actor.campus])]);
  const state = repository(client, actor, service, root);
  try {
    await state.load();
    const result = await work(state.records);
    ensure(client.getTransactionStatus() === 'T');
    await state.flush();
    await beforeCommit?.();
    ensure(client.getTransactionStatus() === 'T');
    return result;
  } finally {
    state.close();
  }
}

/** Called once inside an existing withScope transaction. The owner must propagate any failure. */
export async function withRecordsOnClient<T>(
  client: PoolClient, verified: Authority, service: string, key: Uint8Array, work: Work<T>, beforeCommit?: Check,
): Promise<T> {
  const { actor, root } = configuration(verified, service, key);
  try { return await operate(client, actor, service, root, work, beforeCommit); }
  finally { root.fill(0); }
}

/** The caller verifies the current grant and resource before entering and at effect time. */
export async function withRecords<T>(
  pool: Pool, verified: Authority, service: string, key: Uint8Array, work: Work<T>, beforeCommit?: Check,
): Promise<T> {
  const { actor, root } = configuration(verified, service, key);
  try { return await withScope(pool, actor, client => operate(client, actor, service, root, work, beforeCommit)); }
  finally { root.fill(0); }
}
