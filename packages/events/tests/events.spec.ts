import { describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { UnknownCommitError } from '@rmz/db-core';
import { createEventStore, createPublisher, parseEvent, type Delivery, type Event } from '../src/index.ts';
import { prepare, payloadDigest } from '../src/contracts.ts';
import { commit, consumer, digestKey, employee, publisher, request, verify } from './fixtures.ts';

// Scripted driver for failure injection. The socket-only integration test checks PostgreSQL semantics.
type Result = { rowCount: number; rows: unknown[] };
function driver(respond: (sql: string, params: unknown[]) => Result | undefined = () => undefined) {
  let state = 'I';
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql === 'BEGIN') state = 'T';
    if (sql === 'COMMIT' || sql === 'ROLLBACK') state = 'I';
    return { command: sql, ...(respond(sql, params) ?? { rowCount: 1, rows: [] }) };
  });
  const release = vi.fn();
  const client = { query, release, getTransactionStatus: () => state } as unknown as PoolClient;
  const connect = vi.fn(async () => client);
  const pool = { connect } as unknown as Pool;
  const bookings = { service: 'bookings' as const, pool, digestKey, verify };
  const notifications = { ...bookings, service: 'notifications' as const, consumerRole: consumer.role };
  return { pool, client, query, release, connect, bookings, notifications };
}
const empty = { rowCount: 0, rows: [] };
const code = (value: string) => expect.objectContaining({ code: value });
function sample() {
  return prepare('bookings', employee, commit.events[0], request.correlationId, request.operationId);
}
function message(event: Event): Delivery {
  return { producer: 'bookings', resource: employee.resource, event };
}
function claim(event: Event, attempts = 1) {
  return { rowCount: 1, rows: [{ event_id: event.id, version: '2', attempts, envelope: event }] };
}

