import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Authority } from '@rmz/contracts';
import type { Delivery, Event } from '@rmz/event-store';
import type { Pool, PoolClient } from 'pg';
import { createPostgresArrivalConsumer, type PostgresArrivalOptions, type ReceptionProof } from '../src/postgres.ts';
import { createPostgresService } from '../src/index.ts';

const location = { tenant: 'tenant-a', campus: 'east', resource: 'tower-1' };
const worker: Authority = {
  ...location, principal: 'notification-1', role: 'notification-worker', sessionId: 'session-1',
  grantId: 'worker-grant', grantVersion: 2, permissions: ['events.consume'],
};
const event = {
  specversion: '1.0', type: 'visitor.arrival-confirmed', id: 'event-a', source: '/services/visitors-and-parcels',
  tenantid: location.tenant, campusid: location.campus, entityversion: 2, datacontenttype: 'application/json',
  time: '2026-12-16T08:00:00Z', subject: 'member-1', correlationid: 'trace', causationid: 'scan',
  schemaversion: '1.0.0', data: { visitId: 'visit-a', memberId: 'member-1', hostId: 'host-a', arrivalId: 'arrival-a' },
} satisfies Event;
const delivery: Delivery = { producer: 'visitors-and-parcels', resource: location.resource, event };
const proof: ReceptionProof = {
  ...location, ...event.data, version: event.entityversion, checkpoint: 'RECEPTION', grantId: 'host-grant', grantVersion: 7,
};
const expiry = '2099-12-16T08:00:00Z';
const stored = { id: proof.arrivalId, state: 'QUEUED', recorded_at: new Date(event.time), version: '1',
  origin_grant_id: proof.grantId, origin_grant_version: String(proof.grantVersion) };

// Exercise real event-store transaction control. The separate integration script uses actual PG16 sockets.
function database(options: Partial<PostgresArrivalOptions> = {}, prior?: typeof stored | null) {
  let state = 'I';
  const encrypted = new Map<unknown, { collection: unknown; key_hash: unknown; position: unknown }>();
  const journal = new Map<unknown, unknown>();
  const digestKey = randomBytes(32);
  let provider: unknown;
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    if (sql === 'BEGIN') state = 'T';
    if (sql === 'COMMIT' || sql === 'ROLLBACK') state = 'I';
    if (sql.includes('INSERT INTO notification_messages')) {
      expect(values.slice(0, 6)).toEqual(['tenant-a', 'east', 'tower-1', 'visit-a', 'member-1', 'host-a']);
      expect(values.slice(9)).toEqual(['host-grant', 7, expiry]);
      if (prior === undefined) {
        prior = stored;
        provider = values[8];
        return { rowCount: 1, rows: [stored] };
      }
      return { rowCount: 0, rows: [] };
    }
    if (sql.includes('FROM notification_messages')) {
      return { rowCount: prior ? 1 : 0, rows: prior ? [{ ...prior, provider_key: provider }] : [] };
    }
    if (sql.includes('FROM rmz_records')) {
      const rows = [...encrypted.values()].filter(row =>
        (values[3] ? row.collection === values[3] : row.collection !== 'rmzRuntimeReceiptBindings') &&
        (values[4] === undefined || row.key_hash === values[4]));
      if (sql.includes('ORDER BY position DESC')) rows.sort((a, b) => Number(b.position) - Number(a.position));
      if (sql.includes('LIMIT 1')) rows.splice(1);
      return { rowCount: rows.length, rows };
    }
    if (sql.includes('INSERT INTO rmz_records') || sql.includes('UPDATE rmz_records')) {
      const [collection, kind, key_hash, position, version, ciphertext] = values.slice(3);
      const row = { collection, kind, key_hash, position, version, ciphertext };
      encrypted.set(key_hash, row);
    }
    if (sql.includes('FROM idempotency')) {
      const saved = journal.get(values[7]);
      return { rowCount: saved ? 1 : 0, rows: saved ? [saved] : [] };
    }
    if (sql.includes('INSERT INTO idempotency')) {
      journal.set(values[1], { request_digest: values[2], outcome: JSON.parse(String(values[3])) });
    }
    return { command: sql, rowCount: 1, rows: [] };
  });
  const release = vi.fn();
  const client = { query, release, getTransactionStatus: () => state } as unknown as PoolClient;
  const connect = vi.fn(async () => client);
  const pool = { connect } as unknown as Pool;
  const confirmArrival = vi.fn(async () => proof);
  const service = createPostgresArrivalConsumer({
    pool, digestKey, verify: async () => true, confirmArrival, eligibleUntil: async () => expiry,
    ...options,
  });
  return { ...service, connect, query, release, confirmArrival, pool, digestKey };
}

