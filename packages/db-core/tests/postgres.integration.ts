// pnpm exec tsx packages/db-core/tests/postgres.integration.ts
// PG16_BIN may point at a different local PostgreSQL 16 bin directory. No external DB URL.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempDisposableSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { envelope, version, type Authority } from '@rmz/contracts/core';
import { domain as events } from '@rmz/contracts/events';
import { sql } from 'drizzle-orm';
import { Pool, type PoolClient } from 'pg';
import { commonMigrationUrl, withDrizzleScope, withScope } from '../src/index.ts';
import { organiser } from './fixtures.ts';
import { exerciseRecords } from './records.integration.ts';

const bin = process.env.PG16_BIN ?? (process.platform === 'darwin'
  ? '/opt/homebrew/opt/postgresql@16/bin' : '/usr/lib/postgresql/16/bin');
function pgTool(tool: string, ...args: string[]) {
  return execFileSync(join(bin, tool), args, { env: { LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8' });
}

const tenantB = { ...organiser, tenant: 'tenant-b' };
const publisher = {
  ...organiser, principal: 'worker', role: 'outbox-publisher', grantId: 'job-grant', shiftId: undefined,
};
const digest = 'b'.repeat(64);
const operationId = 'operation-00000000000001';

function eventFor(scope: Authority, key: string) {
  return envelope.parse({
    specversion: '1.0', id: key, source: '/services/events', type: 'ticket.admitted', subject: 'registration-1',
    time: '2026-12-15T08:30:00Z', datacontenttype: 'application/json',
    tenantid: scope.tenant, campusid: scope.campus, entityversion: 1, correlationid: 'trace-1',
    causationid: key, schemaversion: version,
    data: events.emits['ticket.admitted'].parse({ eventId: 'event-1', organiserId: scope.resource, doorId: 'door-1' }),
  });
}

const putAudit = `INSERT INTO audit (event_id, request_id, app, action, outcome, reason)
  VALUES ($1, 'trace-1', 'partner', 'validateEventTicket', 'ALLOWED', 'VALID')`;
const putResult = `INSERT INTO idempotency (operation, operation_id, request_digest, outcome)
  VALUES ($1, $2, $3, '{"eventId":"event-1","decision":"ADMITTED","version":1}')`;
const putInbox = `INSERT INTO processed_events (consumer, source, event_id, payload_digest)
  VALUES ('reporting', '/services/events', $1, $2)`;
const putOutbox = 'INSERT INTO outbox_events (business_key, envelope) VALUES ($1, $2)';
const readRows = `SELECT pg_backend_pid() AS pid,
  (SELECT array_agg(tenant_id) FROM audit) AS audit,
  (SELECT array_agg(tenant_id) FROM idempotency) AS idempotency,
  (SELECT array_agg(tenant_id) FROM processed_events) AS inbox,
  (SELECT array_agg(tenant_id) FROM outbox_events) AS outbox`;

async function writeAll(client: PoolClient, scope: Authority, key: string) {
  await client.query(putAudit, [key]);
  await client.query(putResult, ['validateEventTicket', key, digest]);
  await client.query(putInbox, [key, digest]);
  await client.query(putOutbox, [key, eventFor(scope, key)]);
}

async function exercise(socket: string) {
  const pools: Pool[] = [];
  function pool(user: string, max = 1, options = '-c statement_timeout=5000') {
    const db = new Pool({
      user, max, database: 'postgres', host: socket, port: 5432, ssl: false,
      application_name: 'rmz-synthetic-db-test', connectionTimeoutMillis: 5000,
      password: 'unused-local-synthetic', options,
    });
    pools.push(db);
    return db;
  }
  const owner = pool('rmz_test_owner');
  const migrator = pool('rmz_migrator');
  const app = pool('rmz_runtime');
  const worker = pool('rmz_publisher');
  try {
    await owner.query(`
      CREATE ROLE rmz_migrator LOGIN NOSUPERUSER NOBYPASSRLS;
      CREATE ROLE rmz_runtime LOGIN NOSUPERUSER NOBYPASSRLS;
      CREATE ROLE rmz_publisher LOGIN NOSUPERUSER NOBYPASSRLS;
      CREATE ROLE rmz_bypass LOGIN NOSUPERUSER BYPASSRLS;
      GRANT CREATE ON SCHEMA public TO rmz_migrator;`);
    await migrator.query(readFileSync(commonMigrationUrl, 'utf8'));
    await migrator.query(`
      GRANT SELECT, INSERT ON audit, idempotency, processed_events, outbox_events TO rmz_runtime;
      GRANT SELECT, UPDATE (published_at, attempts, version, next_attempt_at) ON outbox_events TO rmz_publisher;
      -- Intentionally overgrant these columns to prove RLS denial independently of the ACL.
      GRANT UPDATE (tenant_id, campus_id, resource_id) ON outbox_events TO rmz_publisher;
      GRANT UPDATE, DELETE ON audit TO rmz_runtime;`);
    const policies = await owner.query(`SELECT relname FROM pg_class
      WHERE relrowsecurity AND relforcerowsecurity AND relowner = 'rmz_migrator'::regrole ORDER BY relname`);
    assert.deepEqual(policies.rows.map(r => r.relname), ['audit', 'idempotency', 'outbox_events', 'processed_events']);
    for (const unsafe of [
      owner, migrator, pool('rmz_bypass'),
      pool('rmz_runtime', 1, '-c default_transaction_read_only=on'),
      pool('rmz_runtime', 1, '-c app.tenant_id=contaminated'),
    ]) {
      await assert.rejects(withScope(unsafe, organiser, async () => assert.fail('unsafe connection')), /Unsafe database/);
    }

    const pid = (await app.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    async function checkVisible(scope: Authority, expected: string[] | null) {
      const row = await withScope(app, scope, async client => (await client.query(readRows)).rows[0]);
      assert.deepEqual(row, { pid, audit: expected, idempotency: expected, inbox: expected, outbox: expected });
    }
    async function checkReuse() {
      // Intentionally probe a raw, unscoped checkout after the previous transaction.
      const raw = await app.query(readRows);
      assert.deepEqual(raw.rows[0], { pid, audit: null, idempotency: null, inbox: null, outbox: null });
      await checkVisible(tenantB, [tenantB.tenant]);
      await checkVisible(organiser, [organiser.tenant]);
    }

    // pool.query evicts its client on a failed unscoped probe, so isolate that probe.
    await assert.rejects(pool('rmz_runtime').query(putAudit, [operationId]), { code: '42501' });
    for (const scope of [organiser, tenantB]) {
      await withScope(app, scope, client => writeAll(client, scope, operationId));
    }
    await checkReuse();
    for (const change of [
      { campus: 'campus-b' }, { principal: 'operator-b' }, { role: 'tenant-admin' },
      { resource: 'organiser-b' }, { grantId: 'grant-b' }, { grantVersion: 4 },
      { shiftId: 'shift-b' }, { shiftId: undefined },
    ]) await checkVisible({ ...organiser, ...change }, null);
    const drizzleRead = await withDrizzleScope(app, organiser, db =>
      db.execute(sql`SELECT tenant_id, pg_backend_pid() AS pid FROM audit`));
    assert.deepEqual(drizzleRead.rows, [{ tenant_id: organiser.tenant, pid }]);

    // Commit, application rejection, server cancellation, SQL error and swallowed failure
    // must all release this same physical connection without exposing its former tenant.
    const rollbackKey = 'operation-00000000000002';
    await assert.rejects(withScope(app, organiser, async client => {
      await writeAll(client, organiser, rollbackKey);
      throw new Error('cancelled command');
    }), /cancelled command/);
    await checkReuse();
    await assert.rejects(withScope(app, organiser, async client => {
      await writeAll(client, organiser, rollbackKey);
      await client.query("SET LOCAL statement_timeout = '25ms'");
      await client.query('SELECT pg_sleep(2)');
    }), { code: '57014' });
    await checkReuse();
    await assert.rejects(withScope(app, organiser, client => client.query('SELECT 1 / 0')), { code: '22012' });
    await checkReuse();
    await assert.rejects(withScope(app, organiser, async client => {
      await writeAll(client, organiser, rollbackKey);
      await assert.rejects(client.query('SELECT 1 / 0'), { code: '22012' });
    }), /did not commit/);
    await checkReuse();

    const deniedWrite = (statement: string, params: unknown[], code: string) =>
      assert.rejects(withScope(app, organiser, client => client.query(statement, params)), { code });
    await deniedWrite(`INSERT INTO audit (tenant_id, event_id, request_id, app, action, outcome, reason)
      VALUES ('tenant-b', 'invalid', 'trace', 'partner', 'validateEventTicket', 'ALLOWED', 'VALID')`, [], '42501');
    await deniedWrite(`INSERT INTO processed_events (campus_id, consumer, source, event_id, payload_digest)
      VALUES ('campus-b', 'reporting', '/services/events', 'invalid', $1)`, [digest], '42501');
    await deniedWrite(putResult, ['validateEventTicket', operationId, 'a'.repeat(64)], '23505');
    await deniedWrite(putInbox, [operationId, digest], '23505');
    await deniedWrite(putOutbox, [operationId, eventFor(organiser, 'another-id')], '23505');
    await deniedWrite(putOutbox, ['bad-scope', eventFor(tenantB, 'invalid')], '23514');
    await deniedWrite(putOutbox, ['bad-envelope', { id: 'invalid', source: '/services/events', type: 'ticket.admitted' }], '23514');
    await withScope(app, organiser, async client => {
      assert.equal((await client.query("UPDATE audit SET outcome = 'DENIED'")).rowCount, 0);
      assert.equal((await client.query('DELETE FROM audit')).rowCount, 0);
    });
    await checkReuse();
    await withScope(worker, publisher, async client => {
      await client.query("SELECT set_config('app.actor_id', ' ', true)");
      assert.equal((await client.query('SELECT event_id FROM outbox_events')).rowCount, 0);
    });
    for (const statement of [
      "UPDATE outbox_events SET tenant_id = 'foreign'",
      "UPDATE outbox_events SET campus_id = 'foreign'",
      "UPDATE outbox_events SET resource_id = 'foreign'",
    ]) await assert.rejects(withScope(worker, publisher, client => client.query(statement)), { code: '42501' });
    await withScope(worker, publisher, async client => {
      const mark = `UPDATE outbox_events SET published_at = statement_timestamp(),
        attempts = attempts + 1, version = version + 1 WHERE event_id = $1`;
      assert.equal((await client.query(mark, [operationId])).rowCount, 1);
      assert.equal((await client.query(mark, [operationId])).rowCount, 0);
    });
    const untouched = await withScope(app, tenantB, client => client.query('SELECT published_at FROM outbox_events'));
    assert.deepEqual(untouched.rows, [{ published_at: null }]);

    // A different operation can use the same key. A new grant version or duty cannot
    // silently replay an earlier command, even when the stored result is now hidden.
    await withScope(app, organiser, client => client.query(putResult, ['createCampusEvent', operationId, digest]));
    for (const change of [{ grantVersion: 4 }, { shiftId: 'shift-b' }]) {
      await assert.rejects(withScope(app, { ...organiser, ...change }, client =>
        client.query(putResult, ['validateEventTicket', operationId, digest])), { code: '23505' });
    }

    const concurrent = pool('rmz_runtime', 2);
    const results = await Promise.all(['worker-1', 'worker-2'].map(principal =>
      withScope(concurrent, { ...organiser, principal }, async client => {
        const receipt = await client.query(putInbox + ' ON CONFLICT DO NOTHING', ['race', digest]);
        if (receipt.rowCount) await client.query(putAudit, ['one-effect']);
        return receipt.rowCount;
      })));
    assert.deepEqual(results.sort(), [0, 1]);
    assert.equal((await owner.query("SELECT * FROM audit WHERE event_id = 'one-effect'")).rowCount, 1);

    console.log('PASS: forced RLS on 4 tables, non-owner isolation, pooled reuse, cancellation, denied writes, duplicate delivery and Drizzle');
    await exerciseRecords(owner, migrator, pool);
  } finally {
    await Promise.all(pools.map(db => db.end()));
  }
}

assert.match(pgTool('postgres', '--version'), /PostgreSQL\) 16\./);
const scratch = mkdtempDisposableSync('/tmp/rmz-db-core-');
const data = join(scratch.path, 'cluster');
try {
  pgTool('initdb', '-D', data, '-U', 'rmz_test_owner', '-A', 'trust', '--locale=C', '-E', 'UTF8', '--no-sync');
  pgTool('pg_ctl', '-D', data, '-w', '-l', join(scratch.path, 'log'),
    '-o', "-c listen_addresses='' -p 5432 -F -k " + scratch.path, 'start');
  try {
    await exercise(scratch.path);
  } finally {
    pgTool('pg_ctl', '-D', data, '-w', '-m', 'fast', 'stop');
  }
} finally {
  scratch.remove();
}
