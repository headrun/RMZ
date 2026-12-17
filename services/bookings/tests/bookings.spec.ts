import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Input, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/bookings';
import type { Authority } from '@rmz/contracts/core';
import { createService, type Allocation, type Options } from '../src/index.ts';
import { pagination } from '../src/inventory.ts';

const scope = { tenant: 'tenant-1', campus: 'campus-1', resource: 'tower-1' };
const employee: Authority = {
  ...scope, principal: 'member-a', role: 'employee', grantId: 'grant-a', grantVersion: 1, sessionId: 'session-a',
  permissions: Object.values(domain.operations).map(op => op.permission),
};
const other = { ...employee, principal: 'member-b', grantId: 'grant-b' };
const admin = { ...employee, role: 'site-admin' };
const lobby = { ...employee, role: 'lobby-manager', shiftId: 'duty-1' };
const start = Date.parse('2027-04-20T09:00:00Z');
const slot = {
  slotId: 's1', kind: 'COURT', resourceId: 'court1', label: 'Court one',
  startsAt: '2027-04-20T11:00:00Z', endsAt: '2027-04-20T12:00:00Z',
  availability: 'PUBLISHED', pricePaise: 20000, version: 1,
} as const;
const base = {
  ...scope, slot, quota: 1, firstUnit: 1, capacity: 1, evidenceId: 'proof-1',
  verifiedUntil: '2027-04-20T13:00:00Z',
} as const;
const dedicated = { ...base, allocation: 'DEDICATED', blockedInLegacy: true } as const;
const legacy: Allocation = {
  ...base, allocation: 'LEGACY',
  slot: { ...slot, slotId: 'old-slot', resourceId: 'old-room', availability: 'PAUSED', kind: 'MEETING_ROOM' },
  records: [{ bookingId: 'old', principal: employee.principal, employmentId: 'job-a', state: 'CONFIRMED',
    verifiedAt: '2027-04-20T08:00:00Z', version: 2 }],
};
const hold = { bookingId: 'book-a', slotId: 's1', expectedVersion: 1 };
const confirm = { bookingId: 'book-a', obligationId: 'pay-a', expectedVersion: 1 };
const event = {
  type: 'funding.confirmed', data: { obligationId: 'pay-a', sourceType: 'BOOKING', sourceId: 'book-a' },
} as const;
const reversed = {
  type: 'funding.reversed', data: { ...event.data, reversalId: 'r-1', extent: 'FULL' },
} as const;
const paid: Output<'getPaymentIntent'> = {
  ...event.data, grossPaise: 20000, benefitPaise: 0, discountPaise: 4000, cashDuePaise: 16000,
  status: 'CONFIRMED', receiptId: 'receipt-1', version: 3,
};
const slotQuery = { from: new Date(start).toISOString() };
const pause = { id: 's1', expectedVersion: 1, availability: 'PAUSED' } as const;

function fixture(options: Options = {}) {
  const state = { time: start, active: true, mfa: true, payment: { ...paid } as Output<'getPaymentIntent'> | undefined };
  const service = createService({
    allocations: [dedicated],
    now: () => state.time,
    checkGrant: () => ({ active: state.active, mfa: state.mfa, employmentId: 'job-a' }),
    lookupFunding: ref => ref.principal === employee.principal && ref.resource === scope.resource ? state.payment : undefined,
    ...options,
  });
  async function call<K extends keyof typeof domain.operations>(
    operation: K, input: Input<K>, actor: Authority = employee, operationId: string = randomUUID(),
  ): Promise<Output<K>> {
    return await service.dispatch({
      domain: 'bookings', tenant: actor.tenant, campus: actor.campus, authority: actor,
      operation, input, operationId, correlationId: 'trace-1',
    }) as Output<K>;
  }
  return { state, service, call };
}
const code = (value: string) => expect.objectContaining({ code: value });

