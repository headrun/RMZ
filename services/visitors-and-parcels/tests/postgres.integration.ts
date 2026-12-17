// node_modules/.bin/tsx services/visitors-and-parcels/tests/postgres.integration.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withScope } from '@rmz/db-core';
import type { GatewayCall } from '@rmz/service-runtime';
import { Pool } from 'pg';
import { createPostgresReception } from '../src/postgres.ts';
import { checkInCommand, second, seedReception } from './postgres-fixture.ts';

const bin = process.env.PG16_BIN ?? (process.platform === 'darwin'
  ? '/opt/homebrew/opt/postgresql@16/bin' : '/usr/lib/postgresql/16/bin');
const command = (tool: string, ...args: string[]) => execFileSync(join(bin, tool), args, {
  encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' },
});
const status = (call: GatewayCall): GatewayCall => ({
  ...call, operation: 'getVisitorOperationStatus', operationId: undefined, input: { id: call.operationId },
});
function signal() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

// Drop only the result of a real successful COMMIT. Never suppress a database rejection.
function loseCommitReply(pool: Pool) {
  return {
    async connect() {
      const client = await pool.connect();
      return {
        getTransactionStatus: () => client.getTransactionStatus(),
        release: (destroy: boolean) => client.release(destroy),
        async query(text: string, params?: unknown[]) {
          const result = await client.query(text, params);
          if (text === 'COMMIT' && result.command === 'COMMIT') throw new Error('Synthetic lost COMMIT acknowledgement');
          return result;
        },
      };
    },
  } as unknown as Pool;
}

