import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Client, type Pool } from 'pg';
import { it } from 'vitest';
import { withScope } from '../../../packages/db-core/src/index.ts';
import { organiser } from '../../../packages/db-core/tests/fixtures.ts';
import { connection, pilotHost, type InstallConfig } from './config.ts';
import { withEmptyCluster } from './fixture.ts';
import { pilotPlan, pilotPools } from './index.ts';
import { previousInstall, upgradeInput, upgradePilotAuth } from './upgrade.ts';

const invited = {
  ...organiser, tenant: 'headrun', campus: 'headrun-pilot', resource: 'customer', role: 'employee',
  principal: 'a'.repeat(64), grantId: 'd'.repeat(64),
};
const member = { ...invited, principal: 'member-' + 'b'.repeat(64) };
const second = { ...member, principal: 'member-' + 'c'.repeat(64) };
const poolFor = ({ host, port, passwords }: InstallConfig) => pilotPools({ host, port, passwords });
const register = (pool: Pool, actor: typeof invited) => withScope(pool, actor, db => db.query(
  'INSERT INTO pilot_auth.accounts (subject) VALUES ($1) ON CONFLICT DO NOTHING', [actor.principal]));

// Frozen copy of the previously shipped schema. Only the disposable fixture
// provisions roles and opens a separate privileged inspection handle.
async function authDatabase(input: InstallConfig, version: 'previous' | 'fresh') {
  const old = readFileSync(new URL('./fixtures/accounts-v1.sql', import.meta.url), 'utf8');
  assert.equal(createHash('sha256').update(old).digest('hex'), 'e72a7e3d9bdff29a0b8b7ca467402d7d4e4c42cbfd12353ebfa86d321db68a7c');
  const plan = pilotPlan();
  const auth = plan.databases.find(d => d.service === 'pilot_auth')!;
  const control = new Client(connection(input, 'postgres', 'postgres', input.adminPassword));
  try {
    await control.connect();
    await control.query(plan.bootstrap);
    await control.query(auth.create);
    await control.query(auth.secure);
  } finally { await control.end(); }
  const owner = new Client(connection(input, 'postgres', 'pilot_auth', input.adminPassword));
  const password = input.passwords.rmz_pilot_runtime;
  assert.match(password, /^[a-zA-Z0-9_-]{43}$/);
  try {
    await owner.connect();
    await owner.query(version === 'fresh' ? auth.install : `BEGIN;
      SET LOCAL search_path = pg_catalog;
      SET LOCAL ROLE owner_pilot_auth;
      REVOKE ALL ON SCHEMA public FROM PUBLIC;
      ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
      ${old}
      COMMENT ON DATABASE pilot_auth IS '${previousInstall}';
      COMMIT;`);
    await owner.query(`GRANT CONNECT ON DATABASE pilot_auth TO rmz_pilot_runtime;
      ALTER ROLE rmz_pilot_runtime LOGIN PASSWORD '${password}';`);
  } finally { await owner.end(); }
}

async function snapshot(inspector: Pool, tables = ['accounts', 'limits', 'challenges', 'sessions']) {
  return Promise.all(tables.map(async table => (await inspector.query(
    `SELECT row_to_json(r)::text AS value FROM pilot_auth.${table} r ORDER BY value`)).rows));
}

it('pins the job to the Headrun socket and project, with an explicit operation and no runtime secret', async () => {
  const env = {
    HEADRUN_DATABASE_PROJECT: 'rmz-headrun-pilot', HEADRUN_DATABASE_OPERATION: 'inspect',
    HEADRUN_DATABASE_ADMIN_PASSWORD: randomUUID(),
  };
  const { config, operation } = upgradeInput(env);
  assert.deepEqual(config, { host: pilotHost, port: 5432, adminPassword: env.HEADRUN_DATABASE_ADMIN_PASSWORD });
  assert.equal(operation, 'inspect');
  assert.throws(() => upgradeInput({ ...env, HEADRUN_DATABASE_PROJECT: 'other' }), /input/);
  assert.throws(() => upgradeInput({ ...env, GOOGLE_CLOUD_PROJECT: 'other' }), /input/);
  assert.throws(() => upgradeInput({ ...env, HEADRUN_DATABASE_OPERATION: 'install' }), /input/);
  assert.throws(() => upgradeInput({ ...env, HEADRUN_DATABASE_ADMIN_PASSWORD: '' }), /input/);
  await assert.rejects(upgradePilotAuth({ ...config, host: 'localhost' }, 'upgrade'), /target/);
  await assert.rejects(upgradePilotAuth({ ...config, host: pilotHost + '-other' }, 'upgrade'), /target/);
  await assert.rejects(upgradePilotAuth({ ...config, port: 5433 }, 'upgrade'), /target/);
  await assert.rejects(upgradePilotAuth({ ...config, adminPassword: 'short' }, 'upgrade'), /target/);
});

