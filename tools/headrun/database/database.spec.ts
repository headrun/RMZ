import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { it } from 'vitest';
import { withRecords, withScope } from '../../../packages/db-core/src/index.ts';
import { freshInstall } from '../../../packages/db-core/src/provision.ts';
import { organiser } from '../../../packages/db-core/tests/fixtures.ts';
import { checkServicePool } from '../../../packages/platform-runtime/src/database.ts';
import { connection, pilotHost, pilotRoles, targets } from './config.ts';
import { withEmptyCluster } from './fixture.ts';
import { installPilot, pilotPlan, pilotPools } from './index.ts';

it('plans only reviewed migrations, a bounded extension role switch and separate auth', () => {
  const plan = pilotPlan();
  assert.equal(plan.databases.length, 14);
  assert.deepEqual(plan, pilotPlan());
  assert.doesNotMatch(JSON.stringify(plan), /DROP DATABASE|DROP ROLE|PASSWORD |TRUNCATE TABLE/i);
  for (const d of freshInstall({ mode: 'direct' }).flatMap(p => p.databases)) {
    const entry = plan.databases.find(t => t.service === d.service)!;
    assert.deepEqual(entry.sources, d.sources);
    if (d.service !== 'bookings') assert.equal(entry.install, d.install);
    else assert.equal(entry.install.replace('SET LOCAL ROLE NONE;\n', '').replace('\nSET LOCAL ROLE owner_bookings;\n\n-- One', '\n\n-- One')
      .replace(entry.schemaSha256, d.schemaSha256), d.install);
  }
  const pools = pilotPools({
    host: pilotHost, port: 5432, passwords: Object.fromEntries(pilotRoles.map(role => [role, randomBytes(32).toString('hex')])),
  });
  assert.equal(pools.auth.totalCount, 0);
  assert.throws(() => pools.pool('pilot_auth' as never), /Unknown/);
  return pools.close();
});

it('rejects other sockets, maintenance objects, concurrent attempts and existing databases before writes', async () => {
  await withEmptyCluster(async (input, inspect) => {
    const root = inspect('postgres');
    const before = async () => (await root.query(`SELECT datname, datacl::text FROM pg_database ORDER BY datname`)).rows;
    const unchanged = await before();
    await assert.rejects(installPilot({ ...input, host: pilotHost + '-other' }), /dedicated/);
    await assert.rejects(installPilot({ ...input, host: 'localhost' }), /dedicated/);
    await assert.rejects(installPilot({ ...input, port: 5433 }), /dedicated/);
    await assert.rejects(installPilot({ ...input, passwords: {} }), /credentials/);
    const [a, b] = pilotRoles;
    await assert.rejects(installPilot({ ...input, passwords: { ...input.passwords, [a]: input.passwords[b] } }), /credentials/);
    await assert.rejects(installPilot({ ...input, adminPassword: input.passwords[a] }), /migration credential/);
    assert.throws(() => pilotPools(input), /Migration credentials/);
    await root.query('SELECT pg_advisory_lock(724819,160014)');
    await assert.rejects(installPilot(input), /preflight/);
    await root.query('SELECT pg_advisory_unlock(724819,160014)');
    await inspect('template1').query('CREATE TABLE public.customer_data(id int)');
    await assert.rejects(installPilot(input), /preflight/);
    assert.deepEqual(await before(), unchanged);
    await root.query('CREATE DATABASE existing_customer TEMPLATE template0');
    const customer = await before();
    await assert.rejects(installPilot(input), /preflight/);
    assert.deepEqual(await before(), customer);
    assert.equal((await root.query('SELECT FROM pg_roles WHERE rolname=ANY($1)', [pilotRoles])).rowCount, 0);
  });
}, 60_000);

it('refuses partial installations without activating or resetting previously created roles', async () => {
  await withEmptyCluster(async (input, inspect) => {
    const root = inspect('postgres');
    const installer = new Client(connection(input, 'postgres', 'postgres', input.adminPassword));
    await installer.connect();
    try {
      const plan = pilotPlan();
      await installer.query(plan.bootstrap);
      await assert.rejects(installer.query(plan.verify), /Unsafe pilot activation/);
    } finally { await installer.end(); }
    await assert.rejects(installPilot(input), /preflight/);
    const { rows } = await root.query('SELECT rolcanlogin FROM pg_roles WHERE rolname=ANY($1)', [pilotRoles]);
    assert.equal(rows.length, 14);
    assert.ok(rows.every(r => !r.rolcanlogin));
  });
}, 60_000);

