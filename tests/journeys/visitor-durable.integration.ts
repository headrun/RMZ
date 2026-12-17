// W-13 • node_modules/.bin/tsx tests/journeys/visitor-durable.integration.ts
// A real SDK request runs through Fastify, Access, two reception connections and two private PG16 databases.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempDisposableSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Pool } from 'pg';
import { operations, type Authority, type Input } from '@rmz/contracts';
import { domain as accessDomain } from '@rmz/contracts/access-and-safety';
import { domain as visitorDomain } from '@rmz/contracts/visitors-and-parcels';
import { commonMigrationUrl, recordsMigrationUrl, withScope } from '../../packages/db-core/src/index.ts';
import { createPublisher, type Delivery, type Event } from '../../packages/events/src/index.ts';
import { createService as createAccess, type Entitlement } from '../../services/access-and-safety/src/index.ts';
import { buildGateway } from '../../services/api-edge-bff/src/index.ts';
import { createPostgresArrivalConsumer } from '../../services/notifications/src/postgres.ts';
import { createPostgresReception } from '../../services/visitors-and-parcels/src/postgres.ts';
import { second, seedReception } from '../../services/visitors-and-parcels/tests/postgres-fixture.ts';
import { localClient } from './local-sdk.ts';
import { visitorAuthority } from './visitor-authority.ts';

