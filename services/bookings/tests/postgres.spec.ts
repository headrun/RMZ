import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Pool } from '@rmz/db-core';
import type { Authority } from '@rmz/contracts';
import { domain } from '@rmz/contracts/bookings';
import { createPostgresService, type Allocation } from '../src/index.ts';

const scope = { tenant: 'tenant', campus: 'campus', resource: 'tower' };
const actor: Authority = {
  ...scope, role: 'employee', principal: 'member', grantId: 'grant', grantVersion: 1, sessionId: 'session',
  permissions: Object.values(domain.operations).map(op => op.permission),
};
const worker = (role: string, permission: string) => ({ ...actor, role, permissions: [permission] });
const recovery = worker('booking-recovery','bookings.recovery');
const inventory = worker('booking-inventory','bookings.inventory');
const legacy = worker('booking-legacy','bookings.legacy');
const base = Date.parse('2027-04-22T06:00:00Z');
const slot = {
  slot_id: 's', resource_id: 'court', label: 'Court', kind: 'COURT', allocation: 'DEDICATED',
  starts_at: new Date(base + 3600000), ends_at: new Date(base + 7200000), tenant_quota: 1,
  first_unit: 1, physical_capacity: 1, price_paise: '5000', evidence_id: 'e1',
  verified_until: new Date(base + 9000000), proof_valid: true, availability: 'PUBLISHED', version: '2',
};
const allocation: Allocation = {
  ...scope, allocation: 'DEDICATED', evidenceId: 'e1', verifiedUntil: slot.verified_until.toISOString(),
  capacity: 1, firstUnit: 1, quota: 1, blockedInLegacy: true,
  slot: { slotId: 's', resourceId: 'court', label: 'Court', kind: 'COURT', availability: 'PUBLISHED',
    pricePaise: 5000, version: 1, startsAt: slot.starts_at.toISOString(), endsAt: slot.ends_at.toISOString() },
};
const held = {
  slot_id: 's', booking_id: 'b', state: 'HELD', version: '1', owner: 'PLATFORM', member_id: 'member',
  employment_id: 'job', grant_id: 'grant', grant_version: '1', unit_ordinal: 1, expires_at: new Date(base + 60000),
  obligation_id: null, reason: null, recovery: 'NONE_DUE',
};
const claim = { slot_id: 's', unit_ordinal: 1 };
const hold = { bookingId: 'new', slotId: 's', expectedVersion: 2 };
const confirm = { bookingId: 'b', obligationId: 'p', expectedVersion: 1 };

// Exercise the real scope helper, runtime, wire contracts, encryption and projection hooks.
// The companion PG16 integration test exercises transaction isolation and constraints.
function driver(options: { reservations?: unknown[]; claims?: unknown[]; slots?: unknown[]; now?: number; error?: string } = {}) {
  let tx = 'I';
  let receipt: unknown;
  const output = (rows: unknown[]) => ({ rows, rowCount: rows.length });
  const query = vi.fn(async (statement: string, _values?: unknown[]) => {
    if (statement === 'BEGIN') tx = 'T';
    if (['ROLLBACK','COMMIT'].includes(statement)) tx = 'I';
    if (statement.includes('FROM rmz_records') || statement.includes('FROM idempotency')) return output([]);
    if (statement.includes('INSERT INTO processed_events')) {
      if (receipt) return output([]);
      receipt = _values?.[3];
      return { rowCount: 1, rows: [] };
    }
    if (statement.includes('FROM processed_events')) return output([{ payload_digest: receipt }]);
    if (statement.startsWith('SELECT * FROM booking_slots')) return output(options.slots ?? [slot]);
    if (statement.includes('FROM booking_occupied_units')) return output(options.claims ?? []);
    if (statement.startsWith('SELECT * FROM booking_reservations')) return output(options.reservations ?? []);
    if (statement.includes('SELECT clock_timestamp()')) return output([{ now: new Date(options.now ?? base) }]);
    if (statement.includes('INSERT INTO booking_reservations') && options.error) throw { code: options.error };
    return { command: statement, rowCount: 1, rows: [] };
  });
  const pool = { connect: async () => ({ query, release: vi.fn(), getTransactionStatus: () => tx }) } as unknown as Pool;
  const service = createPostgresService({
    allocations: [allocation], now: () => 0,
    checkGrant: () => ({ active: true, employmentId: 'job', mfa: true }),
    lookupFunding: ref => ({ sourceId: ref.sourceId, sourceType: 'BOOKING', obligationId: 'p', receiptId: 'receipt',
      status: 'CONFIRMED', version: 3, grossPaise: 5000, cashDuePaise: 5000, benefitPaise: 0, discountPaise: 0 }),
  }, { pool, key: randomBytes(32), verify: () => true });
  const call = (operation: string, input: Record<string, unknown>, authority = actor) => service.dispatch({
    domain: 'bookings', tenant: authority.tenant, campus: authority.campus, authority,
    operation, input, operationId: randomUUID(), correlationId: 'correlation',
  });
  const calls = (part: string) => query.mock.calls.filter(([sql]) => sql.includes(part));
  return { call, calls, query, service };
}

