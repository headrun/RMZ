import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  discardChanges, getRecord, putRecord, recordsMigrationUrl, type Pool, type Records,
  withRecords, withRecordsOnClient, withScope,
} from '../src/index.ts';
import { decode, encode, scopedCodec } from '../src/record-codec.ts';
import { organiser as actor } from './fixtures.ts';

export async function exerciseRecords(admin: Pool, owner: Pool, open: (user: string, max?: number) => Pool) {
  const key = randomBytes(32);
  const otherTenant = { ...actor, tenant: 'tenant-b' };
  const otherCampus = { ...actor, campus: 'campus-b' };
  const pool = open('rmz_runtime');
  const peer = open('rmz_runtime', 4);
  const foreign = open('rmz_publisher');
  const blocked = async () => assert.fail('The repository callback was not authorised');
  await owner.query(readFileSync(recordsMigrationUrl, 'utf8'));
  await owner.query(`
    INSERT INTO rmz_repository_roles(role_name, service_id)
      VALUES ('rmz_runtime','events'), ('rmz_publisher','bookings');
    GRANT SELECT ON rmz_repository_roles TO rmz_runtime, rmz_publisher;
    GRANT SELECT, INSERT, UPDATE, DELETE ON rmz_records TO rmz_runtime, rmz_publisher;`);
  const policies = await admin.query(`SELECT relname FROM pg_class
    WHERE relname IN ('rmz_records','rmz_repository_roles') AND relrowsecurity AND relforcerowsecurity`);
  assert.equal(policies.rowCount, 2);
  const snapshot = async () => (await admin.query(`
    SELECT collection, kind, key_hash, position, version, ciphertext, updated_at
      FROM rmz_records WHERE tenant_id='tenant-a' AND campus_id='campus-a' AND service_id='events'
     ORDER BY collection, position`)).rows;
  const probe = async () => (await pool.query(`
    SELECT pg_backend_pid() AS pid,
           nullif(current_setting('app.repository',true),'') AS binding,
           nullif(current_setting('app.service_id',true),'') AS service,
           (SELECT count(*)::int FROM rmz_records) AS visible`)).rows[0];
  const first = await probe();
  assert.deepEqual(first, { pid: first.pid, binding: null, service: null, visible: 0 });
  const privateKey = 'opaque-key-hidden';
  const original = { count: 1, nested: new Map([['n', new Set([7n])]]), flag: undefined,
    token: Buffer.from('private-payload'), at: new Date('2026-12-16T04:00:00Z') };
  const sealed = await withRecords(pool, actor, 'events', key, async records => {
    records.map('Orders').set(privateKey, original).set('other', { count: 10 });
    records.list('Trail').push('a', 'b');
    records.set('Flags').add('waiting').add('ready');
    return records.seal('purpose', original);
  });
  const before = await snapshot();
  assert.equal(before.length, 6);
  assert.ok(before.every(row => row.version === '1' && !row.ciphertext.includes('private-payload')
    && !row.ciphertext.includes(privateKey) && /^[a-f0-9]{64}$/.test(row.key_hash)));
  assert.deepEqual(await probe(), first);
  original.count = 100;
  const cold = open('rmz_runtime');
  await withRecords(cold, { ...actor, principal: 'runner-b', role: 'runner', shiftId: undefined }, 'events', key, async r => {
    const value = r.map('Orders').get(privateKey);
    assert.deepEqual(value, { ...original, count: 1 });
    assert.deepEqual(r.open('purpose', sealed), value);
    assert.deepEqual(r.list('Trail'), ['a', 'b']);
    assert.deepEqual([...r.set('Flags')], ['waiting', 'ready']);
  });
  assert.deepEqual(await snapshot(), before);
  await withRecords(pool, actor, 'events', key, async r => {
    r.map<string, typeof original>('Orders').get(privateKey)!.count++;
    r.set('Flags').delete('waiting');
    r.list('Trail').pop();
  });
  const after = await snapshot();
  assert.equal(after.length, 4);
  assert.equal(after.filter(row => row.version === '2').length, 1);
  for (const row of after.filter(row => row.version === '1')) {
    assert.deepEqual(row, before.find(prior => prior.key_hash === row.key_hash));
  }

  await assert.rejects(withRecords(pool, actor, 'events', randomBytes(32), blocked), /Invalid repository/);
  await assert.rejects(withRecords(pool, actor, 'bookings', key, blocked), /Repository scope/);
  await assert.rejects(withRecords(foreign, actor, 'events', key, blocked), /Repository scope/);
  for (const [other, who, service] of [[pool, otherTenant, 'events'], [pool, otherCampus, 'events'],
    [foreign, actor, 'bookings']] as const) {
    await withRecords(other, who, service, key, async r => {
      assert.equal(r.map('Orders').size, 0);
      assert.throws(() => r.open('purpose', sealed));
      r.map('Orders').set(privateKey, 'independent');
    });
  }
  const separated = await admin.query("SELECT DISTINCT key_hash FROM rmz_records WHERE collection='Orders'");
  assert.equal(separated.rowCount, 5);
  await assert.rejects(withRecords(pool, actor, 'events', key, async r => {
    await r.client.query("UPDATE rmz_records SET tenant_id='foreign' WHERE collection='Orders'");
  }), { code: '42501' });
  await assert.rejects(withRecords(pool, actor, 'events', key, async r => {
    await r.client.query("UPDATE rmz_records SET campus_id='foreign' WHERE collection='Orders'");
  }), { code: '42501' });
  await withScope(pool, actor, async client => {
    assert.equal((await client.query('SELECT * FROM rmz_records')).rowCount, 0);
    await client.query("SELECT set_config('app.repository',current_user,true), set_config('app.service_id','bookings',true)");
    assert.equal((await client.query('SELECT * FROM rmz_records')).rowCount, 0);
  });
  for (const changes of [otherTenant, otherCampus, { principal: 'foreign' }, { grantVersion: 4 }, { shiftId: 'other' },
    { role: 'runner' }, { sessionId: 'foreign' }, { resource: 'foreign' }, { permissions: [] }]) {
    await assert.rejects(withScope(pool, actor, client =>
      withRecordsOnClient(client, { ...actor, ...changes }, 'events', key, blocked)), /Repository scope/);
  }
  const bare = await pool.connect();
  try { await assert.rejects(withRecordsOnClient(bare, actor, 'events', key, blocked), /Repository scope/); }
  finally { bare.release(); }
  assert.deepEqual(await probe(), first);

  // SQL side effects and already flushed records roll back together on failed final authorisation.
  let leased!: Records;
  await assert.rejects(withScope(pool, actor, client =>
    withRecordsOnClient(client, actor, 'events', key, async r => {
      leased = r;
      assert.equal(r.client, client);
      await client.query(`INSERT INTO audit(event_id,request_id,app,action,outcome,reason)
        VALUES ('never-visible','request','test','update','ALLOWED','TEST')`);
      r.list('Uncommitted').push('discard');
    }, async () => {
      assert.equal((await client.query("SELECT FROM rmz_records WHERE collection='Uncommitted'")).rowCount, 1);
      throw new Error('authority revoked after flush');
    })), /authority revoked after flush/);
  assert.throws(() => leased.map('Orders'));
  assert.throws(() => leased.secret('purpose'));
  assert.equal((await admin.query("SELECT FROM audit WHERE event_id='never-visible'")).rowCount, 0);
  assert.deepEqual(await snapshot(), after);
  assert.deepEqual(await probe(), first);

  const decisions = await Promise.all(Array.from({ length: 8 }, (_, n) =>
    withRecords(peer, { ...actor, principal: 'worker-' + n }, 'events', key, async r => {
      const last = r.map('Admission');
      if (last.has('ticket')) return false;
      await r.client.query('SELECT pg_sleep(0.01)');
      last.set('ticket', n);
      return true;
    })));
  assert.equal(decisions.filter(Boolean).length, 1);
  await withRecords(pool, actor, 'events', key, async r => {
    assert.equal(r.map('Admission').size, 1);
    // A transaction in another campus is not waiting on this service scope.
    await withRecords(peer, otherCampus, 'events', key, async second => {
      assert.equal(second.map('Orders').get(privateKey), 'independent');
    });
  });

  const target = after.find(row => row.version === '2')!;
  const other = after.find(row => row.collection === 'Orders' && row.version === '1')!;
  const overwrite = (version: number, data: Buffer) => admin.query(
    'UPDATE rmz_records SET version=$1, ciphertext=$2 WHERE key_hash=$3', [version, data, target.key_hash]);
  for (const [version, ciphertext] of [[3, target.ciphertext], [2, other.ciphertext], [2, randomBytes(64)]] as const) {
    assert.equal((await overwrite(version, ciphertext)).rowCount, 1);
    await assert.rejects(withRecords(pool, actor, 'events', key, blocked), /Invalid repository/);
    assert.deepEqual(await probe(), first);
  }
  await overwrite(2, target.ciphertext);
  await withRecords(open('rmz_runtime'), actor, 'events', key, async r => {
    assert.equal(r.map<string, typeof original>('Orders').get(privateKey)?.count, 2);
  });
  console.log('PASS: encrypted rows, forced RLS, service binding, scope, cold read, dirty writes, final veto, race and tamper rejection');
  await exerciseBindings(admin, pool, peer, foreign, key);
  await exerciseImports(pool, open('rmz_runtime'), key);
  assert.deepEqual(await probe(), first);
}