async function exercise(socket: string) {
  const pools: Pool[] = [];
  const connect = (database: string) => (user: string) => {
    const pool = new Pool({
      database, user, host: socket, port: 5432, password: 'unused-local', ssl: false, max: 1,
      connectionTimeoutMillis: 5000, options: '-c statement_timeout=5000', application_name: 'rmz-w13',
    });
    pools.push(pool);
    return pool;
  };
  try {
    const owner = connect('postgres')('scratch');
    assert.equal((await owner.query('SHOW listen_addresses')).rows[0].listen_addresses, '');
    await owner.query('CREATE DATABASE visitors');
    await owner.query('CREATE DATABASE notifications');
    await owner.query(`REVOKE ALL ON DATABASE visitors, notifications FROM PUBLIC;
      CREATE ROLE visitor_publisher LOGIN NOSUPERUSER NOBYPASSRLS;
      CREATE ROLE notification_migrator LOGIN NOSUPERUSER NOBYPASSRLS;
      CREATE ROLE notification_app LOGIN NOSUPERUSER NOBYPASSRLS;
      GRANT CONNECT ON DATABASE visitors TO visitor_publisher;
      GRANT CONNECT, TEMP ON DATABASE notifications TO notification_migrator;
      GRANT CONNECT ON DATABASE notifications TO notification_app`);
    const outbound = connect('visitors');
    const inbound = connect('notifications');
    const { options, visitWorker, receptionist } = await seedReception(outbound('scratch'), outbound);
    await outbound('visitor_migrator').query(`GRANT SELECT, UPDATE (published_at, version, attempts, next_attempt_at)
      ON outbox_events TO visitor_publisher`);
    await inbound('scratch').query('GRANT CREATE ON SCHEMA public TO notification_migrator');
    const migration = inbound('notification_migrator');
    await migration.query(readFileSync(commonMigrationUrl, 'utf8'));
    await migration.query(readFileSync('specs/services/notifications/001.sql', 'utf8'));
    await migration.query(readFileSync(recordsMigrationUrl, 'utf8'));
    await migration.query(`INSERT INTO rmz_repository_roles(role_name, service_id) VALUES ('notification_app', 'notifications');
      GRANT SELECT ON rmz_repository_roles TO notification_app;
      GRANT SELECT, INSERT, UPDATE, DELETE ON rmz_records TO notification_app;
      GRANT SELECT, INSERT ON processed_events, notification_messages, audit TO notification_app;
      GRANT SELECT ON notification_attempts TO notification_app`);

    // Access takes its synthetic reader fixture from the real seeded member. S05 checks it again under lock.
    const { tenant, campus, resource } = visitWorker;
    const member = await withScope(options.pool, visitWorker, async client => {
      const result = await client.query<{ id: string; guest_id: string; entitlement_id: string; version: number; visit_id: string }>(
        "SELECT id, guest_id, entitlement_id, version::int, visit_id FROM visit_members WHERE id='member-a' AND state='EXPECTED'");
      assert.equal(result.rowCount, 1);
      return result.rows[0];
    });
    const { active, authorizer, deadline, issue, register, verify } = visitorAuthority();
    const guest: Authority = {
      tenant, campus, resource: member.id, principal: member.guest_id, role: 'visitor',
      grantId: randomUUID(), grantVersion: 1, sessionId: randomUUID(), permissions: [operations.issueCampusCredential.permission],
    };
    const host: Authority = {
      tenant, campus, resource, principal: 'host-a', role: 'employee', grantId: 'host-grant',
      grantVersion: 3, sessionId: randomUUID(), permissions: [operations.createVisit.permission],
    };
    register(host);
    const desks = [receptionist, second].map(actor => ({
      ...actor, permissions: [...actor.permissions, operations.validateCampusPass.permission],
    }));
    const publisher: Authority = {
      ...visitWorker, principal: 'sender', sessionId: randomUUID(), grantId: randomUUID(),
      role: 'outbox-publisher', permissions: ['events.publish'],
    };
    const subscriber: Authority = {
      ...visitWorker, principal: 'notifier', sessionId: randomUUID(), grantId: randomUUID(), role: 'notification-worker',
    };
    for (const worker of [publisher, subscriber, visitWorker]) register(worker);
    const guestGrant = register(guest);
    const grants = desks.map(register);
    const entitlement: Entitlement = {
      tenant, campus, memberId: member.id, holder: member.guest_id, entitlementId: member.entitlement_id,
      kind: 'VISITOR', version: member.version, expiresAt: deadline,
    };
    const observations = new Map<string, { session: string; scan: Input<'validateCampusPass'> }>();
    const access = createAccess({
      active, sites: [{
        tenant, campus, teamId: 'security', rounds: [], duties: [], escalationMs: 30_000, locationMaxAgeMs: 60_000,
        readers: [{ readerId: resource, principal: 'reader-a', status: 'LIVE', purpose: 'RECEPTION' }],
      }],
      entitlement: actor => active(actor) && actor.sessionId === guest.sessionId ? entitlement : undefined,
      eligible: subject => active(guest) && isDeepStrictEqual(subject, entitlement),
      provision: () => ({ credentialId: randomUUID(), presentationRef: randomUUID(), expiresAt: deadline }),
      verifyScan: (actor, scan) => {
        const observed = observations.get(scan.scanId);
        return observed?.session === actor.sessionId && isDeepStrictEqual(observed.scan, scan);
      },
    });
    // Replace the seed's synthetic scan resolver with the real signed operator's Access decision.
    const reception = (pool: Pool) => createPostgresReception({
      ...options, pool, verify, resolveVisitorValidation: request => access.resolveVisitorValidation(request),
      resolveHostGrantVersion: async request => active(host)
        && await options.resolveHostGrantVersion(request) === host.grantVersion ? host.grantVersion : undefined,
    });
    const left = reception(options.pool);
    const right = reception(outbound('visitor_app'));
    const lookup = reception(outbound('visitor_app'));
    const gateway = buildGateway({
      domains: [accessDomain, visitorDomain], verify: authorizer,
      authorizeResource: async ({ authority, operation, input }) => {
        if (!active(authority)) return false;
        if (operation === 'issueCampusCredential') return authority.sessionId === guest.sessionId;
        if (authority.role !== 'reception' || authority.resource !== resource) return false;
        if (operation === 'validateCampusPass') return input.readerId === resource;
        if (operation === 'checkInVisitor') return input.id === member.visit_id && input.memberId === member.id;
        return operation === 'getVisitorOperationStatus';
      },
      dispatch: {
        [accessDomain.name]: access.dispatch,
        [visitorDomain.name]: call => {
          if (call.operation === 'getVisitorOperationStatus') return lookup.dispatch(call);
          return (call.authority?.sessionId === desks[0].sessionId ? left : right).dispatch(call);
        },
      },
    });
    const visitor = localClient(gateway, guest, issue(guestGrant));
    const clients = grants.map(grant => localClient(gateway, grant.authority, issue(grant)));
    try {
      const requests = await Promise.all(clients.map(async (client, i) => {
        const issued = await visitor.call('issueCampusCredential', {
          issuanceId: randomUUID(), medium: 'ROTATING_QR',
        }, { idempotencyKey: randomUUID() });
        const scan = { scanId: randomUUID(), readerId: resource, presentationRef: issued.presentationRef };
        observations.set(scan.scanId, { session: desks[i].sessionId, scan });
        const validation = await client.call('validateCampusPass', scan, { idempotencyKey: randomUUID() });
        assert.equal(validation.purpose, 'RECEPTION');
        return {
          input: { id: member.visit_id, memberId: member.id, validationId: validation.validationId, expectedVersion: member.version },
          key: { idempotencyKey: randomUUID() },
        };
      }));
      const checkIn = (i: number) => clients[i].call('checkInVisitor', requests[i].input, requests[i].key);
      // The other receptionist's valid reader result is still bound to its own operator.
      await assert.rejects(clients[0].call('checkInVisitor', requests[1].input, { idempotencyKey: randomUUID() }),
        { code: 'FORBIDDEN' });
      const [a, b] = await Promise.all([checkIn(0), checkIn(1)]);
      assert.deepEqual(a, b);
      assert.equal(a.state, 'ARRIVED');
      assert.equal(a.version, member.version + 1);
      assert.deepEqual(await checkIn(0), a);
      const status = { id: requests[0].key.idempotencyKey };
      const fresh = localClient(gateway, desks[0], issue(grants[0]));
      try {
        const prior = await fresh.call('getVisitorOperationStatus', status);
        assert.deepEqual(prior.outcome, { state: 'COMMITTED', resultId: a.arrivalId, version: a.version });
        grants[0].grantActive = false;
        await assert.rejects(fresh.call('getVisitorOperationStatus', status, { previous: prior }), { code: 'FORBIDDEN' });
        await assert.rejects(checkIn(0), { code: 'FORBIDDEN' });
      } finally { fresh.close(); }
      const senderPool = outbound('visitor_publisher');
      const receiverPool = inbound('notification_app');
      const sender = createPublisher({ service: visitorDomain.name, pool: senderPool, verify });
      const receiver = createPostgresArrivalConsumer({
        pool: receiverPool, digestKey: randomBytes(32), verify,
        confirmArrival: event => lookup.confirmArrival(event, visitWorker),
        eligibleUntil: async proof => active(host) && proof.tenant === tenant && proof.campus === campus
          && proof.resource === resource && proof.hostId === host.principal && proof.grantId === host.grantId
          && proof.grantVersion === host.grantVersion ? deadline : null,
      });
      const receipts = await withScope(options.pool, visitWorker, async db =>
        (await db.query('SELECT id, member_id FROM visit_arrivals')).rows);
      assert.deepEqual(receipts, [{ id: a.arrivalId, member_id: member.id }]);
      type OutboxRow = { event_id: string; envelope: Event; published: boolean };
      const outbox = () => withScope(senderPool, publisher, async db =>
        (await db.query<OutboxRow>('SELECT event_id, envelope, published_at IS NOT NULL AS published FROM outbox_events')).rows);
      const pending = await outbox();
      assert.equal(pending.length, 1);
      assert.equal(pending[0].published, false);
      assert.equal(pending[0].envelope.type, 'visitor.arrival-confirmed');
      assert.deepEqual(pending[0].envelope.data, {
        arrivalId: a.arrivalId, memberId: member.id, visitId: member.visit_id, hostId: host.principal,
      });
      const item: Delivery = { producer: visitorDomain.name, resource, event: pending[0].envelope };
      assert.equal(await receiver.lookup(subscriber, item), undefined);
      let deliveryFailure: unknown;
      const published = await sender.publishNext(publisher, async (event, target) => {
        try {
          assert.equal(event.id, pending[0].event_id);
          assert.equal(await receiver.consume(subscriber, { producer: visitorDomain.name, resource: target, event }), 'APPLIED');
          return 'ACK';
        } catch (error) { deliveryFailure = error; throw error; }
      });
      if (deliveryFailure) throw deliveryFailure;
      assert.equal(published, 'PUBLISHED');
      assert.deepEqual(await outbox(), [{ ...pending[0], published: true }]);
      assert.equal(await receiver.consume(subscriber, item), 'DUPLICATE');
      const notice = await receiver.lookup(subscriber, item);
      assert.equal(notice?.id, a.arrivalId);
      assert.equal(notice?.state, 'QUEUED');
      const counts = await withScope(receiverPool, subscriber, async db => (await db.query(`SELECT
        (SELECT count(*)::int FROM processed_events) AS received,
        (SELECT count(*)::int FROM notification_messages) AS notices,
        (SELECT count(*)::int FROM notification_attempts) AS attempts`)).rows[0]);
      assert.deepEqual(counts, { received: 1, notices: 1, attempts: 0 });
      console.log('PASS W-13 SDK → Fastify → Access → PG16 Visitors → publisher → PG16 Notifications. Two receptionists, one arrival, fresh lookup, revoked replay denied, one published event, one queued host alert, zero attempts.');
    } finally {
      visitor.close();
      clients.forEach(client => client.close());
      await gateway.close();
    }
  } finally {
    await Promise.all(pools.map(pool => pool.end()));
  }
}

async function main() {
  const bin = process.env.PG16_BIN ?? (process.platform === 'darwin'
    ? '/opt/homebrew/opt/postgresql@16/bin' : '/usr/lib/postgresql/16/bin');
  const pg = (tool: string, ...args: string[]) => execFileSync(join(bin, tool), args, {
    encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' },
  });
  assert.match(pg('postgres', '--version'), /PostgreSQL\) 16\./);
  const scratch = mkdtempDisposableSync('/tmp/rmz-w13-');
  const data = join(scratch.path, 'data');
  try {
    pg('initdb', '-D', data, '-U', 'scratch', '--auth-local=trust', '--auth-host=reject', '--locale=C', '-E', 'UTF8');
    pg('pg_ctl', '-D', data, '-w', '-l', join(scratch.path, 'log'), '-o',
      "-c listen_addresses='' -p 5432 -k " + scratch.path, 'start');
    try { await exercise(scratch.path); }
    finally { pg('pg_ctl', '-D', data, '-w', '-m', 'fast', 'stop'); }
  } finally { scratch.remove(); }
}

void main();