it('rolls back interrupted DDL, upgrades populated PG16 once and serves the old reader with member rows intact', async () => {
  await withEmptyCluster(async (input, inspect) => {
    await authDatabase(input, 'previous');
    const root = inspect('pilot_auth');
    const before = poolFor(input);
    try {
      assert.equal((await register(before.auth, invited)).rowCount, 1);
      assert.equal((await register(before.auth, member)).rowCount, 0);
      await withScope(before.auth, invited, async db => {
        await db.query(`INSERT INTO pilot_auth.limits (bucket,events,expires_at) VALUES
          ('employer:pending','{}',now()+interval '5 minutes'), ('sends','{5,9}',now()+interval '1 hour');
          INSERT INTO pilot_auth.challenges (revision,intent,delivery_id,browser_hash,identity_challenge,delivered,verifying)
            VALUES (1,'login',gen_random_uuid(),'browser',gen_random_uuid(),true,true);
          INSERT INTO pilot_auth.sessions (revision,session_id,principal,credential_hash,mfa_verified)
            VALUES (1,gen_random_uuid(),'pilot-employee','credential-hash',false)`);
      });
      await root.query(`INSERT INTO pilot_auth.accounts (tenant,campus,subject,revision,disabled)
        VALUES ('headrun','other-campus',$1,7,true)`, [invited.principal]);
    } finally { await before.close(); }
    const original = await snapshot(root);
    const originalTable = (await root.query("SELECT 'pilot_auth.accounts'::regclass::oid AS id")).rows;
    const run = (operation: 'inspect' | 'upgrade') => upgradePilotAuth(input, operation);
    assert.deepEqual(await run('inspect'), { status: 'pending' });
    // Fail after the new PK has been installed but before any commit.
    await root.query(`CREATE FUNCTION public.abort_upgrade() RETURNS event_trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'private fixture failure'; END $$;
      CREATE EVENT TRIGGER abort_upgrade ON ddl_command_end WHEN TAG IN ('CREATE TABLE')
        EXECUTE FUNCTION public.abort_upgrade()`);
    await assert.rejects(run('upgrade'), { message: /account migration \(P0001\)/ });
    await root.query('DROP EVENT TRIGGER abort_upgrade; DROP FUNCTION public.abort_upgrade()');
    assert.deepEqual(await run('inspect'), { status: 'pending' });
    assert.deepEqual(await snapshot(root), original);
    assert.deepEqual(await run('upgrade'), { status: 'upgraded' });
    assert.deepEqual(await run('inspect'), { status: 'current' });
    assert.deepEqual((await root.query("SELECT 'pilot_auth.accounts'::regclass::oid AS id")).rows, originalTable);
    assert.deepEqual(await snapshot(root), original);
    const next = poolFor(input);
    try {
      const nominee = { ...invited, role: 'tenant-admin', resource: 'tenant', principal: 'tenant-' + 'd'.repeat(64) };
      await assert.rejects(register(next.auth, { ...invited, principal: nominee.principal }), { code: '42501' });
      await assert.rejects(register(next.auth, { ...nominee, principal: member.principal }), { code: '42501' });
      await assert.rejects(register(next.auth, { ...nominee, resource: 'admin' }), { code: '42501' });
      assert.equal((await register(next.auth, nominee)).rowCount, 1);
      assert.equal((await register(next.auth, { ...nominee, principal: 'tenant-' + 'e'.repeat(64) })).rowCount, 0);
      for (const actor of [member, second]) {
        assert.equal((await register(next.auth, actor)).rowCount, 1);
        assert.equal((await register(next.auth, actor)).rowCount, 0);
        await withScope(next.auth, actor, async db => {
          assert.deepEqual((await db.query('SELECT subject FROM pilot_auth.accounts')).rows, [{ subject: actor.principal }]);
          for (const table of ['limits','challenges','sessions'])
            assert.equal((await db.query('SELECT FROM pilot_auth.' + table)).rowCount, 0);
          await db.query("INSERT INTO pilot_auth.limits (bucket,events,expires_at) VALUES ('sends','{11}',now()+interval '1 hour')");
        });
      }
      await assert.rejects(withScope(next.auth, member, db => db.query('UPDATE pilot_auth.accounts SET disabled=true')), { code: '42501' });
      await assert.rejects(withScope(next.auth, member, db => db.query('UPDATE pilot_auth.accounts SET subject=$1', [second.principal])), { code: '42501' });
      await assert.rejects(register(next.auth, { ...member, principal: 'member-' + 'e'.repeat(64), role: 'guard' }), { code: '42501' });
      assert.equal((await next.auth.query('SELECT FROM pilot_auth.accounts')).rowCount, 0);
      await root.query('UPDATE pilot_auth.accounts SET disabled=true WHERE subject=$1', [member.principal]);
      await withScope(next.auth, member, async db => {
        assert.deepEqual((await db.query('SELECT disabled,revision FROM pilot_auth.accounts')).rows, [{ disabled: true, revision: 2 }]);
      });
    } finally { await next.close(); }
    const populated = await snapshot(root);
    assert.deepEqual(await run('upgrade'), { status: 'current' });
    // Application rollback retains the wider key. The former runtime uses
    // this exact subject-bound account query and untargeted conflict clause.
    const rollback = poolFor(input);
    try {
      assert.equal((await register(rollback.auth, { ...invited, principal: 'e'.repeat(64) })).rowCount, 0);
      assert.equal((await register(rollback.auth, { ...invited, principal: 'member-invalid' })).rowCount, 0);
      await withScope(rollback.auth, invited, async db => {
        assert.deepEqual((await db.query('SELECT revision, disabled FROM pilot_auth.accounts FOR UPDATE')).rows,
          [{ revision: 1, disabled: false }]);
        assert.equal((await db.query(`SELECT 1 FROM pilot_auth.sessions s JOIN pilot_auth.accounts a
          USING (tenant,campus,subject,revision) WHERE NOT disabled AND NOT revoked`)).rowCount, 1);
        assert.equal((await db.query('SELECT 1 FROM pilot_auth.challenges WHERE verifying')).rowCount, 1);
        assert.deepEqual((await db.query("SELECT events FROM pilot_auth.limits WHERE bucket='sends'")).rows, [{ events: ['5','9'] }]);
      });
    } finally { await rollback.close(); }
    assert.deepEqual(await snapshot(root), populated);
  });
}, 60_000);