it('installs once with a non-superuser, isolates 14 SCRAM roles, and keeps auth and service data scoped', async () => {
  await withEmptyCluster(async (input, inspect) => {
    const { host, port, passwords } = input;
    const config = { host, port, passwords };
    const root = inspect('postgres');
    assert.deepEqual(await installPilot(input), { databases: 14, roles: 14 });
    const pools = pilotPools(config);
    const actor = { ...organiser, tenant: 'headrun', campus: 'pilot', resource: 'customer', role: 'employee' };
    try {
      for (const [i, t] of targets.entries()) {
        const db = t.service === 'pilot_auth' ? pools.auth : pools.pool(t.service);
        assert.equal(db.totalCount, 0);
        assert.equal(db.options.min, 0);
        assert.equal(db.options.max, 2);
        assert.deepEqual((await db.query(`SELECT current_user, current_database(),
          ARRAY(SELECT datname::text FROM pg_database WHERE datallowconn AND datname<>'cloudsqladmin'
            AND has_database_privilege(oid,'CONNECT,CREATE,TEMP')) AS allowed`)).rows, [
          { current_user: t.runtime, current_database: t.database, allowed: [t.database] },
        ]);
        const foreign = targets[(i + 1) % targets.length].database;
        const wrong = new Client(connection(config, t.runtime, foreign, passwords[t.runtime]));
        try { await assert.rejects(wrong.connect(), { code: '42501' }); }
        finally { await wrong.end(); }
        await assert.rejects(db.query(`SET ROLE ${t.owner}`), { code: '42501' });
        if (t.service === 'pilot_auth') continue;
        assert.equal(await checkServicePool(db, t.service), true);
        const key = randomBytes(32);
        const subject = { ...actor, permissions: [t.service + '.pilotCheck'] };
        await withRecords(db, subject, t.service, key, async r => { r.map('Probe').set('id', t.service); });
        await withRecords(db, { ...subject, campus: 'other' }, t.service, key, async r => {
          assert.equal(r.map('Probe').size, 0);
        });
        await withRecords(db, subject, t.service, key, async r => { assert.equal(r.map('Probe').get('id'), t.service); });
      }
      const ext = await inspect('bookings').query("SELECT extowner::regrole::text AS owner FROM pg_extension WHERE extname='btree_gist'");
      assert.deepEqual(ext.rows, [{ owner: 'postgres' }]);
      await withScope(pools.auth, actor, db => db.query('INSERT INTO pilot_auth.accounts (subject) VALUES ($1)', [actor.principal]));
      await assert.rejects(withScope(pools.auth, actor, db => db.query('UPDATE pilot_auth.accounts SET disabled=true')), { code: '42501' });
      await withScope(pools.auth, { ...actor, tenant: 'another' }, async db => {
        assert.equal((await db.query('SELECT FROM pilot_auth.accounts')).rowCount, 0);
      });
      assert.equal((await pools.auth.query('SELECT FROM pilot_auth.accounts')).rowCount, 0);
      await assert.rejects(installPilot(input), /preflight/);
      assert.equal((await inspect('pilot_auth').query('SELECT FROM pilot_auth.accounts')).rowCount, 1);
      const wrongPassword = new Client(connection(config, 'rmz_pilot_runtime', 'pilot_auth', passwords.app_bookings));
      try { await assert.rejects(wrongPassword.connect(), { code: '28P01' }); }
      finally { await wrongPassword.end(); }
      await root.query('GRANT CONNECT ON DATABASE events TO app_bookings');
      const unsafe = pilotPools(config);
      try { await assert.rejects(unsafe.pool('bookings').query('SELECT 1'), /Unsafe pilot database/); }
      finally { await unsafe.close(); }
      await pools.pool('bookings').end();
      await Promise.all([pools.close(), pools.close()]);
      assert.ok(pools.auth.ended);
    } finally { await pools.close(); }
  });
}, 90_000);