describe('PRD-20, W-05: exclusive inventory and payment', () => {
  it('commits a discounted court once, even with a lost reply and a funding callback', async () => {
    const { state, service, call } = fixture();
    expect(await call('listBookingSlots', { ...slotQuery, kind: 'COURT' })).toEqual({ items: [{ ...slot, remaining: 1 }] });
    const key = randomUUID();
    const [a, b] = await Promise.all([call('createBookingHold', hold, employee, key),
      call('createBookingHold', hold, employee, key)]);
    expect(a).toMatchObject({ state: 'HELD', expiresAt: '2027-04-20T09:05:00.000Z', pricePaise: 20000 });
    expect(b).toEqual(a);
    await expect(call('createBookingHold', { ...hold, bookingId: 'new' }, employee, key)).rejects.toEqual(code('IDEMPOTENCY_CONFLICT'));
    await expect(call('createBookingHold', hold)).rejects.toEqual(code('CONFLICT'));
    expect(await call('getBookingSlot', { id: 's1' })).toMatchObject({ remaining: 0 });
    const commit = randomUUID();
    const confirmed = await call('confirmBooking', confirm, employee, commit);
    expect(confirmed).toMatchObject({ state: 'CONFIRMED', version: 2, obligationId: 'pay-a' });
    service.onFunding(scope, event);
    expect(await call('confirmBooking', confirm, employee, commit)).toEqual(confirmed);
    expect(await call('getBooking', { id: 'book-a' })).toEqual({ booking: confirmed });
    expect(service.outbox(scope)).toMatchObject([{ type: 'booking.confirmed', source: '/services/bookings', tenantid: scope.tenant,
      campusid: scope.campus, entityversion: 2, causationid: commit,
      data: { bookingId: 'book-a', obligationId: 'pay-a' } }]);
    state.active = false;
    await expect(call('confirmBooking', confirm, employee, commit)).rejects.toEqual(code('FORBIDDEN'));
  });

  it('rejects one competing writer and excludes an expired hold even after another claim', async () => {
    const { state, service, call } = fixture();
    const next = { ...hold, bookingId: 'book-b' };
    const race = await Promise.allSettled([call('createBookingHold', hold), call('createBookingHold', next, other)]);
    expect(race).toMatchObject([{ status: 'fulfilled' }, { status: 'rejected', reason: { code: 'CONFLICT' } }]);
    state.time += 300_000;
    service.runExpiry(scope);
    expect(await call('createBookingHold', next, other)).toMatchObject({ state: 'HELD' });
    await expect(call('confirmBooking', confirm)).rejects.toEqual(code('EXPIRED'));
    service.onFunding(scope, event);
    service.onFunding(scope, event);
    expect(service.pendingDecisions(scope)).toMatchObject([{ input: { id: 'pay-a', decision: 'EXPIRED', expectedVersion: 3 } }]);
    expect(service.outbox(scope)).toHaveLength(0);
    state.payment = { ...paid, status: 'REVERSED', version: 4 };
    service.onFunding(scope, reversed);
    service.onFunding(scope, event);
    expect(service.pendingDecisions(scope)).toHaveLength(0);
    expect((await call('getBooking', { id: 'book-a' })).booking).toMatchObject({ state: 'EXPIRED', recovery: 'REVERSED' });
    expect((await call('getBooking', { id: 'book-b' }, other)).booking.state).toBe('HELD');
  });

  it('rechecks time after a funding lookup and reverses late payment with capacity still free', async () => {
    const { state, service, call } = fixture({ lookupFunding() { state.time += 300_001; return paid; } });
    await call('createBookingHold', hold);
    await expect(call('confirmBooking', confirm)).rejects.toEqual(code('EXPIRED'));
    service.onFunding(scope, event);
    expect(service.pendingDecisions(scope)).toMatchObject([{ decision: 'EXPIRED' }]);
    expect((await call('getBookingSlot', { id: 's1' })).remaining).toBe(1);
    expect(service.outbox(scope)).toHaveLength(0);
  });

  it('verifies the source, gross price, full obligation, receipt and grant before accepting a zero cash voucher', async () => {
    const { state, service, call } = fixture();
    await call('createBookingHold', hold);
    await expect(call('confirmBooking', confirm, { ...employee, grantVersion: 3 })).rejects.toEqual(code('FORBIDDEN'));
    state.payment = undefined;
    await expect(call('confirmBooking', confirm)).rejects.toEqual(code('UNAVAILABLE'));
    for (const bad of [{ sourceType: 'EV' }, { sourceId: 'other' }, { grossPaise: 100 }, { cashDuePaise: 0 },
      { receiptId: undefined }, { status: 'PENDING' }] as const) {
      state.payment = { ...paid, ...bad };
      await expect(call('confirmBooking', confirm)).rejects.toEqual(code('CONFLICT'));
    }
    expect(service.outbox(scope)).toHaveLength(0);
    state.payment = { ...paid, discountPaise: 0, benefitPaise: 20000, cashDuePaise: 0, version: 4 };
    service.onFunding(scope, event);
    expect((await call('getBooking', { id: 'book-a' })).booking.state).toBe('CONFIRMED');
    state.payment = paid;
    expect(() => service.onFunding(scope, event)).toThrow('VERSION_CONFLICT');
    expect(service.outbox(scope)).toHaveLength(1);
  });

  it('requires non-overlapping physical units and live pilot evidence, including across tenants', async () => {
    expect(() => fixture({ allocations: [dedicated, { ...dedicated, tenant: 'tenant-2' }] })).toThrow('CONFLICT');
    expect(() => fixture({ allocations: [dedicated, { ...legacy, slot: { ...slot, availability: 'PAUSED', slotId: 'x' } }] }))
      .toThrow('CONFLICT');
    expect(() => fixture({ allocations: [{ ...dedicated, quota: 2 }] })).toThrow('INVALID_INPUT');
    for (const allocation of [
      { ...dedicated, blockedInLegacy: false }, { ...base, allocation: 'SYNCED', syncHealthy: false },
      { ...dedicated, verifiedUntil: new Date(start).toISOString() },
    ] as const) {
      const { call } = fixture({ allocations: [allocation] });
      expect((await call('listBookingSlots', slotQuery)).items).toEqual([]);
      await expect(call('createBookingHold', hold)).rejects.toEqual(code('NOT_FOUND'));
      await expect(call('setBookingSlotAvailability', { ...pause, availability: 'PUBLISHED' }, admin))
        .rejects.toEqual(code('CONFLICT'));
    }
  });

  it('limits publication to MFA site administration and prevents confirmation on lost inventory', async () => {
    const { state, service, call } = fixture({ allocations: [{ ...base, allocation: 'SYNCED', syncHealthy: true }] });
    await expect(call('setBookingSlotAvailability', pause)).rejects.toEqual(code('FORBIDDEN'));
    state.mfa = false;
    await expect(call('setBookingSlotAvailability', pause, admin)).rejects.toEqual(code('FORBIDDEN'));
    state.mfa = true;
    expect(await call('setBookingSlotAvailability', pause, admin)).toMatchObject({ availability: 'PAUSED', remaining: 0 });
    await expect(call('setBookingSlotAvailability', pause, admin)).rejects.toEqual(code('VERSION_CONFLICT'));
    expect(await call('setBookingSlotAvailability', { ...pause, expectedVersion: 2, availability: 'PUBLISHED' }, admin))
      .toMatchObject({ version: 3, remaining: 1 });
    await call('createBookingHold', { ...hold, expectedVersion: 3 });
    service.loseInventory(scope, 's1');
    service.onFunding(scope, event);
    expect(service.pendingDecisions(scope)).toMatchObject([{ decision: 'REJECTED' }]);
    expect((await call('getBooking', { id: 'book-a' })).booking.state).toBe('RELEASED');
    expect(service.outbox(scope)).toHaveLength(0);
  });
});