describe('S11 PostgreSQL projections', () => {
  it('selects an unoccupied ordinal under the current tower and derives the hold from the server clock', async () => {
    const db = driver({ slots: [{ ...slot, kind: 'CLASS', allocation: 'SYNCED', tenant_quota: 2, physical_capacity: 2 }],
      claims: [claim] });
    const value = await db.call('createBookingHold', hold);
    expect(value).toMatchObject({ state: 'HELD', version: 1, expiresAt: expect.stringMatching(/^2027-04-22T06:05:/) });
    const bind = db.calls('INSERT INTO booking_reservations')[0][1];
    expect(bind?.slice(0, 11)).toEqual(['tenant','campus','tower','new','member','job','grant',1,'s',2,2]);
    expect(db.calls('INSERT INTO idempotency')).toHaveLength(1);
    expect(db.calls('COMMIT')).toHaveLength(1);
  });

  it('maps a unique conflict to rollback and treats missing claim evidence as unavailable', async () => {
    const db = driver({ error: '23505' });
    await expect(db.call('createBookingHold', hold)).rejects.toThrow('CONFLICT');
    expect(db.calls('ROLLBACK')).toHaveLength(1);
    const corrupt = driver({ reservations: [held] });
    await expect(corrupt.call('getBooking', { id: 'b' })).rejects.toThrow('UNAVAILABLE');
    expect(corrupt.calls('ROLLBACK')).toHaveLength(1);
  });

  it('rehydrates a held reservation against the same allocation and writes one outbox row', async () => {
    const db = driver({ reservations: [held], claims: [claim] });
    expect(await db.call('confirmBooking', confirm)).toMatchObject({ state: 'CONFIRMED', version: 2 });
    expect(db.calls('UPDATE booking_reservations')[0][1]?.slice(0,3)).toEqual(['CONFIRMED','p','NONE_DUE']);
    expect(db.calls('INSERT INTO outbox_events')).toHaveLength(1);
    expect(db.calls('INSERT INTO outbox_events')[0][1]?.[0]).toBe('b');
    expect(db.calls('INSERT INTO rmz_records').length).toBeGreaterThanOrEqual(3);
  });

  it('retains expiry even on business denial, with an encrypted recovery reference', async () => {
    const db = driver({ reservations: [held], claims: [claim], now: base + 65000 });
    await expect(db.call('confirmBooking', confirm)).rejects.toThrow('EXPIRED');
    expect(db.calls('UPDATE booking_reservations')[0][1]?.slice(0,4)).toEqual(['EXPIRED',null,'PENDING','TIMEOUT']);
    const record = db.calls('INSERT INTO rmz_records').find(([,values]) => values?.[3] === 'bookingDecisions');
    expect(Buffer.isBuffer(record?.[1]?.[8])).toBe(true);
    expect(db.calls('INSERT INTO outbox_events')).toHaveLength(0);
    expect(db.calls('COMMIT')).toHaveLength(1);
  });

  it('restricts inventory provisioning, recovery and loss to the matching actor', async () => {
    const db = driver();
    await expect(db.service.run(actor, 'bookings.inventory', svc => svc.installInventory())).rejects.toThrow('FORBIDDEN');
    await db.service.run(inventory, 'bookings.inventory', svc => svc.installInventory());
    expect(db.calls('INSERT INTO booking_slots')).toHaveLength(1);
    await db.service.run(inventory, 'bookings.inventory', svc => svc.loseInventory(scope, 's'));
    expect(db.calls('UPDATE booking_slots SET availability=$1')[0][1]?.slice(0,2)).toEqual(['PAUSED',false]);
    await expect(db.service.run(recovery, 'bookings.recovery',
      svc => svc.runExpiry({ ...scope, resource: 'elsewhere' }))).rejects.toThrow('FORBIDDEN');
    await db.service.run(recovery, 'bookings.recovery', svc => svc.runExpiry(scope));
    expect(await db.service.run(recovery, 'bookings.recovery', svc => svc.pendingDecisions(scope))).toEqual([]);
  });

  it('records the verified delivery and records the correct reason on departure', async () => {
    const db = driver({ reservations: [held], claims: [claim] });
    const notice = { type: 'identity.employee.offboarded', eventId: 'departure-1',
      data: { principalId: actor.principal, employmentId: 'job' } } as const;
    await db.service.run(recovery, 'bookings.recovery', svc => svc.onDeparture(scope, notice));
    expect(db.calls('INSERT INTO processed_events')[0][1]?.slice(0, 3)).toEqual([
      'booking-recovery/tower', '/services/identity-and-tenancy', 'departure-1',
    ]);
    expect(db.calls('UPDATE booking_reservations')[0][1]?.slice(0,4)).toEqual(['RELEASED',null,'PENDING','OFFBOARDED']);
    await expect(db.service.run(recovery, 'bookings.recovery',
      svc => svc.onDeparture(scope, { ...notice, eventId: '' }))).rejects.toThrow('INVALID_INPUT');
    await expect(db.service.run(recovery, 'bookings.recovery',
      svc => svc.onDeparture(scope, { ...notice, data: {} }))).rejects.toThrow('INVALID_INPUT');
  });

  it('deduplicates funding deliveries and reconciles by source without a new provider command', async () => {
    const db = driver({ reservations: [held], claims: [claim] });
    const notice = { type: 'funding.confirmed', eventId: 'funding-1',
      data: { sourceType: 'BOOKING', sourceId: 'b', obligationId: 'p' } } as const;
    await db.service.run(recovery, 'bookings.recovery', svc => svc.onFunding(scope, notice));
    await db.service.run(recovery, 'bookings.recovery', svc => svc.onFunding(scope, notice));
    await expect(db.service.run(recovery, 'bookings.recovery',
      svc => svc.onFunding(scope, { ...notice, data: { ...notice.data, sourceId: 'elsewhere' } })))
      .rejects.toThrow('CONFLICT');
    expect(db.calls('UPDATE booking_reservations')).toHaveLength(1);
    expect(db.calls('INSERT INTO outbox_events')).toHaveLength(1);
    const confirmed = { ...held, state: 'CONFIRMED', obligation_id: 'p', version: '2' };
    const after = driver({ reservations: [confirmed], claims: [claim], now: base + 7200001 });
    await after.service.run(recovery, 'bookings.recovery', svc => svc.reconcileBooking(scope, 'b'));
    expect(after.calls('INSERT INTO outbox_events')).toHaveLength(0);
    await after.service.run(recovery, 'bookings.recovery', svc => svc.recordFulfilment(scope, 'b', 2));
    expect(after.calls('UPDATE booking_reservations')[0][1]?.[0]).toBe('FULFILLED');
    const publisher = worker('outbox-publisher', 'events.publish');
    expect(await after.service.run(publisher, 'events.publish', svc => svc.outbox(scope))).toEqual([]);
  });

  it('publishes only the original owner’s verified legacy closure and never enqueues money work', async () => {
    const db = driver({ slots: [{ ...slot, allocation: 'LEGACY', availability: 'PAUSED', proof_valid: false }],
      reservations: [{ ...held, state: 'CONFIRMED', owner: 'LEGACY', legacy_case_id: 'case',
        legacy_verified_at: new Date(base - 3000), legacy_revision: '3' }] });
    expect(await db.service.run(legacy, 'bookings.legacy', svc => svc.legacyCases(scope))).toMatchObject([{ caseId: 'case' }]);
    await db.service.run(legacy, 'bookings.legacy', svc => svc.onLegacyClosure(scope, {
      bookingId: 'b', state: 'CANCELLED', caseId: 'case', version: 4, verifiedAt: new Date(base - 2000).toISOString(),
    }));
    expect(db.calls('UPDATE booking_reservations')[0][1]?.slice(0,4)).toEqual(['CANCELLED',null,'NONE_DUE','CANCELLED']);
    expect(db.calls('INSERT INTO outbox_events')).toHaveLength(0);
  });
});