async function run(socket: string) {
  const pools: Pool[] = [];
  const connect = (user: string) => {
    const pool = new Pool({
      host: socket, port: 5432, user, database: 'postgres', max: 1, ssl: false,
      options: '-c statement_timeout=8000', connectionTimeoutMillis: 5000, password: 'unused-local',
    });
    pools.push(pool);
    return pool;
  };
  try {
    const admin = connect('scratch');
    const { pool, options, reception, command: first, visitWorker, receptionist } = await seedReception(admin, connect);
    const poolB = connect('visitor_app');
    const other = createPostgresReception({ ...options, pool: poolB });
    const pid = async (source: Pool) => (await source.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    assert.notEqual(await pid(pool), await pid(poolB));
    const privileges = (await pool.query(`SELECT current_user AS actor, rolsuper, rolbypassrls,
      pg_has_role((SELECT relowner FROM pg_class WHERE oid='visit_members'::regclass),'MEMBER') AS owns
      FROM pg_roles WHERE rolname=current_user`)).rows[0];
    assert.deepEqual(privileges, { actor: 'visitor_app', rolsuper: false, rolbypassrls: false, owns: false });
    const totals = async () => (await admin.query(`SELECT (SELECT count(*)::int FROM visit_arrivals) AS arrivals,
      (SELECT count(*)::int FROM outbox_events) AS events, (SELECT count(*)::int FROM idempotency) AS commands,
      (SELECT count(*)::int FROM audit) AS audits, (SELECT version::int FROM visits WHERE id='visit-a') AS version`)).rows[0];

    await assert.rejects(reception.dispatch(checkInCommand({ ...receptionist, role: 'guard' })), { code: 'FORBIDDEN' });
    const gate = createPostgresReception({ ...options, resolveVisitorValidation: () => ({
      kind: 'VISITOR', purpose: 'GATE', entitlementId: 'pass-member-a', memberId: 'member-a',
      version: 1, scanId: 'scan-gate', readerId: 'tower-a',
    }) });
    await assert.rejects(gate.dispatch(first), { code: 'FORBIDDEN' });
    for (const change of [{ tenant: 'tenant-b' }, { campus: 'campus-b' }, { resource: 'tower-b' }]) {
      const actor = { ...receptionist, ...change };
      await assert.rejects(reception.dispatch({ ...checkInCommand(actor), tenant: actor.tenant, campus: actor.campus }),
        { code: 'FORBIDDEN' });
    }
    // Refuse the final writer check, after the receipt, idempotency, outbox and audit inserts.
    let active = true;
    const revoked = createPostgresReception({ ...options, verify: async () => active,
      resolveVisitorValidation(input) { active = false; return options.resolveVisitorValidation(input); },
    });
    await assert.rejects(revoked.dispatch(first), { code: 'FORBIDDEN' });
    assert.deepEqual(await totals(), { arrivals: 0, events: 0, commands: 0, audits: 0, version: 1 });

    // Make overlap deterministic by holding the first command under the member lock.
    const held = signal();
    const unblock = signal();
    const leader = createPostgresReception({ ...options, resolveVisitorValidation: async input => {
      held.release();
      await unblock.promise;
      return options.resolveVisitorValidation(input);
    } });
    const firstPid = await pid(pool);
    const winner = leader.dispatch(first);
    await Promise.race([held.promise, winner.then(() => assert.fail('Member was never locked'))]);
    const challenge = checkInCommand(second);
    const competing = other.dispatch(challenge);
    const retry = createPostgresReception({ ...options, pool: connect('visitor_app') }).dispatch(first);
    // Observe both independent waiters (member row and command key) in PostgreSQL.
    const deadline = Date.now() + 5000;
    let blocked = 0;
    try {
      do {
        const rows = await admin.query(`SELECT pid FROM pg_stat_activity
          WHERE usename = 'visitor_app' AND $1 = ANY(pg_blocking_pids(pid))`, [firstPid]);
        blocked = rows.rows.length;
        if (blocked < 2) await delay(10);
      } while (blocked < 2 && Date.now() < deadline);
    } finally {
      unblock.release();
    }
    const [left, right, replay] = await Promise.all([winner, competing, retry]);
    assert.equal(blocked, 2);
    assert.deepEqual(left, right);
    assert.deepEqual(left, replay);
    assert.ok('arrivalId' in left);
    assert.deepEqual(await totals(), { arrivals: 1, events: 1, commands: 2, audits: 2, version: 2 });
    const event = (await admin.query('SELECT envelope FROM outbox_events')).rows[0].envelope;
    assert.equal(event.causationid, first.operationId);
    assert.equal(event.subject, 'member-a');
    assert.equal(event.data.arrivalId, left.arrivalId);
    assert.equal(event.type, 'visitor.arrival-confirmed');
    assert.deepEqual(await reception.confirmArrival(event, visitWorker), {
      tenant: 'tenant-a', campus: 'campus-a', resource: 'tower-a', ...event.data, version: 2,
      grantId: 'host-grant', grantVersion: 3, checkpoint: 'RECEPTION',
    });
    await assert.rejects(other.dispatch({ ...first, input: { ...first.input, validationId: 'changed' } }),
      { code: 'IDEMPOTENCY_CONFLICT' });
    await assert.rejects(other.dispatch({ ...first, authority: { ...receptionist, sessionId: 'changed' } }),
      { code: 'FORBIDDEN' });

    const lost = checkInCommand(receptionist, 'member-b');
    const dropped = createPostgresReception({ ...options, pool: loseCommitReply(pool) });
    await assert.rejects(dropped.dispatch(lost), { code: 'UNKNOWN_OUTCOME' });
    const fresh = createPostgresReception({ ...options, pool: connect('visitor_app') });
    const recovered = await fresh.dispatch(status(lost));
    assert.ok('outcome' in recovered && recovered.outcome.state === 'COMMITTED');
    const original = await fresh.dispatch(lost);
    assert.ok('arrivalId' in original);
    assert.equal(original.arrivalId, recovered.outcome.resultId);
    await assert.rejects(fresh.dispatch({ ...status(lost), authority: second }), { code: 'UNKNOWN_OUTCOME' });
    assert.deepEqual(await totals(), { arrivals: 2, events: 2, commands: 3, audits: 3, version: 3 });

    // Checkout wins on a third guest and closes the already arrived first guest too.
    await withScope(poolB, second, async client => {
      const changed = await client.query(`UPDATE visit_members SET state='CHECKED_OUT', checked_out_at=clock_timestamp(),
        version=version+1 WHERE id IN ('member-c','member-a')`);
      assert.equal(changed.rowCount, 2);
    });
    await assert.rejects(fresh.dispatch(checkInCommand(receptionist, 'member-c')), { code: 'FORBIDDEN' });
    await assert.rejects(fresh.dispatch({ ...first, operationId: randomUUID() }), { code: 'FORBIDDEN' });
    await assert.rejects(fresh.dispatch(first), { code: 'FORBIDDEN' });
    assert.deepEqual(await fresh.dispatch(status(first)), {
      outcome: { state: 'COMMITTED', resultId: left.arrivalId, version: 2 },
    });
    assert.deepEqual(await totals(), { arrivals: 2, events: 2, commands: 3, audits: 3, version: 3 });
    console.log('PASS W-13 PG16: forced-RLS non-owner, two desks and command retry, one alert per guest, lost COMMIT lookup, rollback, scope, gate and checkout denial.');
  } finally {
    await Promise.all(pools.map(pool => pool.end()));
  }
}

assert.match(command('postgres', '--version'), /PostgreSQL\) 16\./);
const scratch = mkdtempDisposableSync('/tmp/rmz-visits-');
const data = join(scratch.path, 'data');
try {
  command('initdb', '-D', data, '-U', 'scratch', '--auth-local=trust', '--auth-host=reject', '--no-locale', '-E', 'UTF8', '--no-sync');
  command('pg_ctl', '-D', data, '-w', '-l', join(scratch.path, 'log'), '-o',
    "-c listen_addresses='' -p 5432 -k " + scratch.path, 'start');
  try {
    await run(scratch.path);
  } finally {
    command('pg_ctl', '-D', data, '-w', '-m', 'fast', 'stop');
  }
} finally {
  scratch.remove();
}