describe('PRD-21 and W-12: wellness, safety and scoped lists', () => {
  it.each(['SHOWER', 'LOCKER', 'CLASS'] as const)('releases one %s claim and tracks refund separately', async kind => {
    const { state, service, call } = fixture({ allocations: [{ ...dedicated, slot: { ...slot, kind } }] });
    await expect(call('setBookingSlotAvailability', pause, admin)).rejects.toEqual(code('NOT_FOUND'));
    await call('createBookingHold', hold);
    await call('confirmBooking', confirm);
    const cancel = { id: hold.bookingId, expectedVersion: 2 };
    const id = randomUUID();
    const first = await call('cancelBooking', cancel, employee, id);
    expect(first).toMatchObject({ state: 'CANCELLED', version: 3, recovery: 'PENDING' });
    expect(await call('cancelBooking', cancel, employee, id)).toEqual(first);
    await expect(call('cancelBooking', cancel)).rejects.toEqual(code('VERSION_CONFLICT'));
    expect(service.pendingDecisions(scope)).toMatchObject([{ input: { id: 'pay-a', decision: 'CANCELLED' } }]);
    expect(await call('createBookingHold', { ...hold, bookingId: 'new' }, other)).toMatchObject({ state: 'HELD' });
    state.payment = { ...paid, version: 4, status: 'PARTIALLY_REVERSED' };
    service.onFunding(scope, { ...reversed, data: { ...reversed.data, extent: 'PARTIAL' } });
    expect((await call('getBooking', { id: 'book-a' })).booking).toMatchObject({ recovery: 'UNDER_REVIEW' });
    state.payment = { ...paid, version: 5, status: 'REVERSED' };
    service.reconcileBooking(scope, 'book-a');
    expect((await call('getBooking', { id: 'book-a' })).booking).toMatchObject({ state: 'CANCELLED', recovery: 'REVERSED' });
    expect(service.pendingDecisions(scope)).toEqual([]);
  });

  it('allows disjoint tenant quotas while preventing duplicate member claims', async () => {
    const gym = { ...dedicated, slot: { ...slot, kind: 'GYM' as const }, capacity: 3, quota: 2 };
    const { call } = fixture({ allocations: [gym, { ...gym, firstUnit: 3, tenant: 'tenant-2', quota: 1 }] });
    await call('createBookingHold', hold);
    await expect(call('createBookingHold', { ...hold, bookingId: 'dupe' })).rejects.toEqual(code('CONFLICT'));
    await call('createBookingHold', { ...hold, bookingId: 'b2' }, other);
    const tenant2 = { ...employee, tenant: 'tenant-2' };
    expect((await call('getBookingSlot', { id: 's1' }, tenant2)).remaining).toBe(1);
    await call('createBookingHold', hold, tenant2);
    expect((await call('getBookingSlot', { id: 's1' })).remaining).toBe(0);
    await call('cancelBooking', { id: 'book-a', expectedVersion: 1 }, tenant2);
    expect((await call('getBookingSlot', { id: 's1' }, tenant2)).remaining).toBe(1);
    expect((await call('getBookingSlot', { id: 's1' })).remaining).toBe(0);
  });

  it('keeps bookings with their employment across a rehire and a session renewal', async () => {
    let job = 'job-a';
    const { call, service } = fixture({ allocations: [dedicated, legacy],
      checkGrant: () => ({ active: true, employmentId: job }) });
    const key = randomUUID();
    const held = await call('createBookingHold', hold, employee, key);
    const replacement = { ...employee, grantId: 'grant-new', sessionId: 'session-new' };
    job = 'job-b';
    await expect(call('createBookingHold', hold, employee, key)).rejects.toEqual(code('FORBIDDEN'));
    await expect(call('getBooking', { id: 'book-a' }, replacement)).rejects.toEqual(code('NOT_FOUND'));
    await expect(call('getBooking', { id: 'old' }, replacement)).rejects.toEqual(code('NOT_FOUND'));
    await expect(call('listMyBookings', {}, replacement)).resolves.toEqual({ items: [] });
    await expect(call('cancelBooking', { id: 'book-a', expectedVersion: 1 }, replacement))
      .rejects.toEqual(code('NOT_FOUND'));
    await expect(call('confirmBooking', confirm, replacement)).rejects.toEqual(code('NOT_FOUND'));
    service.onDeparture(scope, { type: 'identity.employee.offboarded',
      data: { principalId: employee.principal, employmentId: job } });
    expect(service.legacyCases(scope)).toHaveLength(0);
    job = 'job-a';
    expect((await call('listMyBookings', {}, replacement)).items).toHaveLength(2);
    expect((await call('getBooking', { id: 'book-a' }, replacement)).booking).toEqual(held);
    expect((await call('cancelBooking', { id: 'book-a', expectedVersion: 1 }, replacement)).state).toBe('CANCELLED');
  });

  it('keeps existing bookings read-only and restricts the redacted queue by shift, tenant and tower', async () => {
    const { state, service, call } = fixture({ allocations: [dedicated, legacy] });
    expect(await call('listMyBookings', {})).toMatchObject({ items: [{ owner: 'LEGACY', bookingId: 'old' }] });
    expect(await call('listMyBookings', {}, other)).toEqual({ items: [] });
    await expect(call('cancelBooking', { id: 'old', expectedVersion: 2 })).rejects.toEqual(code('FORBIDDEN'));
    await expect(call('getBookingSlot', { id: 'old-slot' })).rejects.toEqual(code('NOT_FOUND'));
    for (const actor of [other, { ...employee, resource: 'tower-2' }, { ...employee, tenant: 'tenant-2' },
      { ...employee, campus: 'campus-2' }]) {
      await expect(call('getBooking', { id: 'old' }, actor)).rejects.toEqual(code('NOT_FOUND'));
    }
    await call('createBookingHold', hold);
    await call('confirmBooking', confirm);
    const query = { id: scope.resource };
    await expect(call('listTowerBookings', query, { ...lobby, shiftId: undefined })).rejects.toEqual(code('FORBIDDEN'));
    await expect(call('listTowerBookings', { id: 'tower-2' }, lobby)).rejects.toEqual(code('FORBIDDEN'));
    await expect(call('listTowerBookings', query)).rejects.toEqual(code('FORBIDDEN'));
    expect((await call('listTowerBookings', query, { ...lobby, tenant: 'tenant-2' })).items).toEqual([]);
    const queue = (await call('listTowerBookings', query, lobby)).items;
    expect(queue.map(q => q.owner)).toEqual(['PLATFORM', 'LEGACY']);
    expect(queue[0]).not.toHaveProperty('obligationId');
    expect(queue[0]).not.toHaveProperty('principal');
    const leave = { type: 'identity.employee.offboarded', data: { principalId: employee.principal, employmentId: 'job-a' } } as const;
    service.onDeparture(scope, leave);
    service.onDeparture(scope, leave);
    expect(service.legacyCases(scope)).toMatchObject([{ ...scope, bookingId: 'old' }]);
    expect(service.pendingDecisions(scope)).toMatchObject([{ decision: 'CANCELLED' }]);
    state.time = Date.parse(slot.endsAt);
    expect((await call('listTowerBookings', query, lobby)).items).toMatchObject([{ owner: 'LEGACY', overdue: true }]);
    const foreign = { ...scope, tenant: 'tenant-2' };
    expect(service.legacyCases(foreign)).toEqual([]);
    expect(service.outbox(foreign)).toEqual([]);
    expect(service.pendingDecisions(foreign)).toEqual([]);
    const closure = { bookingId: 'old', caseId: service.legacyCases(scope)[0].caseId, state: 'CANCELLED',
      version: 3, verifiedAt: slot.endsAt } as const;
    expect(() => service.onLegacyClosure(scope, { ...closure, caseId: 'unknown' })).toThrow('CONFLICT');
    expect(() => service.onLegacyClosure(scope, { ...closure, version: 1 })).toThrow('VERSION_CONFLICT');
    service.onLegacyClosure(scope, closure);
    service.onLegacyClosure(scope, closure);
    expect(service.legacyCases(scope)).toEqual([]);
    expect((await call('listTowerBookings', query, lobby)).items).toEqual([]);
    expect((await call('getBooking', { id: 'old' })).booking).toMatchObject({ owner: 'LEGACY', state: 'CANCELLED' });
    expect(service.pendingDecisions(scope)).toHaveLength(1);
  });

  it('requires an explicit fulfilment record and preserves the causal link for funded work', async () => {
    const { state, service, call } = fixture();
    await call('createBookingHold', hold);
    service.onFunding(scope, { ...event, eventId: 'payment-event', correlationId: 'trace-2' });
    expect(service.outbox(scope)).toMatchObject([{ causationid: 'payment-event', correlationid: 'trace-2' }]);
    expect(() => service.recordFulfilment(scope, hold.bookingId, 2)).toThrow('CONFLICT');
    state.time = Date.parse(slot.endsAt);
    await expect(call('cancelBooking', { id: hold.bookingId, expectedVersion: 2 })).rejects.toEqual(code('EXPIRED'));
    service.recordFulfilment(scope, hold.bookingId, 2);
    expect((await call('getBooking', { id: hold.bookingId })).booking.state).toBe('FULFILLED');
    expect(() => service.recordFulfilment(scope, hold.bookingId, 2)).toThrow('VERSION_CONFLICT');
  });

  it('looks up an uncertain cancellation and accepts a delayed reversal without resubmitting', async () => {
    const { state, service, call } = fixture();
    await call('createBookingHold', hold);
    await call('cancelBooking', { id: hold.bookingId, expectedVersion: 1 });
    state.payment = { ...paid, status: 'REJECTED' };
    service.reconcileBooking(scope, hold.bookingId);
    expect((await call('getBooking', { id: hold.bookingId })).booking).toMatchObject({ recovery: 'NONE_DUE' });
    state.payment = { ...paid, version: 4 };
    service.onFunding(scope, event);
    expect(service.pendingDecisions(scope)).toMatchObject([{ decision: 'CANCELLED' }]);
    state.payment = { ...paid, version: 5, status: 'REVERSING' };
    service.reconcileBooking(scope, hold.bookingId);
    expect(service.pendingDecisions(scope)).toEqual([]);
    expect((await call('getBooking', { id: hold.bookingId })).booking).toMatchObject({ recovery: 'PENDING' });
    state.payment = { ...paid, version: 6, status: 'REVERSED' };
    service.onFunding(scope, reversed);
    expect((await call('getBooking', { id: hold.bookingId })).booking).toMatchObject({ recovery: 'REVERSED' });
    expect(service.outbox(scope)).toEqual([]);
  });

  it('isolates revocation and cancels commitments that lose authority before funding arrives', async () => {
    const { service, state, call } = fixture();
    await call('createBookingHold', hold);
    const revoked = { type: 'identity.grant.revoked', data: { grantId: 'grant-b', principalId: employee.principal } } as const;
    service.onDeparture(scope, revoked);
    expect((await call('getBooking', { id: 'book-a' })).booking.state).toBe('HELD');
    state.active = false;
    service.onFunding(scope, event);
    expect(service.outbox(scope)).toEqual([]);
    expect(service.pendingDecisions(scope)).toMatchObject([{ decision: 'REJECTED' }]);
    state.active = true;
    await call('createBookingHold', { ...hold, bookingId: 'b2' }, other);
    service.onDeparture(scope, { ...revoked, data: { grantId: 'grant-b', principalId: other.principal } });
    expect((await call('getBooking', { id: 'b2' }, other)).booking.state).toBe('RELEASED');
    expect(service.pendingDecisions(scope)).toHaveLength(2);
  });

  it('fails closed on unavailable authority or funding and guards payloads and callback scope', async () => {
    const disconnected = fixture({ checkGrant: undefined });
    await expect(disconnected.call('listMyBookings', {})).rejects.toEqual(code('UNAVAILABLE'));
    const unavailable = fixture({ checkGrant: () => { throw new Error('disconnected'); } });
    await expect(unavailable.call('listMyBookings', {})).rejects.toEqual(code('UNAVAILABLE'));
    const { service, call } = fixture({ lookupFunding: () => { throw new Error('offline'); } });
    await expect(call('listMyBookings', {}, { ...employee, permissions: [] })).rejects.toEqual(code('FORBIDDEN'));
    await expect(call('createBookingHold', Object.assign({ pricePaise: 0 }, hold))).rejects.toEqual(code('INVALID_INPUT'));
    await call('createBookingHold', hold);
    await expect(call('confirmBooking', confirm)).rejects.toEqual(code('UNAVAILABLE'));
    expect((await call('getBooking', { id: hold.bookingId })).booking.state).toBe('HELD');
    expect(() => service.onFunding({ ...scope, tenant: 'tenant-2' }, event)).toThrow('NOT_FOUND');
    expect(() => service.onFunding(scope, { ...event, data: { ...event.data, sourceType: 'FOOD' } })).toThrow('INVALID_INPUT');
    expect(service.outbox(scope)).toEqual([]);
  });

  it('binds page anchors to the actor, operation and active filter', async () => {
    const allocations = Array.from({ length: 51 }, (_, i) => ({
      ...dedicated, slot: { ...slot, slotId: 's-' + i, resourceId: 'court-' + i },
    }));
    const { call } = fixture({ allocations });
    const { items, nextCursor } = await call('listBookingSlots', slotQuery);
    expect(items).toHaveLength(50);
    const next = { ...slotQuery, cursor: nextCursor };
    expect((await call('listBookingSlots', next)).items).toHaveLength(1);
    await expect(call('listBookingSlots', next, other)).rejects.toEqual(code('INVALID_INPUT'));
    await expect(call('listBookingSlots', { ...next, kind: 'COURT' })).rejects.toEqual(code('INVALID_INPUT'));
    await expect(call('listMyBookings', { cursor: nextCursor })).rejects.toEqual(code('INVALID_INPUT'));
  });
});

