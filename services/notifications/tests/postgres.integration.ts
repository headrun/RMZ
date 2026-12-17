// node_modules/.bin/tsx services/notifications/tests/postgres.integration.ts
// PRD-10/37, W-03/04/13. Only two new private databases on a disposable Unix socket.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempDisposableSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Authority } from '@rmz/contracts';
import { commonMigrationUrl, recordsMigrationUrl, UnknownCommitError, withScope } from '@rmz/db-core';
import { createPublisher, type Delivery, type Event } from '@rmz/event-store';
import { Pool } from 'pg';
import { createPostgresReception } from '../../visitors-and-parcels/src/postgres.ts';
import { checkInCommand, second, seedReception } from '../../visitors-and-parcels/tests/postgres-fixture.ts';
import { createPostgresArrivalConsumer, type PostgresArrivalOptions } from '../src/postgres.ts';

const bin = process.env.PG16_BIN ?? (process.platform === 'darwin'
  ? '/opt/homebrew/opt/postgresql@16/bin' : '/usr/lib/postgresql/16/bin');
const pg = (tool: string, ...args: string[]) => execFileSync(join(bin, tool), args, {
  env: { LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8',
});

// Execute the real COMMIT, then drop only its reply so the caller has to recover under fresh authority.
function loseCommitReply(db: Pool): Pool {
  return {
    async connect() {
      const client = await db.connect();
      return {
        getTransactionStatus: () => client.getTransactionStatus(),
        release: (destroy: boolean) => client.release(destroy),
        async query(sql: string, params: unknown[]) {
          const result = await client.query(sql, params);
          if (sql === 'COMMIT') throw new Error('Synthetic lost COMMIT acknowledgement');
          return result;
        },
      };
    },
  } as unknown as Pool;
}

async function exercise(socket: string) {
  const pools: Pool[] = [];
  function pool(database: string, user: string) {
    const client = new Pool({
      database, user, host: socket, port: 5432, ssl: false, max: 1, password: 'unused-local',
      application_name: 'rmz-synthetic-arrivals', options: '-c statement_timeout=5000', connectionTimeoutMillis: 5000,
    });
    pools.push(client);
    return client;
  }
  const owner = pool('postgres', 'scratch');
  const inbound = (user: string) => pool('notifications', user);
  const outbound = (user: string) => pool('visitors', user);
  try {
    assert.equal((await owner.query('SHOW listen_addresses')).rows[0].listen_addresses, '');
    await owner.query('CREATE DATABASE visitors');
    await owner.query('CREATE DATABASE notifications');
    await owner.query(`REVOKE ALL ON DATABASE visitors, notifications FROM PUBLIC;
      CREATE ROLE notification_migrator LOGIN NOSUPERUSER NOBYPASSRLS;
      CREATE ROLE notification_app LOGIN NOSUPERUSER NOBYPASSRLS;
      CREATE ROLE visitor_publisher LOGIN NOSUPERUSER NOBYPASSRLS;
      GRANT CONNECT, TEMP ON DATABASE notifications TO notification_migrator;
      GRANT CONNECT ON DATABASE notifications TO notification_app;
      GRANT CONNECT ON DATABASE visitors TO visitor_publisher`);
    const visitorAdmin = outbound('scratch');
    const { reception, visitWorker, command, receptionist, options } = await seedReception(visitorAdmin, outbound);
    const secondDesk = createPostgresReception({ ...options, pool: outbound('visitor_app') });
    await outbound('visitor_migrator').query(`GRANT SELECT, UPDATE (published_at, version, attempts, next_attempt_at)
      ON outbox_events TO visitor_publisher`);
    const admin = inbound('scratch');
    await admin.query('GRANT CREATE ON SCHEMA public TO notification_migrator');
    const migrator = inbound('notification_migrator');
    await migrator.query(readFileSync(commonMigrationUrl, 'utf8'));
    await migrator.query(readFileSync(new URL('../../../specs/services/notifications/001.sql', import.meta.url), 'utf8'));
    await migrator.query(readFileSync(recordsMigrationUrl, 'utf8'));
    await migrator.query(`INSERT INTO rmz_repository_roles(role_name, service_id) VALUES ('notification_app','notifications');
      GRANT SELECT ON rmz_repository_roles TO notification_app;
      GRANT SELECT, INSERT, UPDATE, DELETE ON rmz_records TO notification_app;
      GRANT SELECT, INSERT ON processed_events, notification_messages, audit, idempotency TO notification_app;
      GRANT SELECT ON notification_attempts TO notification_app`);
    const { tenant, campus, resource } = visitWorker;
    const actor: Authority = {
      tenant, campus, resource, role: 'notification-worker', principal: 'notify', grantId: 'notify-grant',
      grantVersion: 1, sessionId: 'notify-session', permissions: ['events.consume'],
    };
    const publisher: Authority = {
      ...actor, role: 'outbox-publisher', principal: 'sender', grantId: 'sender-grant',
      sessionId: 'sender-session', permissions: ['events.publish'],
    };
    const senderDB = outbound('visitor_publisher');
    const sender = createPublisher({
      service: 'visitors-and-parcels', pool: senderDB,
      verify: async (subject, permission) => subject.principal === publisher.principal &&
        subject.resource === resource && subject.tenant === tenant && subject.campus === campus &&
        permission === 'events.publish',
    }, { backoffMs: 1 });
    const deadline = new Date(Date.now() + 600_000).toISOString();
    const settings: Omit<PostgresArrivalOptions, 'pool'> = {
      digestKey: randomBytes(32),
      verify: async (subject, permission) => subject.principal === actor.principal &&
        subject.resource === resource && subject.tenant === tenant && subject.campus === campus &&
        subject.sessionId === actor.sessionId && subject.grantVersion === 1 && permission === 'events.consume',
      confirmArrival: event => reception.confirmArrival(event, visitWorker),
      eligibleUntil: async proof => proof.hostId === 'host-a' && proof.tenant === tenant && proof.campus === campus &&
        proof.resource === resource && proof.grantId === 'host-grant' && proof.grantVersion === 3 ? deadline : null,
    };
    const db = inbound('notification_app');
    const other = inbound('notification_app');
    const first = createPostgresArrivalConsumer({ ...settings, pool: db });
    const secondConsumer = createPostgresArrivalConsumer({ ...settings, pool: other });
    const count = (scope = actor) => withScope(db, scope, async client => (await client.query(`SELECT
      (SELECT count(*)::int FROM processed_events) AS events,
      (SELECT count(*)::int FROM audit) AS audits,
      (SELECT count(*)::int FROM notification_messages) AS alerts,
      (SELECT count(*)::int FROM notification_attempts) AS attempts`)).rows[0]);
    const empty = { events: 0, audits: 0, alerts: 0, attempts: 0 };
    const delivery = (event: Event, resource: string): Delivery => ({ producer: 'visitors-and-parcels', event, resource });

    const scans = await Promise.all([reception.dispatch(command), secondDesk.dispatch(checkInCommand(second))]);
    assert.deepEqual(scans[0], scans[1]);
    const source = await withScope(senderDB, publisher, async client =>
      (await client.query<{ envelope: Event }>('SELECT envelope FROM outbox_events')).rows);
    assert.equal(source.length, 1);
    const event = source[0].envelope;
    assert.equal(event.type, 'visitor.arrival-confirmed');
    const message = delivery(event, resource);
    assert.equal(await first.lookup(actor, message), undefined);
    for (const patch of [{ tenant: 'other' }, { campus: 'other' }, { resource: 'other' },
      { sessionId: 'stale' }, { role: 'employee' }, { grantVersion: 2 }]) {
      await assert.rejects(first.consume({ ...actor, ...patch }, message), { code: 'FORBIDDEN' });
    }
    const wrongHost = { ...event, data: { ...event.data, hostId: 'another' } };
    await assert.rejects(first.consume(actor, { ...message, event: wrongHost }), { code: 'FORBIDDEN' });
    let checks = 0;
    const withdrawn = createPostgresArrivalConsumer({
      ...settings, pool: db, eligibleUntil: async () => ++checks < 3 ? deadline : null,
    });
    await assert.rejects(withdrawn.consume(actor, message), { code: 'FORBIDDEN' });
    assert.equal(checks, 3);
    assert.deepEqual(await count(), empty);

    // Simulate transport redelivery to separate consumer processes and lose their publication ACK.
    let results: string[] = [];
    const sent = await sender.publishNext(publisher, async (raw, target) => {
      const item = delivery(raw, target);
      results = await Promise.all([first.consume(actor, item), secondConsumer.consume(actor, item)]);
      throw new Error('Synthetic lost publication ACK');
    });
    assert.equal(sent, 'RETRY');
    assert.deepEqual(results.sort(), ['APPLIED', 'DUPLICATE']);
    const restarted = createPostgresArrivalConsumer({ ...settings, pool: inbound('notification_app') });
    const status = await restarted.lookup(actor, message);
    assert.equal(status?.id, event.data.arrivalId);
    assert.equal(status?.state, 'QUEUED');
    await delay(5);
    assert.equal(await sender.publishNext(publisher, async (raw, target) => {
      assert.deepEqual(raw, event);
      assert.equal(await restarted.consume(actor, delivery(raw, target)), 'DUPLICATE');
      return 'ACK';
    }), 'PUBLISHED');
    assert.deepEqual(await count(), { events: 1, audits: 1, alerts: 1, attempts: 0 });
    for (const patch of [{ tenant: 'other' }, { campus: 'other' }, { resource: 'other' }]) {
      assert.deepEqual(await count({ ...actor, ...patch }), empty);
    }
    await assert.rejects(first.consume(actor, delivery({ ...event, correlationid: 'different' }, resource)),
      { code: 'EVENT_CONFLICT' });
    const reissued = delivery({ ...event, id: randomUUID() }, resource);
    assert.equal(await first.consume(actor, reissued), 'STALE');
    assert.deepEqual(await count(), { events: 2, audits: 2, alerts: 1, attempts: 0 });
    await assert.rejects(withdrawn.consume(actor, message), { code: 'FORBIDDEN' });
    assert.equal((await db.query('SELECT count(*)::int AS n FROM notification_messages')).rows[0].n, 0);

    // Another member of the same group gets an independent intent. Lose the database reply this time.
    await reception.dispatch(checkInCommand(receptionist, 'member-b'));
    const next = await withScope(senderDB, publisher, async client =>
      (await client.query<{ envelope: Event }>('SELECT envelope FROM outbox_events WHERE published_at IS NULL')).rows);
    assert.equal(next.length, 1);
    const nextMessage = delivery(next[0].envelope, resource);
    const lost = createPostgresArrivalConsumer({ ...settings, pool: loseCommitReply(other) });
    await assert.rejects(lost.consume(actor, nextMessage), UnknownCommitError);
    const recovery = await restarted.lookup(actor, nextMessage);
    assert.equal(recovery?.state, 'QUEUED');
    assert.notEqual(recovery?.id, status?.id);
    assert.equal(await restarted.consume(actor, nextMessage), 'DUPLICATE');
    assert.deepEqual(await count(), { events: 3, audits: 3, alerts: 2, attempts: 0 });
    const evidence = await withScope(db, actor, async client =>
      (await client.query(`SELECT count(DISTINCT provider_key)::int AS keys,
       count(*) FILTER (WHERE origin_grant_id = 'host-grant' AND origin_grant_version = 3 AND
       recipient_id = 'host-a' AND state = 'QUEUED' AND purpose = 'HOST_ARRIVAL')::int AS queued
       FROM notification_messages`)).rows[0]);
    assert.deepEqual(evidence, { keys: 2, queued: 2 });
    console.log('PASS W-03/04/13 PG16 S05 → S02. Two isolated databases, concurrent scans and deliveries, revoked host rollback, lost publication and COMMIT acknowledgements, fresh lookup, two guests, two durable intents, zero provider attempts.');
  } finally {
    await Promise.all(pools.map(db => db.end()));
  }
}

assert.match(pg('postgres', '--version'), /PostgreSQL\) 16\./);
const scratch = mkdtempDisposableSync('/tmp/rmz-arrivals-');
const data = join(scratch.path, 'data');
try {
  pg('initdb', '-D', data, '-U', 'scratch', '--auth-local=trust', '--auth-host=reject', '--locale=C', '-E', 'UTF8');
  pg('pg_ctl', '-D', data, '-w', '-l', join(scratch.path, 'log'), '-o',
    "-c listen_addresses='' -p 5432 -k " + scratch.path, 'start');
  try {
    await exercise(scratch.path);
  } finally {
    pg('pg_ctl', '-D', data, '-w', '-m', 'fast', 'stop');
  }
} finally {
  scratch.remove();
}