it('refuses a competing job, wrong marker, unexpected relations or rules and altered access', async () => {
  await withEmptyCluster(async (input, inspect) => {
    await authDatabase(input, 'previous');
    const root = inspect('pilot_auth');
    const run = () => upgradePilotAuth(input, 'upgrade');
    await root.query('SELECT pg_advisory_lock(724819,160015)');
    await assert.rejects(run(), /migration lock/);
    await root.query('SELECT pg_advisory_unlock(724819,160015)');
    await root.query(`COMMENT ON DATABASE pilot_auth IS 'rmz-install-${'0'.repeat(64)}'`);
    await assert.rejects(run(), /writer preflight/);
    await root.query(`COMMENT ON DATABASE pilot_auth IS '${previousInstall}'`);
    for (const [create, remove] of [
      [`CREATE VIEW pilot_auth.unreviewed AS SELECT subject FROM pilot_auth.accounts;
        GRANT SELECT ON pilot_auth.unreviewed TO rmz_pilot_runtime`, 'DROP VIEW pilot_auth.unreviewed'],
      ['CREATE SEQUENCE pilot_auth.unreviewed', 'DROP SEQUENCE pilot_auth.unreviewed'],
      ['CREATE MATERIALIZED VIEW pilot_auth.unreviewed AS SELECT 1 AS id', 'DROP MATERIALIZED VIEW pilot_auth.unreviewed'],
      ['CREATE RULE unreviewed AS ON UPDATE TO pilot_auth.accounts DO INSTEAD NOTHING',
        'DROP RULE unreviewed ON pilot_auth.accounts'],
    ]) {
      await root.query(create);
      await assert.rejects(upgradePilotAuth(input, 'inspect'), /catalog preflight/);
      await assert.rejects(run(), /catalog preflight/);
      await root.query(remove);
      assert.deepEqual(await upgradePilotAuth(input, 'inspect'), { status: 'pending' });
    }
    await root.query('ALTER TABLE pilot_auth.accounts NO FORCE ROW LEVEL SECURITY');
    await assert.rejects(run(), /catalog preflight/);
    await root.query('ALTER TABLE pilot_auth.accounts FORCE ROW LEVEL SECURITY');
    await root.query('ALTER ROLE rmz_pilot_runtime CREATEROLE');
    await assert.rejects(run(), /writer preflight/);
    await root.query('ALTER ROLE rmz_pilot_runtime NOCREATEROLE');
    await root.query('GRANT UPDATE (disabled) ON pilot_auth.accounts TO rmz_pilot_runtime');
    await assert.rejects(run(), /catalog preflight/);
    assert.deepEqual((await root.query(`SELECT pg_get_constraintdef(oid) AS pk FROM pg_constraint
      WHERE conrelid='pilot_auth.accounts'::regclass AND contype='p'`)).rows, [{ pk: 'PRIMARY KEY (tenant, campus)' }]);
  });
}, 60_000);