async function exerciseBindings(admin: Pool, pool: Pool, peer: Pool, foreign: Pool, key: Buffer) {
  const name = 'rmzRuntimeReceiptBindings';
  const scope = { ...actor, tenant: 'journal-only' };
  const codec = scopedCodec(key, ['events', scope.tenant, scope.campus]);
  const hash = codec.identity(name, 'map', 'legacy');
  const legacy = codec.encrypt([name, 'map', hash, 64, 2], encode(['legacy', 'old-binding']));
  // Same wire format as persisted by the old bulk-loaded receipt Map.
  await withRecords(pool, scope, 'events', key, async r => {
    await r.client.query(`INSERT INTO rmz_records
        (service_id, tenant_id, campus_id, collection, kind, key_hash, position, version, ciphertext)
      VALUES ('events',$1,$2,$3,'map',$4,64,2,$5)`, [scope.tenant, scope.campus, name, hash, legacy]);
  });
  await assert.rejects(withRecords(pool, scope, 'events', randomBytes(32), async () => {
    assert.fail('A receipt-only scope must reject the wrong key');
  }), /Invalid repository/);
  await withRecords(peer, { ...scope, grantVersion: 5, shiftId: 'night' }, 'events', key, async r => {
    assert.equal(await getRecord(r, name, 'legacy'), 'old-binding');
    assert.equal((await r.client.query('UPDATE rmz_records SET version=3')).rowCount, 0);
    assert.equal((await r.client.query('DELETE FROM rmz_records')).rowCount, 0);
    await r.client.query('SAVEPOINT domain_change');
    r.map('Orders').set('must-rollback', true);
    await r.client.query(`INSERT INTO audit (event_id, request_id, app, action, outcome, reason)
      VALUES ('discarded','request','test','update','ALLOWED','TEST')`);
    await r.client.query('ROLLBACK TO SAVEPOINT domain_change');
    discardChanges(r);
    await r.client.query('RELEASE SAVEPOINT domain_change');
    await putRecord(r, name, 'denial', 'new-binding');
    assert.equal(await getRecord(r, name, 'denial'), 'new-binding');
    await r.client.query(`INSERT INTO audit (event_id, request_id, app, action, outcome, reason)
      VALUES ('retained','request','test','update','DENIED','CONFLICT')`);
  });
  const audit = await admin.query('SELECT event_id FROM audit WHERE tenant_id=$1', [scope.tenant]);
  assert.deepEqual(audit.rows, [{ event_id: 'retained' }]);
  const saved = await admin.query(`SELECT collection,key_hash,position,ciphertext FROM rmz_records
    WHERE tenant_id=$1 ORDER BY position`, [scope.tenant]);
  assert.deepEqual(saved.rows.map(r => [r.collection, r.position]), [[name, '64'], [name, '65']]);
  assert.ok(saved.rows[0].ciphertext.equals(legacy));
  const row = saved.rows[1];
  assert.deepEqual(decode(codec.decrypt([name, 'map', row.key_hash, 65, 1], row.ciphertext)), ['denial', 'new-binding']);
  await assert.rejects(withRecords(pool, scope, 'events', key, r => putRecord(r, name, 'denial', 'overwrite')),
    { code: '23505' });
  for (const [other, who, service] of [[pool, actor, 'events'], [peer, { ...scope, campus: 'other' }, 'events'],
    [foreign, scope, 'bookings']] as const) {
    await withRecords(other, who, service, key, async r => {
      assert.equal(await getRecord(r, name, 'legacy'), undefined);
    });
  }
  const attempts = await Promise.all(Array.from({ length: 6 }, (_, n) =>
    withRecords(peer, scope, 'events', key, async r => {
      if (await getRecord(r, name, 'race') !== undefined) return false;
      await putRecord(r, name, 'race', n);
      return true;
    })));
  assert.equal(attempts.filter(Boolean).length, 1);
  await admin.query('UPDATE rmz_records SET version=version+1 WHERE key_hash=$1', [row.key_hash]);
  await withRecords(pool, scope, 'events', key, async r => {
    assert.equal(await getRecord(r, name, 'legacy'), 'old-binding');
    assert.equal(r.map('Orders').size, 0);
  });
  await assert.rejects(withRecords(pool, scope, 'events', key, r => getRecord(r, name, 'denial')), /Invalid repository/);
  codec.close();
  console.log('PASS: indexed legacy receipts, immutable role, isolation, savepoint refusal, contention and tamper rejection');
}

