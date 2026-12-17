// node_modules/.bin/tsx packages/events/tests/postgres.integration.ts
// W-05 synthetic exchange in an isolated PostgreSQL 16 cluster. No external database URL.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempDisposableSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { commonMigrationUrl, withScope } from '@rmz/db-core';
import { createEventStore, createPublisher, type Consume, type Delivery, type Event,
  type Mutation } from '../src/index.ts';
import { commit, consumer, digestKey, employee, publisher, request, verify } from './fixtures.ts';

const bin = process.env.PG16_BIN ?? (process.platform === 'darwin'
  ? '/opt/homebrew/opt/postgresql@16/bin' : '/usr/lib/postgresql/16/bin');
function pg(tool: string, ...args: string[]) {
  return execFileSync(join(bin, tool), args, { env: { LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8' });
}

async function exercise(socket: string) {
  const pools: Pool[] = [];
  function pool(database: string, user: string) {
    const db = new Pool({
      database, user, host: socket, port: 5432, max: 1, ssl: false, application_name: 'rmz-synthetic-outbox',
      options: '-c statement_timeout=5000', connectionTimeoutMillis: 5000, password: 'unused-local',
    });
    pools.push(db);
    return db;
  }
  const owner = pool('postgres', 'scratch');
  try {
    assert.equal((await owner.query('SHOW listen_addresses')).rows[0].listen_addresses, '');
    await owner.query(`
      CREATE ROLE migrator LOGIN NOSUPERUSER NOBYPASSRLS;
      CREATE ROLE booking_app LOGIN NOSUPERUSER NOBYPASSRLS;
      CREATE ROLE dispatcher LOGIN NOSUPERUSER NOBYPASSRLS;
      CREATE ROLE inbox_app LOGIN NOSUPERUSER NOBYPASSRLS`);
    for (const db of ['bookings','notifications']) {
      await owner.query('CREATE DATABASE ' + db);
      await owner.query('REVOKE ALL ON DATABASE ' + db + ' FROM PUBLIC');
      await owner.query('GRANT CONNECT, TEMP ON DATABASE ' + db + ' TO migrator');
      await owner.query('GRANT CONNECT ON DATABASE ' + db + ' TO ' +
        (db === 'bookings' ? 'booking_app, dispatcher' : 'inbox_app'));
      const setup = pool(db, 'scratch');
      await setup.query('GRANT CREATE ON SCHEMA public TO migrator');
      if (db === 'bookings') await setup.query('CREATE EXTENSION btree_gist');
      const migrator = pool(db, 'migrator');
      await migrator.query(readFileSync(commonMigrationUrl, 'utf8'));
      const migration = new URL('../../../specs/services/' + db + '/001.sql', import.meta.url);
      await migrator.query(readFileSync(migration, 'utf8'));
      await migrator.query(db === 'bookings' ? `
        GRANT SELECT, INSERT ON audit, idempotency, outbox_events TO booking_app;
        GRANT SELECT, INSERT, UPDATE ON booking_slots, booking_reservations TO booking_app;
        GRANT SELECT, UPDATE (published_at, version, attempts, next_attempt_at) ON outbox_events TO dispatcher;
        GRANT INSERT ON audit TO dispatcher` : `
        GRANT SELECT, INSERT ON processed_events, notification_messages, audit TO inbox_app`);
    }

    const a = pool('bookings', 'booking_app');
    const b = pool('bookings', 'booking_app');
    const notifyA = pool('notifications', 'inbox_app');
    const notifyB = pool('notifications', 'inbox_app');
    const workerA = pool('bookings', 'dispatcher');
    const workerB = pool('bookings', 'dispatcher');
    const pid = async (db: Pool) => (await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    for (const [first, second] of [[a,b],[notifyA,notifyB],[workerA,workerB]]) {
      assert.notEqual(await pid(first), await pid(second));
    }
    const producer = (db: Pool) => createEventStore({ service: 'bookings', digestKey, pool: db, verify });
    const inbox = (db: Pool) => createEventStore({
      service: 'notifications', digestKey, pool: db, consumerRole: 'notification-worker', verify,
    });
    const publish = (db: Pool) => createPublisher(
      { service: 'bookings', pool: db, verify }, { maxAttempts: 2, backoffMs: 1 },
    );
    const first = producer(a);
    const second = producer(b);
    const { tenant, campus, principal, resource, grantId, grantVersion } = employee;
    await withScope(a, { ...employee, role: 'booking-inventory' }, async client => {
      await client.query(`INSERT INTO booking_slots(tenant_id,campus_id,tower_id,slot_id,resource_id,kind,label,
        starts_at,ends_at,first_unit,tenant_quota,owner,allocation,evidence_id,verified_until,price_paise)
        VALUES ($1,$2,$3,'slot-1','court-1','COURT','Synthetic court',now()+interval '1 day',
        now()+interval '25 hours',1,1,'PLATFORM','DEDICATED','proof',now()+interval '2 days',20000)`,
      [tenant,campus,resource]);
      await client.query("UPDATE booking_slots SET availability='PUBLISHED',version=2 WHERE slot_id='slot-1'");
    });
    await withScope(a, employee, async client => {
      await client.query(`INSERT INTO booking_reservations(tenant_id,campus_id,tower_id,booking_id,member_id,
        grant_id,grant_version,slot_id,owner,tenant_quota,unit_ordinal,state,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'slot-1','PLATFORM',1,1,'HELD',now()+interval '5 minutes')`,
      [tenant,campus,resource,request.input.bookingId,principal,grantId,grantVersion]);
    });
    const totals = () => withScope(a, employee, async client => (await client.query(`SELECT
      (SELECT state FROM booking_reservations) AS state,
      (SELECT count(*)::int FROM idempotency) AS commands,
      (SELECT count(*)::int FROM audit) AS audits,
      (SELECT count(*)::int FROM outbox_events) AS events`)).rows[0]);
    const mutate: Mutation<'confirmBooking'> = async (client, input) => {
      const result = await client.query(`UPDATE booking_reservations SET state='CONFIRMED',
        version=version+1, obligation_id=$1 WHERE booking_id=$2 AND state='HELD' AND version=$3`,
      [input.obligationId, input.bookingId, input.expectedVersion]);
      assert.equal(result.rowCount, 1);
      return commit;
    };

    // Duplicate business keys abort the entire transaction, including the first queued event.
    await assert.rejects(first.execute(employee, request, async (client, input) => {
      await mutate(client, input);
      return { ...commit, events: [...commit.events, ...commit.events] };
    }), { code: 'EVENT_CONFLICT' });
    assert.deepEqual(await totals(), { state: 'HELD', commands: 0, audits: 0, events: 0 });
    assert.equal(await second.lookup(employee, request), undefined);
    let calls = 0;
    const race: Mutation<'confirmBooking'> = async (client, input) => {
      calls++;
      await client.query('SELECT pg_sleep(0.03)');
      return mutate(client, input);
    };
    const results = await Promise.all([first.execute(employee, request, race), second.execute(employee, request, race)]);
    assert.deepEqual(results.map(r => r.replayed).sort(), [false,true]);
    assert.equal(calls, 1);
    assert.deepEqual(await totals(), { state: 'CONFIRMED', commands: 1, audits: 1, events: 1 });
    const { operation, operationId, correlationId } = request;
    const restarted = producer(pool('bookings', 'booking_app'));
    assert.deepEqual(await restarted.lookup(employee, { operation, operationId, correlationId }),
      { replayed: true, receipt: commit.receipt });
    assert.equal((await first.execute(employee, request, race)).replayed, true);
    await assert.rejects(second.execute(employee, { ...request, input: { ...request.input, obligationId: 'other' } }, race),
      { code: 'IDEMPOTENCY_CONFLICT' });
    await assert.rejects(second.execute({ ...employee, sessionId: 'other' }, request, race), { code: 'FORBIDDEN' });
    assert.equal(calls, 1);
    for (const change of [{ tenant: 'other' }, { campus: 'other' }, { resource: 'other' }]) {
      await assert.rejects(first.lookup({ ...employee, ...change }, request), { code: 'FORBIDDEN' });
      await withScope(a, { ...employee, ...change }, async client => {
        assert.equal((await client.query('SELECT * FROM outbox_events')).rowCount, 0);
      });
    }
    const delivery = (event: Event): Delivery => ({ producer: 'bookings', resource, event });
    const notify: Consume = async (client, event) => {
      assert.equal(event.type, 'booking.confirmed');
      await client.query(`INSERT INTO notification_messages(tenant_id,campus_id,resource_id,id,source_service,
        purpose,business_key,provider_key,origin_grant_id,origin_grant_version,recipient_id,recipient_role,state,expires_at)
        VALUES ($1,$2,$3,$4,'bookings','BOOKING_CONFIRMED',$5,$6,$7,$8,$9,'employee','QUEUED',now()+interval '1 hour')`,
      [tenant,campus,resource,event.id,event.subject,'provider-' + event.id,grantId,grantVersion,principal]);
      return 'APPLIED';
    };
    const counts = () => withScope(notifyA, consumer, async client => (await client.query(`SELECT
      (SELECT count(*)::int FROM processed_events) AS received,
      (SELECT count(*)::int FROM notification_messages) AS intents,
      (SELECT count(*)::int FROM audit) AS audits`)).rows[0]);
    const observed: Event[] = [];
    const fail = async (event: Event): Promise<'ACK'> => { observed.push(event); throw new Error('unavailable'); };
    assert.equal(await publish(workerA).publishNext(publisher, fail), 'RETRY');
    await delay(5);
    assert.equal(await publish(workerB).publishNext(publisher, fail), 'DEAD_LETTER');
    assert.deepEqual(observed[0], observed[1]);
    const sender = publish(workerA);
    assert.equal(await sender.publishNext(publisher, fail), 'IDLE');
    const [dead] = await sender.deadLetters(publisher);
    assert.equal(dead.eventId, observed[0].id);
    const retry = { eventId: dead.eventId, expectedVersion: dead.version, caseId: 'review-1' };
    await assert.rejects(sender.replay({ ...publisher, permissions: ['events.publish'] }, retry), { code: 'FORBIDDEN' });
    await sender.replay(publisher, retry);
    await assert.rejects(sender.replay(publisher, retry), { code: 'VERSION_CONFLICT' });
    assert.deepEqual(await sender.deadLetters(publisher), []);

    // A gap or consumer failure must not acknowledge or retain an inbox receipt.
    const message = delivery(observed[0]);
    await assert.rejects(inbox(notifyA).consume(consumer, message, async () => 'GAP'), { code: 'SEQUENCE_GAP' });
    await assert.rejects(inbox(notifyA).consume(consumer, message, async (client, event) => {
      await notify(client, event);
      throw new Error('interrupted');
    }), /interrupted/);
    assert.deepEqual(await counts(), { received: 0, intents: 0, audits: 0 });
    const lostAck = async (event: Event): Promise<'ACK'> => {
      assert.deepEqual(event, observed[0]);
      const applied = await Promise.all([inbox(notifyA).consume(consumer, delivery(event), notify),
        inbox(notifyB).consume(consumer, delivery(event), notify)]);
      assert.deepEqual(applied.sort(), ['APPLIED','DUPLICATE']);
      throw new Error('ack lost after durable consumer commit');
    };
    assert.equal(await sender.publishNext(publisher, lostAck), 'RETRY');
    await delay(5);
    const resend = async (event: Event): Promise<'ACK'> => {
      assert.equal(await inbox(notifyB).consume(consumer, delivery(event), notify), 'DUPLICATE');
      assert.deepEqual(event, observed[0]);
      return 'ACK';
    };
    const sends = await Promise.all([sender.publishNext(publisher, resend), publish(workerB).publishNext(publisher, resend)]);
    assert.deepEqual(sends.sort(), ['IDLE','PUBLISHED']);
    await assert.rejects(inbox(notifyA).consume(consumer, { ...message, event: {
      ...observed[0], data: { ...observed[0].data, obligationId: 'changed' },
    } }, notify), { code: 'EVENT_CONFLICT' });
    await assert.rejects(inbox(notifyA).consume({ ...consumer, grantId: 'other' }, message, notify),
      { code: 'INBOX_RECONCILIATION' });
    assert.deepEqual(await counts(), { received: 1, intents: 1, audits: 1 });
    assert.equal(await sender.publishNext(publisher, fail), 'IDLE');
    assert.deepEqual(await totals(), { state: 'CONFIRMED', commands: 1, audits: 1, events: 1 });
    console.log('PASS W-05: two private PG16 databases, six nonowner connections, one booking, one receipt, one event, one notification intent. Rollback, replay, ACK loss, concurrent delivery and dead-letter recovery verified.');
  } finally {
    await Promise.all(pools.map(db => db.end()));
  }
}

assert.match(pg('postgres', '--version'), /PostgreSQL\) 16\./);
const dir = mkdtempDisposableSync('/tmp/rmz-events-');
const data = join(dir.path, 'data');
try {
  pg('initdb', '-D', data, '-U', 'scratch', '-A', 'trust', '--locale=C', '-E', 'UTF8');
  pg('pg_ctl', '-D', data, '-w', '-l', join(dir.path, 'log'), '-o',
    "-c listen_addresses='' -p 5432 -k " + dir.path, 'start');
  try {
    await exercise(dir.path);
  } finally {
    pg('pg_ctl', '-D', data, '-w', '-m', 'fast', 'stop');
  }
} finally {
  dir.remove();
}