describe('PRD-10, PRD-37 durable host notification', () => {
  it('binds grant attribution and a separate opaque provider key to one inbox transaction', async () => {
    const db = database();
    expect(await db.consume(worker, delivery)).toBe('APPLIED');
    const calls = db.query.mock.calls;
    expect(calls[0][0]).toBe('BEGIN');
    const writes = calls.filter(([sql]) => sql.includes('INSERT INTO'));
    expect(writes.map(([sql]) => sql.trim().split(/\s+/)[2].split('(')[0]))
      .toEqual(['processed_events', 'notification_messages', 'rmz_records', 'audit']);
    expect(writes[1][1]?.[6]).toMatch(/^[a-f0-9]{64}$/);
    expect(writes[1][1]?.[8]).toMatch(/^[a-f0-9-]{36}$/);
    expect(calls.at(-1)?.[0]).toBe('COMMIT');
    expect(db.release).toHaveBeenCalledWith(false);
  });

  it('checks producer, worker, resource, payload and subject before any source or SQL lookup', async () => {
    const db = database();
    for (const delta of [{ producer: 'bookings' as const }, { resource: 'other' },
      { event: { ...event, campusid: 'west' } }, { event: { ...event, tenantid: 'other' } },
      { event: { ...event, subject: 'another' } }, { event: { ...event, data: { ...event.data, contact: 'extra' } } },
    ]) await expect(db.consume(worker, { ...delivery, ...delta })).rejects.toThrow();
    for (const delta of [{ role: 'reception' }, { permissions: [] }]) {
      await expect(db.consume({ ...worker, ...delta }, delivery)).rejects.toThrow('FORBIDDEN');
    }
    expect(db.confirmArrival).not.toHaveBeenCalled();
    expect(db.connect).not.toHaveBeenCalled();
  });

  it('denies stale, mismatched or non-reception proof and expired or withdrawn eligibility', async () => {
    for (const changed of [null, ...[
      { hostId: 'other' }, { resource: 'other' }, { version: 1 }, { campus: 'other' },
      { grantVersion: -1 }, { grantId: '' }, { checkpoint: 'GATE' },
    ].map(delta => ({ ...proof, ...delta }) as ReceptionProof)]) {
      const db = database({ confirmArrival: async () => changed });
      await expect(db.consume(worker, delivery)).rejects.toThrow('FORBIDDEN');
      expect(db.connect).not.toHaveBeenCalled();
    }
    for (const until of [null, 'invalid', '2000-01-01T00:00:00Z']) {
      const db = database({ eligibleUntil: async () => until });
      await expect(db.consume(worker, delivery)).rejects.toThrow('FORBIDDEN');
      expect(db.connect).not.toHaveBeenCalled();
    }
  });

  it('rechecks eligibility after waiting and rolls back an in-flight withdrawal or worker revocation', async () => {
    let checks = 0;
    const db = database({ eligibleUntil: async () => ++checks < 3 ? expiry : null });
    await expect(db.consume(worker, delivery)).rejects.toThrow('FORBIDDEN');
    expect(db.query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
    let verified = 0;
    const revoked = database({ verify: async () => ++verified < 3 });
    await expect(revoked.consume(worker, delivery)).rejects.toThrow('FORBIDDEN');
    expect(revoked.query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
  });

  it('recognises an existing business record and rejects hidden or inconsistent key collisions', async () => {
    const db = database();
    expect(await db.consume(worker, delivery)).toBe('APPLIED');
    expect(await db.consume(worker, { ...delivery, event: { ...event, id: 'new-event' } })).toBe('STALE');
    expect(await db.lookup(worker, delivery)).toEqual({
      id: stored.id, version: 1, state: 'QUEUED', recordedAt: stored.recorded_at.toISOString(),
    });
    expect(await database().lookup(worker, delivery)).toBeUndefined();
    for (const item of [null, { ...stored, id: 'different-arrival' }]) {
      const conflict = database({}, item);
      await expect(conflict.consume(worker, delivery)).rejects.toThrow('EVENT_CONFLICT');
      expect(conflict.query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
    }
  });
});

describe('private worker and cold service entry points', () => {
  const apiWorker = {
    ...worker, permissions: [...worker.permissions, 'notifications.claimAttempt',
      'notifications.lookupAttempt', 'notifications.revokeBindings'],
  };
  const ref = { ...location, id: proof.arrivalId };
  const claim = 'notifications.claimAttempt';

  it('recovers the same attempt from the subscriber, source status and worker after reconnect', async () => {
    const db = database();
    const connect = () => createPostgresService({
      active: () => true,
      arrivals: { confirmArrival: db.confirmArrival, eligibleUntil: async () => expiry },
      resolveHostAlert: () => ({ channel: 'SMS', accountId: 'sms', expiresAt: expiry }),
      isEligible: intent => intent.arrival?.grantId === proof.grantId && intent.arrival.grantVersion === proof.grantVersion,
    }, { pool: db.pool, key: db.digestKey, verify: () => true });
    expect(await connect().consumeArrival(worker, delivery)).toBe('APPLIED');
    await expect(connect().run(apiWorker, claim, api => api.claimAttempt({ ...ref, resource: 'other' })))
      .rejects.toThrow('FORBIDDEN');
    await expect(connect().run({ ...apiWorker, role: 'employee' }, claim, api => api.claimAttempt(ref)))
      .rejects.toThrow('FORBIDDEN');
    const attempt = await connect().run(apiWorker, claim, api => api.claimAttempt(ref));
    expect(attempt?.recipientRef).toBe(proof.hostId);
    expect(await connect().run(apiWorker, 'notifications.lookupAttempt', api => api.lookupAttempt(ref)))
      .toMatchObject({ attemptId: attempt?.attemptId, providerKey: attempt?.providerKey });
    const current = await db.lookup(worker, delivery);
    expect(current).toMatchObject({ state: 'DISPATCHING', channel: 'SMS', version: 2 });
    expect(await connect().dispatch({
      domain: 'notifications', operation: 'getNotificationStatus', ...location, input: { id: ref.id },
      authority: { ...worker, role: 'notification-source', principal: delivery.producer,
        permissions: ['notifications.getNotificationStatus'] }, correlationId: 'read-status',
    })).toEqual(current);
    await expect(connect().run(apiWorker, claim, api => api.claimAttempt(ref))).rejects.toThrow('CONFLICT');
  });

  it('keeps a missing route retryable and commits an explicit denial as suppression', async () => {
    const db = database();
    await db.consume(worker, delivery);
    const persistence = { pool: db.pool, key: db.digestKey, verify: () => true };
    const unavailable = createPostgresService({}, persistence);
    await expect(unavailable.consumeArrival(worker, delivery)).rejects.toThrow('UNAVAILABLE');
    await expect(unavailable.run(apiWorker, claim, api => api.claimAttempt(ref))).rejects.toThrow('UNAVAILABLE');
    expect((await db.lookup(worker, delivery))?.state).toBe('QUEUED');
    const denied = createPostgresService({
      isEligible: () => false, resolveHostAlert: () => ({ channel: 'SMS', accountId: 'sms', expiresAt: expiry }),
    }, persistence);
    expect(await denied.run(apiWorker, claim, api => api.claimAttempt(ref))).toBeNull();
    expect((await db.lookup(worker, delivery))?.state).toBe('SUPPRESSED');
  });

  it('suppresses an expired arrival before resolving a route or exposing the host reference', async () => {
    const db = database();
    await db.consume(worker, delivery);
    const resolveHostAlert = vi.fn();
    const service = createPostgresService({ clock: () => Date.parse(expiry), resolveHostAlert },
      { pool: db.pool, key: db.digestKey, verify: () => true });
    expect(await service.run(apiWorker, claim, api => api.claimAttempt(ref))).toBeNull();
    expect(resolveHostAlert).not.toHaveBeenCalled();
    expect((await db.lookup(worker, delivery))?.state).toBe('SUPPRESSED');
  });

  it('rejects a host push to a new grant for the same employee and installation', async () => {
    const db = database();
    await db.consume(worker, delivery);
    const connect = () => createPostgresService({
      active: () => true, isEligible: () => true,
      verifyRegistration: () => ({ installationId: 'employee-phone', app: 'employee', platform: 'IOS', expiresAt: expiry }),
      resolveHostAlert: () => ({
        channel: 'PUSH', bindingId: 'host-device', accountId: 'push', target: 'VISIT', targetId: proof.visitId,
        expiresAt: expiry,
      }),
    }, { pool: db.pool, key: db.digestKey, verify: () => true });
    await connect().dispatch({
      ...location, domain: 'notifications', operation: 'bindNotificationDevice', correlationId: 'trace',
      operationId: 'bind-host-device-after-grant-change',
      authority: {
        ...location, role: 'employee', principal: proof.hostId, sessionId: 'host-session',
        grantId: proof.grantId, grantVersion: proof.grantVersion + 1, permissions: ['notifications.bindNotificationDevice'],
      },
      input: { bindingId: 'host-device', app: 'employee', platform: 'IOS', registrationRef: 'reg-1' },
    });
    expect(await connect().run(apiWorker, claim, api => api.claimAttempt(ref))).toBeNull();
    expect((await db.lookup(worker, delivery))?.state).toBe('SUPPRESSED');
  });

  it('denies a stale binding replay when a worker signs out the matching operator', async () => {
    const db = database();
    const account: Authority = {
      ...location, principal: 'desk', role: 'reception', shiftId: 'morning', sessionId: 's1',
      grantId: 'g1', grantVersion: 2, permissions: ['notifications.bindNotificationDevice'],
    };
    const connect = () => createPostgresService({
      active: () => true,
      verifyRegistration: () => ({ installationId: 'shared-tablet', app: 'front-office', platform: 'IOS', expiresAt: expiry }),
    }, { pool: db.pool, key: db.digestKey, verify: () => true });
    const bind = () => connect().dispatch({
      ...location, authority: account, correlationId: 'trace', operationId: 'notification-registration-1',
      domain: 'notifications', operation: 'bindNotificationDevice',
      input: { bindingId: 'b1', registrationRef: 'r1', platform: 'IOS', app: 'front-office' },
    });
    const initial = await bind();
    expect(await bind()).toEqual(initial);
    expect(await connect().run(apiWorker, 'notifications.revokeBindings', api => api.revokeBindings(account))).toBe(1);
    await expect(bind()).rejects.toThrow('EXPIRED');
  });
});