it('recognises the fresh schema, and scopes staff history and guest proof replacement to their actors', async () => {
  await withEmptyCluster(async (input, inspect) => {
    await authDatabase(input, 'fresh');
    assert.deepEqual(await upgradePilotAuth(input, 'inspect'), { status: 'current' });
    const runtime = poolFor(input);
    const root = inspect('pilot_auth');
    const admin = { ...invited, role: 'site-admin', resource: 'admin', grantId: 'e'.repeat(64), sessionId: randomUUID() };
    const reader = { ...invited, role: 'staff-reader', resource: 'staff', principal: 'pilot-staff', grantId: 'pilot-staff' };
    const guest = { ...invited, role: 'visitor', resource: 'visitor', grantId: 'guest-link', principal: 'f'.repeat(64) };
    const assigned = {
      tenant: 'headrun', campus: 'headrun-pilot', guestId: 'guest-a', visitId: 'visit-a', memberId: 'member-a',
      hostId: 'host-a', grantId: 'grant-a', entitlementId: 'entitlement-a', meetingPlaceId: 'desk-a',
      grantVersion: 1, memberVersion: 1, start: Date.now(), end: Date.now() + 3600_000,
    };
    const history = (actor: typeof invited) => withScope(runtime.auth, actor, db => db.query(
      'SELECT revision,revoked FROM pilot_auth.staff_assignments ORDER BY revision'));
    const operation = randomUUID();
    const employee = randomUUID();
    const employment = randomUUID();
    const assign = (actor: typeof invited, revision = 1, operationId = operation) =>
      withScope(runtime.auth, actor, db => db.query(`INSERT INTO pilot_auth.staff_assignments
        (slot_id,revision,portal,role_name,resource,employee_ref,employee_principal,
         starts_at,ends_at,revoked,operation_id,admin_session_id) VALUES
        ('pilot-runner-b-outlet-a',$1,'delivery-runner','runner','outlet-a',$2,$3,
         now(),now()+interval '8 hours',$4,$5,$6)`,
      [revision, employment, employee, revision > 1, operationId, admin.sessionId]));
    try {
      await register(runtime.auth, invited);
      await assert.rejects(assign(admin), { code: '42501' }); // No authenticated session.
      await withScope(runtime.auth, admin, db => db.query(`INSERT INTO pilot_auth.sessions
        (revision,session_id,principal,credential_hash,mfa_verified)
        VALUES (1,$1,'pilot-administrator','credential-hash',true)`, [admin.sessionId]));
      await assert.rejects(assign(reader), { code: '42501' });
      await assert.rejects(assign({ ...admin, grantId: 'a'.repeat(64) }), { code: '42501' });
      await assign(admin);
      await assert.rejects(assign(admin, 2), { code: '23505' });
      await assign(admin, 2, randomUUID());
      assert.deepEqual((await history(reader)).rows, [{ revision: 1, revoked: false }, { revision: 2, revoked: true }]);
      assert.equal((await history(admin)).rowCount, 2);
      for (const actor of [invited, member, guest, { ...reader, grantId: 'other' },
        { ...reader, campus: 'other' }, { ...reader, tenant: 'other' }]) assert.equal((await history(actor)).rowCount, 0);
      await assert.rejects(withScope(runtime.auth, admin, db => db.query(
        'UPDATE pilot_auth.staff_assignments SET revoked=false')), { code: '42501' });
      await assert.rejects(withScope(runtime.auth, admin, db => db.query('DELETE FROM pilot_auth.staff_assignments')), { code: '42501' });
      await root.query('UPDATE pilot_auth.accounts SET disabled=true WHERE subject=$1', [invited.principal]);
      await assert.rejects(assign(admin, 3, randomUUID()), { code: '42501' });

      const issue = (assignment: object) => withScope(runtime.auth, guest, db => db.query(
        `INSERT INTO pilot_auth.guest_links (proof_hash,assignment,expires_at) VALUES ($1,$2,now()+interval '1 hour')`,
        ['1'.repeat(64), assignment]));
      await assert.rejects(issue({ ...assigned, email: 'fixture@example.invalid' }), { code: '23514' });
      await assert.rejects(issue({ ...assigned, grantId: undefined }), { code: '23514' });
      await issue(assigned);
      await assert.rejects(withScope(runtime.auth, guest, db => db.query(
        'UPDATE pilot_auth.guest_links SET consumed_at=now()')), { code: '23514' });
      await withScope(runtime.auth, guest, async db => {
        assert.equal((await db.query(`UPDATE pilot_auth.guest_links SET session_id=gen_random_uuid(),
          credential_hash=$1,idle_until=now()+interval '5 minutes',consumed_at=now() WHERE consumed_at IS NULL`,
        ['2'.repeat(64)])).rowCount, 1);
        assert.equal((await db.query(`UPDATE pilot_auth.guest_links SET proof_hash=$1,session_id=NULL,
          credential_hash=NULL,idle_until=NULL,consumed_at=NULL`, ['3'.repeat(64)])).rowCount, 1);
      });
      await assert.rejects(withScope(runtime.auth, guest, db => db.query(
        'UPDATE pilot_auth.guest_links SET subject=$1', [invited.principal])), { code: '42501' });
      for (const actor of [admin, reader, { ...guest, principal: invited.principal }, { ...guest, campus: 'other' },
        { ...guest, tenant: 'other' }, { ...guest, grantId: 'other' }, { ...guest, resource: 'customer' }]) {
        await withScope(runtime.auth, actor, async db => {
          assert.equal((await db.query('SELECT FROM pilot_auth.guest_links')).rowCount, 0);
          assert.equal((await db.query('UPDATE pilot_auth.guest_links SET revoked=true')).rowCount, 0);
        });
      }
      await checkPhotoAccess(runtime.auth, root);
      const tables = ['guest_links','staff_assignments','repair_photos'];
      const original = await snapshot(root, tables);
      assert.deepEqual(await upgradePilotAuth(input, 'upgrade'), { status: 'current' });
      assert.deepEqual(await snapshot(root, tables), original);
    } finally { await runtime.close(); }
  });
}, 60_000);

