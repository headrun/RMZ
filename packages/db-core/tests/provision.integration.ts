import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import { withRecords, withScope } from '../src/index.ts';
import { freshInstall, type DatabaseInstall, type PrimaryInstall } from '../src/provision.ts';
import { organiser } from './fixtures.ts';

const bin = process.env.PG16_BIN ?? (process.platform === 'darwin'
  ? '/opt/homebrew/opt/postgresql@16/bin' : '/usr/lib/postgresql/16/bin');
const pg = (tool: string, ...args: string[]) => execFileSync(join(bin, tool), args, {
  env: { LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8', timeout: 60_000,
});

async function cluster(work: (socket: string) => Promise<void>) {
  assert.notEqual(process.getuid?.(), 0);
  assert.match(pg('postgres', '--version'), /^postgres \(PostgreSQL\) 16\./);
  const directory = mkdtempDisposableSync('/tmp/rmz-provision-');
  const data = join(directory.path, 'data');
  try {
    pg('initdb', '-D', data, '-U', 'test_admin', '--auth-local=trust', '--auth-host=reject', '--locale=C', '-E', 'UTF8');
    pg('pg_ctl', '-D', data, '-w', '-l', join(directory.path, 'log'), '-o',
      "-c listen_addresses='' -p 5432 -k " + directory.path, 'start');
    try { await work(directory.path); }
    finally { pg('pg_ctl', '-D', data, '-w', '-m', 'fast', 'stop'); }
  } finally { directory.remove(); }
}

async function rehearse(socket: string, plan: PrimaryInstall, foreign: PrimaryInstall) {
  const open = (user: string, database = 'postgres') => new Pool({
    user, database, port: 5432, host: socket, ssl: false, password: 'unused-local-socket',
    connectionTimeoutMillis: 8000, max: 1, options: '-c statement_timeout=15000',
  });
  async function connection<T>(user: string, database: string, work: (pool: Pool) => Promise<T>) {
    const pool = open(user, database);
    try { return await work(pool); }
    finally { await pool.end(); }
  }
  const maintenance = (sql: string) => connection('installer', 'postgres', pool => pool.query(sql));
  const admin = (sql: string) => connection('test_admin', 'postgres', pool => pool.query(sql));
  const location = await admin("SELECT current_setting('listen_addresses') AS addr, current_setting('unix_socket_directories') AS dir");
  assert.deepEqual(location.rows[0], { addr: '', dir: socket });
  await admin('CREATE ROLE installer LOGIN CREATEDB CREATEROLE NOSUPERUSER NOBYPASSRLS');
  for (const t of plan.databases) await maintenance(t.createDatabase);
  // Default template and maintenance grants must block fresh provisioning.
  await assert.rejects(maintenance(plan.bootstrap), /isolated maintenance/);
  await admin('REVOKE ALL ON DATABASE postgres,template1 FROM PUBLIC; GRANT CONNECT ON DATABASE postgres TO installer');
  await maintenance(plan.bootstrap);
  await assert.rejects(maintenance(plan.bootstrap), /unused identities/);
  const [first, second] = plan.databases;
  await assert.rejects(connection('installer', first.database, db => db.query(second.install)), /named empty/);
  await assert.rejects(maintenance(plan.activate));
  for (const t of plan.databases) {
    await connection('installer', t.database, db => db.query(t.install));
    await assert.rejects(connection('installer', t.database, db => db.query(t.install)), /named empty/);
    if (t.login !== t.runtime) {
      // Simulate only the role name and inheritance Terraform supplies. No provider.
      await admin(`CREATE ROLE "${t.login}" LOGIN INHERIT; GRANT ${t.runtime} TO "${t.login}"`);
    }
  }
  await admin(`GRANT CONNECT ON DATABASE ${second.database} TO ${first.runtime}`);
  await assert.rejects(maintenance(plan.activate), /unsafe role isolation/);
  await admin(`REVOKE CONNECT ON DATABASE ${second.database} FROM ${first.runtime}`);
  await admin(`GRANT ${second.runtime} TO ${first.runtime}`);
  await assert.rejects(maintenance(plan.activate), /unsafe role isolation/);
  await admin(`REVOKE ${second.runtime} FROM ${first.runtime}`);
  await admin(`COMMENT ON DATABASE ${second.database} IS 'wrong-schema'`);
  await assert.rejects(maintenance(plan.activate), /unsafe role isolation/);
  await admin(`COMMENT ON DATABASE ${second.database} IS 'rmz-install-${second.schemaSha256}'`);
  assert.equal((await admin(`SELECT has_database_privilege('${first.runtime}', '${first.database}', 'CONNECT') AS active`))
    .rows[0].active, false);
  await maintenance(plan.activate);
  await assert.rejects(maintenance(plan.activate), /unsafe role isolation/);
  let denials = 0;
  for (const t of plan.databases) {
    const key = randomBytes(32);
    const actor = { ...organiser, permissions: [t.service + '.provisionCheck'] };
    await connection(t.login, t.database, async db => {
      await withRecords(db, actor, t.service, key, async r => {
        const registry = await r.client.query('SELECT role_name, service_id FROM rmz_repository_roles');
        assert.deepEqual(registry.rows, [{ role_name: t.login, service_id: t.service }]);
        r.map('Probe').set('key', t.service);
        await r.client.query(`INSERT INTO audit(event_id, request_id, app, action, outcome, reason)
          VALUES ('probe','probe','test','test','ALLOWED','SYNTHETIC')`);
      });
      assert.equal((await db.query('SELECT FROM rmz_records')).rowCount, 0);
      await assert.rejects(withScope(db, actor, c => c.query('DELETE FROM rmz_repository_roles')), { code: '42501' });
      await assert.rejects(db.query('CREATE TABLE forbidden(id int)'), { code: '42501' });
      await assert.rejects(db.query('CREATE TEMP TABLE forbidden(id int)'), { code: '42501' });
      await assert.rejects(db.query(`SET ROLE ${t.owner}`), { code: '42501' });
      await checkGrants(db, t);
    });
    await connection(t.login, t.database, async db => {
      await withRecords(db, actor, t.service, key, async r => {
        assert.equal(r.map('Probe').get('key'), t.service);
      });
      await withRecords(db, { ...actor, tenant: 'tenant-b' }, t.service, key, async r => {
        assert.equal(r.map('Probe').size, 0);
      });
    });
    for (const other of [...plan.databases.map(d => d.database), 'postgres', 'template1']) {
      if (other === t.database) continue;
      await assert.rejects(connection(t.login, other, db => db.query('SELECT 1')), { code: '42501' });
      denials++;
    }
    for (const other of foreign.databases) {
      // A peer writer has no corresponding login at all.
      await assert.rejects(connection(other.login, t.database, db => db.query('SELECT 1')), { code: '28000' });
      denials++;
    }
  }
  console.log(`PASS ${plan.primary}: ${plan.databases.length} private databases, ${denials} denied login attempts`);
}

async function checkGrants(pool: Pool, t: DatabaseInstall) {
  const rights = await pool.query(`SELECT
    has_table_privilege('rmz_records', 'DELETE') AS deletable,
    has_column_privilege('outbox_events', 'attempts', 'UPDATE') AS publish,
    has_column_privilege('outbox_events', 'envelope', 'UPDATE') AS rewrite,
    has_table_privilege('audit', 'UPDATE,DELETE,TRUNCATE') AS erase`);
  assert.deepEqual(rights.rows[0], {
    deletable: t.service !== 'payments-and-finance', publish: true, rewrite: false, erase: false,
  });
  if (t.service === 'events') {
    assert.equal((await pool.query("SELECT has_column_privilege('event_organisers','active','INSERT') AS ok")).rows[0].ok, true);
  }
  if (t.service === 'reporting') {
    assert.equal((await pool.query(`SELECT FROM pg_policies WHERE policyname='reporting_worker_update'
      AND $1::name = ANY(roles)`, [t.runtime])).rowCount, 1);
  }
}

const direct = freshInstall({ mode: 'direct' });
const iam = freshInstall({ mode: 'iam', project: 'synthetic-project' });
await cluster(socket => rehearse(socket, direct[0], iam[1]));
await cluster(socket => rehearse(socket, iam[1], direct[0]));
