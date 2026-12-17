import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { domain } from '@rmz/contracts/bookings';
import type { Authority, Input, Output } from '@rmz/contracts';
import { withScope, type Pool } from '@rmz/db-core';
import { createPostgresService, type Allocation, type Options } from '../src/index.ts';

export async function exercise(pool: Pool, restart: () => Promise<Pool>) {
  const scope = { tenant: 'tenant-1', campus: 'campus-1', resource: 'tower-1' };
  const employee: Authority = {
    ...scope, principal: 'employee-1', grantId: 'grant-1', grantVersion: 1, role: 'employee',
    sessionId: 'session-1', permissions: Object.values(domain.operations).map(op => op.permission),
  };
  const peer = { ...employee, principal: 'other', grantId: 'grant-2', sessionId: 'session-2' };
  const admin = { ...employee, role: 'site-admin' };
  const lobby = { ...employee, role: 'lobby-manager', shiftId: 'duty-1' };
  function worker(role: string, permission: string) {
    return { ...employee, role, principal: role, grantId: role, permissions: [permission] };
  }
  const inventory = worker('booking-inventory', 'bookings.inventory');
  const legacy = worker('booking-legacy', 'bookings.legacy');
  const recovery = worker('booking-recovery', 'bookings.recovery');
  const publisher = worker('outbox-publisher', 'events.publish');
  const clock = Date.now();
  const instant = (delta: number) => new Date(clock + delta).toISOString();
  const slot = {
    slotId: 'court', resourceId: 'court-1', label: 'Synthetic court', kind: 'COURT',
    startsAt: instant(3600000), endsAt: instant(5400000), availability: 'PUBLISHED', pricePaise: 20000, version: 1,
  } as const;
  const base = {
    ...scope, firstUnit: 1, quota: 1, capacity: 1, slot, evidenceId: 'proof-1', verifiedUntil: instant(7200000),
    allocation: 'DEDICATED', blockedInLegacy: true,
  } as const;
  const old: Allocation = {
    ...base, allocation: 'LEGACY', slot: { ...slot, availability: 'PAUSED', slotId: 'old-slot', resourceId: 'old-room' },
    records: [{ bookingId: 'old', state: 'CONFIRMED', version: 4, verifiedAt: instant(-60000),
      principal: employee.principal, employmentId: 'job-1' }],
  };
  const gym: Allocation = {
    ...base, allocation: 'SYNCED', syncHealthy: true,
    slot: { ...slot, slotId: 'class', resourceId: 'class-1', kind: 'CLASS', pricePaise: 0 },
  };
  const allocations: Allocation[] = [base, old, gym, { ...base, slot: { ...slot, slotId: 'room', resourceId: 'room-1' } }];
  const key = randomBytes(32);
  const payments = new Map<string, Output<'getPaymentIntent'>>();
  function funded(sourceId: string, obligationId: string, amount: number, version = 1) {
    payments.set(sourceId, {
      sourceId, sourceType: 'BOOKING', version, status: 'CONFIRMED', receiptId: 'receipt-' + sourceId, obligationId,
      grossPaise: amount, discountPaise: 0, benefitPaise: 0, cashDuePaise: amount,
    });
  }
  let active = true;
  const options: Options = {
    allocations,
    checkGrant: grant => ({ active: active && grant.grantVersion === 1, mfa: true, employmentId: 'job-1' }),
    lookupFunding: ref => payments.get(ref.sourceId),
  };
  function open(db: Pool, overrides: Partial<Options> = {}) {
    return createPostgresService({ ...options, ...overrides }, {
      pool: db, key, verify: (actor, permission) => actor.permissions.includes(permission),
    });
  }
  let current = open(pool);
  function job<T>(actor: Authority, task: Parameters<typeof current.run<T>>[2]) {
    return current.run(actor, actor.permissions[0], task);
  }
  async function call<K extends keyof typeof domain.operations>(
    operation: K, input: Input<K>, actor: Authority = employee, operationId: string = randomUUID(), service = current,
  ): Promise<Output<K>> {
    return await service.dispatch({ domain: domain.name, operation, authority: actor, operationId,
      correlationId: randomUUID(), tenant: actor.tenant, campus: actor.campus, input }) as Output<K>;
  }
  await job(inventory, instance => instance.installInventory());
  await job(legacy, instance => instance.installInventory());
  await job(inventory, instance => instance.installInventory());
  const foreign = { ...inventory, tenant: 'tenant-2' };
  await assert.rejects(job(foreign, instance => instance.installInventory([{ ...base, tenant: foreign.tenant }])),
    { code: 'CONFLICT' });
  await assert.rejects(job(inventory, instance => instance.runExpiry(scope)), { code: 'FORBIDDEN' });
  await assert.rejects(job(recovery, instance => instance.runExpiry({ ...scope, campus: 'x' })), { code: 'FORBIDDEN' });
  assert.equal((await call('listBookingSlots', { from: instant(-1) })).items.length, 3);
  assert.equal((await call('getBooking', { id: 'old' })).booking.owner, 'LEGACY');
  await assert.rejects(call('cancelBooking', { id: 'old', expectedVersion: 4 }), { code: 'FORBIDDEN' });
  const hold = { bookingId: 'b1', slotId: 'court', expectedVersion: 2 };
  const requestId = randomUUID();
  const [one, two] = await Promise.all([
    call('createBookingHold', hold, employee, requestId),
    call('createBookingHold', hold, employee, requestId, open(pool)),
  ]);
  assert.deepEqual(one, two);
  pool = await restart();
  current = open(pool, { allocations: [] });
  const renewed = { ...employee, sessionId: 'renewed-session' };
  const rehire = { ...renewed, grantId: 'grant-rehire' };
  const replaced = open(pool, {
    allocations: [],
    checkGrant: grant => ({ active: grant.grantId === rehire.grantId, employmentId: 'job-2' }),
  });
  await assert.rejects(call('getBooking', { id: 'b1' }, employee, randomUUID(), replaced), { code: 'FORBIDDEN' });
  for (const id of ['b1', 'old']) {
    await assert.rejects(call('getBooking', { id }, rehire, randomUUID(), replaced), { code: 'NOT_FOUND' });
  }
  assert.deepEqual((await call('listMyBookings', {}, rehire, randomUUID(), replaced)).items, []);
  await assert.rejects(call('cancelBooking', { id: 'b1', expectedVersion: 1 }, rehire, randomUUID(), replaced),
    { code: 'NOT_FOUND' });
  await assert.rejects(call('confirmBooking', { bookingId: 'b1', obligationId: 'p1', expectedVersion: 1 },
    rehire, randomUUID(), replaced), { code: 'NOT_FOUND' });
  const rebound = open(pool, { checkGrant: () => ({ active: true, employmentId: 'job-2' }) });
  await assert.rejects(call('createBookingHold', hold, employee, requestId, rebound), { code: 'FORBIDDEN' });
  await withScope(pool, rehire, async client => {
    // Unbound employment and a different active job must both fail closed in SQL.
    assert.equal((await client.query('SELECT * FROM booking_reservations')).rowCount, 0);
    await client.query("SELECT set_config('app.booking_employment_id','job-2',true)");
    assert.equal((await client.query('SELECT * FROM booking_reservations')).rowCount, 0);
  });
  assert.deepEqual((await call('getBooking', { id: 'b1' }, renewed)).booking, one);
  assert.equal((await call('listMyBookings', {}, renewed)).items.length, 2);
  assert.equal((await call('getBookingSlot', { id: 'court' }, peer)).remaining, 0);
  await assert.rejects(call('createBookingHold', { ...hold, bookingId: 'b2' }, peer), { code: 'CONFLICT' });
  funded('b1','p1',20000);
  const original = { bookingId: 'b1', obligationId: 'p1', expectedVersion: 1 };
  const confirmId = randomUUID();
  const confirmed = await call('confirmBooking', original, employee, confirmId);
  assert.equal(confirmed.version, 2);
  pool = await restart();
  current = open(pool, { allocations: [] });
  assert.deepEqual((await call('getBooking', { id: 'b1' })).booking, confirmed);
  await withScope(pool, inventory, async client => {
    assert.equal((await client.query('SELECT member_id, obligation_id FROM booking_reservations')).rowCount, 0);
    assert.equal((await client.query('SELECT unit_ordinal FROM booking_occupied_units')).rowCount, 1);
  });
  assert.deepEqual(await call('confirmBooking', original, employee, confirmId), confirmed);
  await assert.rejects(call('confirmBooking', { ...original, obligationId: 'changed' }, employee, confirmId),
    { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(call('confirmBooking', original, { ...employee, grantVersion: 2 }, confirmId), { code: 'FORBIDDEN' });
  active = false;
  await assert.rejects(call('confirmBooking', original, employee, confirmId), { code: 'FORBIDDEN' });
  active = true;
  for (const actor of [peer, { ...employee, tenant: 'tenant-2' }, { ...employee, campus: 'campus-2' },
    { ...employee, resource: 'tower-2' }]) {
    await assert.rejects(call('getBooking', { id: 'b1' }, actor), { code: 'NOT_FOUND' });
  }
  assert.equal((await call('listTowerBookings', { id: scope.resource }, lobby)).items.length, 2);
  assert.equal((await call('listMyBookings', {})).items.length, 2);
  assert.equal((await job(publisher, instance => instance.outbox(scope))).length, 1);
  const cancellation = await call('cancelBooking', { id: 'b1', expectedVersion: 2 }, renewed);
  assert.equal(cancellation.recovery, 'PENDING');
  const race = await Promise.allSettled([
    call('createBookingHold', { ...hold, bookingId: 'race-a' }),
    call('createBookingHold', { ...hold, bookingId: 'race-b' }, peer, randomUUID(), open(pool)),
  ]);
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(race.filter(r => r.status === 'rejected' && r.reason.code === 'CONFLICT').length, 1);
  const result = await withScope(pool, employee, async client => client.query(
    "SELECT * FROM booking_occupied_units WHERE slot_id='court'"));
  assert.equal(result.rowCount, 1);
  const competitor = race[0].status === 'fulfilled' ? peer : employee;
  const winner = competitor === employee ? peer : employee;
  async function direct(actor: Authority, sql: string, values: unknown[] = []) {
    return withScope(pool, actor, async client => {
      await client.query("SELECT set_config('app.booking_employment_id','job-1',true)");
      return client.query(sql, values);
    });
  }
  await assert.rejects(direct(winner, `
    UPDATE booking_reservations SET state='CONFIRMED',version=version+1,obligation_id='p1'
    WHERE state='HELD' AND slot_id='court'`), { code: '23505' });
  await assert.rejects(withScope(pool, winner, client => client.query(`
    INSERT INTO booking_occupied_units VALUES ($1,$2,$3,'court',2)`,
  [scope.tenant,scope.campus,scope.resource])), { code: '42501' });
  // Bypass the in-process availability check deliberately. SQL itself still rejects overselling.
  await assert.rejects(direct(competitor, `
    INSERT INTO booking_reservations (tenant_id,campus_id,tower_id,booking_id,member_id,employment_id,
      grant_id,grant_version,slot_id,owner,tenant_quota,unit_ordinal,state,expires_at)
      VALUES ($1,$2,$3,'third',$4,'job-1',$5,1,'court','PLATFORM',1,1,'HELD',now()+interval '1 minute')`,
  [scope.tenant,scope.campus,scope.resource,competitor.principal,competitor.grantId]), { code: '23505' });
  const free = { bookingId: 'free', expectedVersion: 2, slotId: 'class' };
  await call('createBookingHold', free);
  const notice = { type: 'funding.confirmed', eventId: 'funding-free',
    data: { sourceId: 'free', sourceType: 'BOOKING', obligationId: 'free-payment' } } as const;
  // Receipt and claim roll back together when the authoritative lookup is unavailable.
  await assert.rejects(job(recovery, instance => instance.onFunding(scope, notice)), { code: 'UNAVAILABLE' });
  funded('free','free-payment',0);
  await job(recovery, instance => instance.onFunding(scope, notice));
  await job(recovery, instance => instance.onFunding(scope, notice));
  await assert.rejects(job(recovery, instance => instance.onFunding(scope, {
    ...notice, data: { ...notice.data, sourceId: 'b1' },
  })), { code: 'CONFLICT' });
  assert.equal((await job(publisher, instance => instance.outbox(scope))).length, 2);
  assert.equal((await call('getBooking', { id: 'free' })).booking.state, 'CONFIRMED');
  await call('cancelBooking', { id: 'free', expectedVersion: 2 });
  assert.equal((await call('getBookingSlot', { id: 'class' })).remaining, 1);
  const late = { bookingId: 'late', slotId: 'room', expectedVersion: 2 };
  await call('createBookingHold', late, employee, randomUUID(), open(pool, { holdMs: 350 }));
  await delay(380);
  await job(recovery, instance => instance.runExpiry(scope));
  funded('late','late-payment',20000);
  await job(recovery, instance => instance.reconcileBooking(scope, 'late'));
  pool = await restart();
  current = open(pool, { allocations: [] });
  payments.delete('free');
  await job(recovery, instance => instance.onFunding(scope, notice));
  const pending = await job(recovery, instance => instance.pendingDecisions(scope));
  assert.equal(pending.filter(w => w.input?.id === 'late-payment' && w.decision === 'EXPIRED').length, 1);
  assert.equal(pending.filter(w => w.input?.id === 'p1' && w.decision === 'CANCELLED').length, 1);
  const prior = payments.get('late');
  assert.ok(prior);
  payments.set('late', { ...prior, version: 2, status: 'REVERSED' });
  await job(recovery, instance => instance.reconcileBooking(scope, 'late'));
  const after = (await call('getBooking', { id: 'late' })).booking;
  assert.equal(after.state, 'EXPIRED');
  assert.equal(after.recovery, 'REVERSED');
  assert.equal((await call('getBookingSlot', { id: 'room' })).remaining, 1);
  const leave = { type: 'identity.employee.offboarded', eventId: 'offboarded-one',
    data: { principalId: employee.principal, employmentId: 'job-1' } } as const;
  await job(recovery, instance => instance.onDeparture(scope, leave));
  await job(legacy, instance => instance.onDeparture(scope, leave));
  await job(legacy, instance => instance.onDeparture(scope, leave));
  const cases = await job(legacy, instance => instance.legacyCases(scope));
  assert.equal(cases.length, 1);
  await job(legacy, instance => instance.onLegacyClosure(scope, {
    bookingId: 'old', state: 'CANCELLED', version: 5, verifiedAt: instant(-1), caseId: cases[0].caseId,
  }));
  assert.equal((await call('getBooking', { id: 'old' })).booking.state, 'CANCELLED');
  const left = await withScope(pool, recovery, client => client.query(
    "SELECT count(*) FROM processed_events WHERE event_id='offboarded-one'"));
  assert.equal(left.rows[0].count, '1');
  await call('setBookingSlotAvailability', { id: 'room', expectedVersion: 2, availability: 'PAUSED' }, admin);
  await assert.rejects(call('getBookingSlot', { id: 'room' }), { code: 'NOT_FOUND' });
  assert.equal((await call('getBookingSlot', { id: 'room' }, admin)).version, 3);
}