async function checkPhotoAccess(pool: Pool, root: Pool) {
  const uploader = { ...member, resource: 'tower-a', sessionId: randomUUID() };
  const facilities = { ...uploader, principal: 'technician', role: 'facilities' };
  const cleaner = { ...uploader, role: 'photo-cleanup', principal: 'photo-cleanup' };
  const reference = 'photo-' + '4'.repeat(64);
  const insert = (session: string) => withScope(pool, uploader, async db => {
    await db.query("SELECT set_config('pilot.photo_session',$1,true),set_config('pilot.photo_ref',$2,true)", [session, reference]);
    return db.query(`INSERT INTO pilot_auth.repair_photos (tenant,campus,resource,principal,role_name,grant_id,grant_version,
      session_id,reference,record_id,purpose,payload) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'request-a','REQUEST_PHOTO',$10)`,
    [uploader.tenant, uploader.campus, uploader.resource, uploader.principal, uploader.role, uploader.grantId,
      uploader.grantVersion, uploader.sessionId, reference, Buffer.alloc(29)]);
  });
  const read = (actor: typeof invited, ref = '') => withScope(pool, actor, async db => {
    await db.query("SELECT set_config('pilot.photo_ref',$1,true)", [ref]);
    return (await db.query('SELECT FROM pilot_auth.repair_photos')).rowCount;
  });
  const purge = (actor: typeof invited) => withScope(pool, actor, db => db.query('DELETE FROM pilot_auth.repair_photos'));
  await assert.rejects(insert(randomUUID()), { code: '42501' });
  await insert(uploader.sessionId);
  assert.equal(await read(uploader), 0);
  assert.equal(await read(uploader, '$quota'), 1);
  assert.equal(await read(facilities, '$quota'), 0);
  assert.equal(await read(facilities, reference), 1);
  assert.equal(await read({ ...facilities, role: 'lobby-manager' }, reference), 0);
  assert.equal(await read({ ...facilities, campus: 'other' }, reference), 0);
  assert.equal(await read({ ...facilities, resource: 'tower-b' }, reference), 0);
  assert.equal((await purge(cleaner)).rowCount, 0);
  await root.query(`UPDATE pilot_auth.repair_photos SET created_at=now()-interval '25 hours',
    expires_at=now()-interval '1 hour' WHERE reference=$1`, [reference]);
  assert.equal(await read(facilities, reference), 0);
  assert.equal((await purge(uploader)).rowCount, 0);
  assert.equal((await purge(cleaner)).rowCount, 1);
  await insert(uploader.sessionId);
}
