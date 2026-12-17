import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Authority } from '@rmz/contracts';
import type { Pool } from 'pg';
import { withRecords } from '../../packages/db-core/src/index.ts';
import { inspect } from './cluster.ts';

const catalog = readFileSync(new URL('./catalog.sql', import.meta.url), 'utf8');
const scope: Authority = {
  tenant: 'tenant-a', campus: 'campus-a', resource: 'fixture', principal: 'test-actor', role: 'employee',
  grantId: 'test-grant', grantVersion: 1, sessionId: 'session-a', permissions: [],
};

export function samples() {
  return [scope, { ...scope, tenant: 'tenant-b' }, { ...scope, campus: 'campus-b' }]
    .map(actor => ({ actor, value: randomUUID() }));
}

type Samples = ReturnType<typeof samples>;
type Table = { name: string; owner: string; enabled: boolean; forced: boolean; policies: unknown[] };
const collection = 'recoveryProbe';
const item = 'same-item';
const sha = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');

export async function seed(pool: Pool, service: string, key: Buffer, probes: Samples) {
  for (const { actor, value } of probes) {
    await withRecords(pool, actor, service, key, async records => {
      const map = records.map<string, string>(collection);
      assert.equal(map.size, 0);
      map.set(item, value);
    });
  }
}

export async function verifyKeys(pool: Pool, service: string, key: Buffer, probes: Samples) {
  const unexpected = async () => assert.fail('Invalid service or key reached the callback');
  await assert.rejects(withRecords(pool, scope, service, randomBytes(32), unexpected), /Invalid repository value/);
  await assert.rejects(withRecords(pool, scope, 'unbound-service', key, unexpected), /Repository scope/);
  for (const { actor, value } of probes) {
    await withRecords(pool, { ...actor, sessionId: randomUUID() }, service, Buffer.from(key), async records => {
      assert.equal(records.map<string, string>(collection).get(item), value);
      // Deliberately omit application-side filters to test the policy itself.
      const visible = await records.client.query(
        'SELECT service_id,tenant_id,campus_id FROM rmz_records WHERE collection=$1', [collection]);
      assert.deepEqual(visible.rows, [{ service_id: service, tenant_id: actor.tenant, campus_id: actor.campus }]);
    });
  }
  for (const { actor } of probes.slice(1)) {
    await assert.rejects(withRecords(pool, scope, service, key, async records => {
      await records.client.query(
        'UPDATE rmz_records SET tenant_id=$1, campus_id=$2 WHERE collection=$3',
        [actor.tenant, actor.campus, collection]);
    }), { code: '42501', message: /row-level security/ });
  }
  await withRecords(pool, { ...scope, campus: 'unrelated' }, service, key, async records => {
    assert.equal(records.map(collection).size, 0);
  });
}

async function checkRuntime(pool: Pool, service: string, tables: Table[]) {
  const login = await pool.query(`SELECT current_user=session_user AND current_user='rmz_runtime'
      AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb)
      AND NOT pg_has_role('rmz_owner','MEMBER') AND NOT has_schema_privilege('public','CREATE')
      AND EXISTS (SELECT FROM pg_roles owner WHERE owner.rolname='rmz_owner'
        AND NOT (owner.rolsuper OR owner.rolbypassrls OR owner.rolcreaterole OR owner.rolcreatedb))
      AND NOT has_database_privilege('postgres','CONNECT')
      AND NOT has_database_privilege('template1','CONNECT') AS safe
    FROM pg_roles WHERE rolname=current_user`);
  assert.equal(login.rows[0].safe, true);
  assert.deepEqual((await pool.query('SELECT * FROM rmz_repository_roles')).rows,
    [{ role_name: 'rmz_runtime', service_id: service }]);
  const privileges = await pool.query<{ name: string; active: boolean; readable: boolean; unsafe: boolean }>(`
    SELECT relname AS name, row_security_active(oid) AS active, has_table_privilege(oid,'SELECT') AS readable,
      has_table_privilege(oid,'TRUNCATE,TRIGGER,REFERENCES') OR pg_has_role(relowner,'MEMBER')
      OR EXISTS (SELECT FROM aclexplode(relacl) WHERE grantee=0)
      OR EXISTS (SELECT FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) grant_row
                 WHERE a.attrelid=c.oid AND grant_row.grantee=0) AS unsafe
    FROM pg_class c WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p') ORDER BY relname`);
  assert.deepEqual(privileges.rows.map(row => row.name), tables.map(t => t.name));
  let deniedByAcl = 0;
  for (const row of privileges.rows) {
    assert.ok(row.active && !row.unsafe, 'Unsafe permissions on ' + row.name);
    if (row.name === 'rmz_repository_roles') continue; // Only this login's service binding is readable.
    const query = pool.query('SELECT * FROM public.' + row.name + ' LIMIT 1');
    if (row.readable) assert.equal((await query).rowCount, 0, 'Unscoped data in ' + row.name);
    else {
      await assert.rejects(query, { code: '42501' });
      deniedByAcl++;
    }
  }
  const readOnly = await pool.query(`SELECT NOT has_any_column_privilege('rmz_repository_roles','UPDATE,INSERT')
      AND NOT has_table_privilege('rmz_repository_roles','DELETE') AS safe`);
  assert.equal(readOnly.rows[0].safe, true);
  await assert.rejects(pool.query(`
    INSERT INTO rmz_records(service_id,tenant_id,campus_id,collection,kind,key_hash,position,version,ciphertext)
    VALUES($1,'tenant-a','campus-a','denied','map',repeat('a',64),0,1,decode(repeat('ff',42),'hex'))`, [service]),
  { code: '42501', message: /row-level security/ });
  return deniedByAcl;
}

export async function snapshot(pool: Pool, service: string, probes: Samples) {
  const { tables, metadata, data, populated, rows } = await inspect(pool, async admin => {
    await admin.query(catalog);
    const tables = (await admin.query<Table>('SELECT * FROM schema_probe ORDER BY name')).rows;
    assert.ok(tables.length > 6, service);
    const data = [];
    let populated = 0;
    let rows = 0;
    for (const table of tables) {
      assert.match(table.name, /^[a-z][a-z_0-9]*$/);
      assert.ok(table.owner === 'rmz_owner' && table.enabled && table.forced && table.policies?.length,
        'Expected forced RLS and migration owner on ' + table.name);
      const result = await admin.query('SELECT to_jsonb(t)::text AS row FROM public.' + table.name + ' t ORDER BY 1');
      if (result.rows.length) populated++;
      rows += result.rows.length;
      data.push(sha(result.rows));
    }
    const ciphertext = await admin.query<{ ciphertext: Buffer }>(
      'SELECT ciphertext FROM rmz_records WHERE collection=$1', [collection]);
    assert.equal(ciphertext.rowCount, probes.length);
    for (const { ciphertext: bytes } of ciphertext.rows) {
      assert.ok(bytes.length > 29 && !bytes.includes(item));
      assert.ok(probes.every(p => !bytes.includes(p.value)));
    }
    const objects = [tables, (await admin.query('SELECT * FROM other_objects')).rows];
    const metadata = sha(objects);
    return { tables, metadata, data: sha(data), populated, rows };
  });
  const deniedByAcl = await checkRuntime(pool, service, tables);
  return { tables: tables.length, policies: tables.reduce((sum, row) => sum + row.policies.length, 0),
    metadata, data, populated, rows, deniedByAcl };
}