describe('booking cursor compatibility', () => {
  const context = { ...scope, domain: 'bookings', operation: 'listBookingSlots', authority: employee, correlationId: 'trace-1' };
  const filters = [slotQuery.from, ''];
  const rows = Array.from({ length: 51 }, (_, i) => ({ ...slot, slotId: 's-' + i, remaining: 1 }));
  // Equal timestamps sort by slot ID, so s-8 anchors the first page and s-9 is the last row.
  const lastPage = { items: [rows[9]] };
  const identify = (row: typeof rows[number]) => row.slotId;
  const operation = domain.operations.listBookingSlots;

  it.each([[13, '_'], [125, '-']] as const)('round-trips a cursor when key byte %i yields a leading %s', (byte, first) => {
    const page = pagination(Buffer.alloc(32, byte));
    const result = operation.output.parse(page(context, undefined, [...rows], identify, filters));
    expect(result.items).toHaveLength(50);
    expect(result.nextCursor?.startsWith('v1.' + first)).toBe(true);
    const { cursor } = operation.input.parse({ ...slotQuery, cursor: result.nextCursor });
    expect(page(context, cursor, [...rows], identify, filters)).toEqual(lastPage);
  });

  it('honours an issued unprefixed cursor only for its original actor and filter', () => {
    const page = pagination(Buffer.alloc(32));
    const legacyCursor = 'bE0wCVQRYuJKVkkvDL6F5g4O-9gMpNAglrAqCd1Lbfk';
    expect(page(context, legacyCursor, [...rows], identify, filters)).toEqual(lastPage);
    const wrongActor = { ...context, authority: { ...employee, principal: other.principal } };
    expect(() => page(wrongActor, legacyCursor, [...rows], identify, filters)).toThrow('INVALID_INPUT');
    expect(() => page(context, legacyCursor, [...rows], identify, [slotQuery.from, 'COURT'])).toThrow('INVALID_INPUT');
    for (const invalid of ['v1.', 'v2.' + legacyCursor, 'v1.v1.' + legacyCursor]) {
      expect(() => page(context, invalid, [...rows], identify, filters)).toThrow('INVALID_INPUT');
    }
  });
});