describe('typed receipts, commands and envelope validation', () => {
  it('uses the same scoped client and stores only a digest, session binding and minimal receipt', async () => {
    const db = driver();
    const store = createEventStore(db.bookings);
    const result = await store.execute(employee, request, async (client, input) => {
      expect(client).toBe(db.client);
      expect(input).toEqual(request.input);
      await client.query('domain effect');
      return { ...commit, receipt: { ...commit.receipt, raw: 'private-value' } };
    });
    expect(result).toEqual({ replayed: false, receipt: commit.receipt });
    const calls = db.query.mock.calls;
    expect(calls.map(([sql]) => sql.trim().split(/\s+/)[0])).toEqual([
      'BEGIN','SELECT','SELECT','SELECT','domain','INSERT','INSERT','INSERT','COMMIT',
    ]);
    const params = calls[5][1] ?? [];
    expect(params[2]).toMatch(/^[a-f0-9]{64}$/);
    expect(params[3]).toEqual({ session: expect.stringMatching(/^[a-f0-9]{64}$/), receipt: commit.receipt });
    expect(JSON.stringify(params)).not.toContain(employee.sessionId);
    expect(JSON.stringify(params)).not.toContain(request.input.obligationId);
    expect(calls[6][1]?.[1]).toMatchObject({ source: '/services/bookings', type: 'booking.confirmed',
      causationid: request.operationId, data: commit.events[0].data });
  });

  it('checks fresh authority and command digest on readback, including after a new instance starts', async () => {
    let stored: unknown;
    const db = driver((sql, params) => {
      if (sql.includes('INSERT INTO idempotency')) stored = { request_digest: params[2], outcome: params[3] };
      if (sql.includes('FROM idempotency')) return stored ? { rowCount: 1, rows: [stored] } : empty;
    });
    const store = createEventStore(db.bookings);
    const effect = vi.fn(async () => commit);
    expect(await store.lookup(employee, request)).toBeUndefined();
    await store.execute(employee, request, effect);
    const fresh = createEventStore(db.bookings);
    const { operationId, operation, correlationId } = request;
    expect(await fresh.lookup(employee, { operationId, operation, correlationId })).toMatchObject({ replayed: true });
    expect(await fresh.execute(employee, { ...request, correlationId: 'new-trace' }, effect)).toMatchObject({ replayed: true });
    expect(effect).toHaveBeenCalledOnce();
    await expect(fresh.execute(employee, { ...request, input: { ...request.input, expectedVersion: 99 } }, effect))
      .rejects.toEqual(code('IDEMPOTENCY_CONFLICT'));
    await expect(fresh.lookup({ ...employee, sessionId: 'changed' }, request)).rejects.toEqual(code('FORBIDDEN'));
    await expect(createEventStore({ ...db.bookings, verify: async () => false }).lookup(employee, request))
      .rejects.toEqual(code('FORBIDDEN'));
  });

  it('rolls back on revoked authority after the mutation, conflicts and unexpected payloads', async () => {
    let checks = 0;
    const db = driver();
    const store = createEventStore({ ...db.bookings, verify: async () => ++checks < 3 });
    await expect(store.execute(employee, request, async () => commit)).rejects.toEqual(code('FORBIDDEN'));
    expect(db.query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
    const conflict = driver(sql => sql.includes('INSERT INTO outbox_events') ? empty : undefined);
    await expect(createEventStore(conflict.bookings).execute(employee, request, async () => commit))
      .rejects.toEqual(code('EVENT_CONFLICT'));
    await expect(createEventStore(db.bookings).execute(employee, request, async () => ({
      ...commit, receipt: { ...commit.receipt, state: 'contains private data' },
    }))).rejects.toEqual(code('INVALID_INPUT'));
    const changed = driver(sql => sql.includes('INSERT INTO idempotency') ? empty : undefined);
    await expect(createEventStore(changed.bookings).execute(employee, request, async () => commit))
      .rejects.toEqual(code('FORBIDDEN'));
  });

  it('preserves an unknown commit as a status lookup requirement', async () => {
    const db = driver(sql => { if (sql === 'COMMIT') throw new Error('connection lost'); });
    const effect = vi.fn(async () => commit);
    await expect(createEventStore(db.bookings).execute(employee, request, effect)).rejects.toBeInstanceOf(UnknownCommitError);
    expect(effect).toHaveBeenCalledOnce();
    expect(db.release).toHaveBeenCalledWith(true);
  });

  it('rejects unrelated operations, malformed input, wrong permissions and weak keys before checkout', async () => {
    const db = driver();
    expect(() => createEventStore({ ...db.bookings, digestKey: new Uint8Array(8) })).toThrow();
    expect(() => createEventStore({ ...db.bookings, consumerRole: 'employee' })).toThrow();
    await expect(createEventStore(db.notifications).lookup(employee, request)).rejects.toEqual(code('INVALID_INPUT'));
    const store = createEventStore(db.bookings);
    await expect(store.lookup({ ...employee, permissions: [] }, request)).rejects.toEqual(code('FORBIDDEN'));
    await expect(store.lookup(employee, { ...request, operationId: 'bad' })).rejects.toEqual(code('INVALID_INPUT'));
    await expect(store.execute(employee, { ...request, input: Object.assign({ price: 0 }, request.input) },
      async () => commit)).rejects.toEqual(code('INVALID_INPUT'));
    expect(db.connect).not.toHaveBeenCalled();
  });

  it('enforces registered producer, payload, scope and schema version', () => {
    const event = sample();
    expect(parseEvent('bookings', employee, event)).toEqual(event);
    expect(() => parseEvent('events', employee, event)).toThrow('FORBIDDEN');
    for (const patch of [{ source: 'bookings' }, { tenantid: 'foreign' }, { campusid: 'foreign' },
      { type: 'funding.confirmed' }, { schemaversion: '2.0.0' }, { data: { ...event.data, phone: 'x' } }]) {
      expect(() => parseEvent('bookings', employee, { ...event, ...patch })).toThrow();
    }
    expect(payloadDigest(event)).toEqual(payloadDigest({ ...event, data: {
      obligationId: request.input.obligationId, bookingId: request.input.bookingId,
    }, type: 'booking.confirmed' }));
  });
});

describe('inbox receipts and worker publication', () => {
  it('commits a verified receipt and effect together, rolling back on a sequence gap', async () => {
    const db = driver();
    const inbox = createEventStore(db.notifications);
    const delivery = message(sample());
    await expect(inbox.consume(consumer, delivery, async () => 'GAP')).rejects.toEqual(code('SEQUENCE_GAP'));
    expect(db.query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
    expect(await inbox.consume(consumer, delivery, async (client, event) => {
      expect(client).toBe(db.client);
      expect(event).toEqual(delivery.event);
      return 'APPLIED';
    })).toBe('APPLIED');
    expect(db.query.mock.calls.at(-1)?.[0]).toBe('COMMIT');
    await expect(inbox.consume(consumer, { ...delivery, resource: 'other' }, async () => 'APPLIED'))
      .rejects.toEqual(code('FORBIDDEN'));
    await expect(createEventStore({ ...db.bookings, consumerRole: consumer.role })
      .consume(consumer, delivery, async () => 'APPLIED')).rejects.toEqual(code('FORBIDDEN'));
  });

  it('distinguishes authenticated duplicates from conflicts or invisible receipts after handover', async () => {
    const event = sample();
    let existing = { rowCount: 1, rows: [{ payload_digest: payloadDigest(event) }] };
    const db = driver(sql => {
      if (sql.includes('INSERT INTO processed_events')) return empty;
      if (sql.includes('FROM processed_events')) return existing;
    });
    const inbox = createEventStore(db.notifications);
    const effect = vi.fn(async () => 'APPLIED' as const);
    expect(await inbox.consume(consumer, message(event), effect)).toBe('DUPLICATE');
    await expect(inbox.consume(consumer, message({ ...event, entityversion: 3 }), effect)).rejects.toEqual(code('EVENT_CONFLICT'));
    existing = empty;
    await expect(inbox.consume(consumer, message(event), effect)).rejects.toEqual(code('INBOX_RECONCILIATION'));
    expect(effect).not.toHaveBeenCalled();
  });

  it('publishes after claim commit, requires ACK and fences a late worker', async () => {
    const event = sample();
    let expired = false;
    const db = driver(sql => {
      if (sql.includes('WITH due')) return claim(event);
      if (expired && sql.includes('published_at=CASE')) return empty;
    });
    const worker = createPublisher(db.bookings);
    expect(await worker.publishNext(publisher, async (value, resource) => {
      expect(db.release).toHaveBeenCalledOnce();
      expect(value).toEqual(event);
      expect(resource).toBe(publisher.resource);
      return 'ACK';
    })).toBe('PUBLISHED');
    expect(await worker.publishNext(publisher, async () => { throw new Error('timeout'); })).toBe('RETRY');
    expired = true;
    await expect(worker.publishNext(publisher, async () => 'ACK')).rejects.toEqual(code('STALE_LEASE'));
  });

  it('bounds failed attempts and requires scoped replay authority and version', async () => {
    const event = sample();
    let stale = false;
    const db = driver(sql => {
      if (sql.includes('WITH due') || sql.includes('SELECT event_id, attempts')) return claim(event, 2);
      if (stale && sql.includes('attempts=0')) return empty;
    });
    const worker = createPublisher(db.bookings, { maxAttempts: 2 });
    expect(await worker.publishNext(publisher, async () => { throw new Error('timeout'); })).toBe('DEAD_LETTER');
    expect(await worker.deadLetters(publisher)).toEqual([{ eventId: event.id, version: 2, attempts: 2 }]);
    const replay = { eventId: event.id, caseId: 'review-1', expectedVersion: 2 };
    await expect(worker.replay({ ...publisher, role: 'employee' }, replay)).rejects.toEqual(code('FORBIDDEN'));
    await expect(worker.replay({ ...publisher, permissions: ['events.publish'] }, replay)).rejects.toEqual(code('FORBIDDEN'));
    await worker.replay(publisher, replay);
    expect(db.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO audit'))).toBe(true);
    stale = true;
    await expect(worker.replay(publisher, replay)).rejects.toEqual(code('VERSION_CONFLICT'));
    expect(await createPublisher(driver().bookings).publishNext(publisher, async () => 'ACK')).toBe('IDLE');
  });
});