async function exerciseImports(pool: Pool, cold: Pool, key: Buffer) {
  const scope = { ...actor, tenant: 'imports' };
  const codec = scopedCodec(key, ['events', scope.tenant, scope.campus]);
  const hash = codec.identity('Import', 'map', 'batch-512');
  const large = 'x'.repeat(65536);
  const loader = (r: Records) => {
    const data = r.map('Import');
    data.delete('removed');
    data.set('existing', 'changed');
    for (let i = 0; i < 513; i++) data.set('batch-' + i, i < 32 ? large : i);
  };
  await withRecords(pool, scope, 'events', key, async r => {
    r.map('Import').set('existing', 'before').set('removed', 'before');
  });
  const unchanged = () => withRecords(cold, scope, 'events', key, async r => {
    assert.deepEqual([...r.map('Import')], [['existing', 'before'], ['removed', 'before']]);
  });
  // A conflicting key in the final chunk must undo all earlier chunks and the deletion.
  await assert.rejects(withRecords(pool, scope, 'events', key, async r => {
    await r.client.query(`INSERT INTO rmz_records
      (service_id, tenant_id, campus_id, collection, kind, key_hash, position, version, ciphertext)
      VALUES ('events',$1,$2,'Import','map',$3,10000,1,$4)`, [scope.tenant, scope.campus, hash, randomBytes(40)]);
    loader(r);
  }), { code: '23505' });
  await unchanged();
  // A stale update detected after all inserts must also veto the transaction.
  await assert.rejects(withRecords(pool, scope, 'events', key, async r => {
    await r.client.query('UPDATE rmz_records SET version=version+1 WHERE position=0');
    loader(r);
  }), /Repository scope/);
  await unchanged();
  await withRecords(pool, scope, 'events', key, async r => loader(r));
  await withRecords(cold, scope, 'events', key, async r => {
    const data = r.map('Import');
    assert.equal(data.size, 514);
    assert.equal(data.get('existing'), 'changed');
    assert.equal(data.has('removed'), false);
    for (let i = 0; i < 513; i++) assert.equal(data.get('batch-' + i), i < 32 ? large : i);
  });
  codec.close();
  console.log('PASS: 513-row mixed import over 2 MiB, late duplicate and version conflicts roll back every batch');
}
