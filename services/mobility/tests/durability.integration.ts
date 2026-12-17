import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/mobility';
import { withScope, type Pool } from '@rmz/db-core';
import {
  createPostgresService, type Inventory, type MeterEvidence, type Options, type Payment, type Scope, type VisitorAccess,
} from '../src/index.ts';

const alpha = { tenant: 'alpha', campus: 'north', resource: 'lot' };
const beta = { ...alpha, tenant: 'beta' };
const workerPermission = 'mobility.worker';
const start = Date.parse('2028-01-02T04:00:00Z');
const iso = (time: number) => new Date(time).toISOString();
const permissions = Object.values(domain.operations).map(op => op.permission);

function actor(role: string, principal = role, scope: Scope = alpha): Authority {
  return { ...scope, role, principal, grantId: 'grant-' + principal, grantVersion: 1, sessionId: 'session-' + principal,
    permissions: role === 'mobility-worker' ? [workerPermission] : permissions,
    ...(['valet', 'parking'].includes(role) ? { shiftId: 'shift-' + principal } : {}),
  };
}

function inventory(scope: Scope): Inventory {
  return {
    ...scope, evQuota: 1,
    bays: ['b1', 'b2', 'b3', 'b4'].map(id => ({ id, level: 'B', pool: 'FLEXIBLE', version: 1 })),
    vehicles: ['car1', 'car2', 'car3', 'car4'].map(id => ({
      id, owner: 'owner', payer: 'EMPLOYEE', version: 1, plateHint: '••47', identityHint: 'badge',
    })),
    evSlots: [1, 2].map(n => ({
      id: 'slot' + n, chargerId: 'charger', tariffId: 'rate', version: 1,
      startsAt: iso(start + n * 3600000), endsAt: iso(start + (n + 1) * 3600000), feePaise: 3000, benefitPaise: 0,
    })),
  };
}

const parking = actor('parking');
const owner = actor('employee', 'owner');
const valet = actor('valet');
const incoming = actor('valet', 'incoming');
const worker = actor('mobility-worker');
const key = Buffer.alloc(32, 12);
const entry = (vehicleId: string, bayId: string, mode = 'SELF') => ({
  vehicleId, bayId, mode, proof: { method: 'CAMPUS_PASS', validationId: 'in-' + vehicleId },
});

type Op = keyof typeof domain.operations;
type Output<K extends Op> = ReturnType<typeof domain.operations[K]['output']['parse']>;

function oneWinner(results: PromiseSettledResult<unknown>[]) {
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  for (const result of results) if (result.status === 'rejected') assert.equal(result.reason.code, 'CONFLICT');
}

export async function exercise(pool: Pool, restart: () => Promise<Pool>) {
  let now = start;
  let denied = '';
  let reviewed = true;
  let meter: MeterEvidence | undefined;
  const options: Options = {
    inventory: [inventory(alpha), inventory(beta)], now: () => now,
    inAppPin: () => false,
    current: () => reviewed, eligible: () => true, slotAvailable: () => true, meter: () => meter,
    quote: () => ({ feePaise: 5000, benefitPaise: 1000 }),
    assignment: (_, id) => id === 'assignment' ? { principal: incoming.principal, shiftId: incoming.shiftId! } : undefined,
    identify(scope, proof) {
      const ref = proof.method === 'CAMPUS_PASS' ? proof.validationId : proof.observationId;
      return { vehicleId: ref.split('-')[1], direction: ref.startsWith('in-') ? 'IN' : 'OUT',
        expiresAt: iso(start + 86400000), passageId: scope.tenant + '-' + ref };
    },
    deliverPin: () => { throw new Error('Provider invoked inside transaction'); },
  };
  function connect(current: Pool, seeded = true) {
    return createPostgresService({ ...options, inventory: seeded ? options.inventory : [] }, {
      pool: current, key, verify: a => a.grantId !== denied,
    });
  }
  let service = connect(pool);
  const covered = new Set<Op>();
  const call = async <K extends Op>(who: Authority, operation: K, input: Record<string, unknown> = {}, operationId: string = randomUUID()) => {
    const value = await service.dispatch({ domain: 'mobility', operation, input, authority: who, tenant: who.tenant, campus: who.campus,
      correlationId: randomUUID(), operationId }) as Output<K>;
    covered.add(operation);
    return value;
  };
  const reboot = async () => {
    pool = await restart();
    service = connect(pool, false);
  };

  await call({ ...parking, ...beta }, 'getParkingAvailability');
  const admin = actor('tenant-admin');
  await call(admin, 'setParkingAllocation', { id: 'lot', expectedVersion: 1, fixedQuota: 1, flexibleQuota: 3 });
  const [fixed] = (await call(admin, 'listParkingBays')).bays;
  assert.equal(fixed.pool, 'FIXED');
  const assigned = await call(admin, 'assignParkingBay', { id: fixed.id, expectedVersion: fixed.version, fixedVehicleId: 'car1' });
  await reboot();
  assert.equal((await call(admin, 'listParkingBays')).bays[0].fixedVehicleId, 'car1');
  await call(admin, 'assignParkingBay', { id: fixed.id, expectedVersion: assigned.version, fixedVehicleId: null });
  const allocation = await call(admin, 'getParkingAvailability');
  await call(admin, 'setParkingAllocation', { id: 'lot', expectedVersion: allocation.version, fixedQuota: 0, flexibleQuota: 4 });
  const originalKey = randomUUID();
  const drop = entry('car1', 'b1', 'VALET');
  assert.equal((await call(valet, 'identifyParkingVehicle', { proof: drop.proof })).vehicleId, 'car1');
  // Revoke after the mutation and all SQL projections, at the writer's final check.
  let checks = 0;
  const revoked = createPostgresService(options, { pool, key, verify: () => ++checks < 3 });
  await assert.rejects(revoked.dispatch({ domain: 'mobility', ...alpha, authority: valet,
    operation: 'openParkingSession', input: drop, operationId: originalKey, correlationId: randomUUID() }), /FORBIDDEN/);
  assert.equal((await call(parking, 'getParkingAvailability')).flexibleUsed, 0);
  assert.deepEqual(await service.run(worker, workerPermission, s => s.pendingPins(alpha)), []);
  const original = await call(valet, 'openParkingSession', drop, originalKey);
  const id = original.id;
  await reboot();
  assert.deepEqual(await call(valet, 'openParkingSession', drop, originalKey), original);
  await assert.rejects(call(valet, 'openParkingSession', { ...drop, bayId: 'b2' }, originalKey), /IDEMPOTENCY_CONFLICT/);
  denied = valet.grantId;
  await assert.rejects(call(valet, 'openParkingSession', drop, originalKey), /FORBIDDEN/);
  denied = '';
  reviewed = false;
  await assert.rejects(call(valet, 'openParkingSession', drop, originalKey), /FORBIDDEN/);
  reviewed = true;
  for (const who of [{ ...owner, ...beta }, { ...owner, campus: 'south' }, { ...owner, resource: 'elsewhere' }]) {
    await assert.rejects(call(who, 'getParkingSession', { id }), /FORBIDDEN|NOT_FOUND/);
  }
  assert.equal((await call(owner, 'getParkingSession', { id })).state, 'PARKED');
  assert.equal((await call(owner, 'listParkingSessions')).sessions[0].id, id);
  assert.equal((await call(parking, 'getParkingAvailability')).flexibleUsed, 1);
  assert.equal((await call(valet, 'getMobilityOperation', { id: originalKey })).result.state, 'COMMITTED');

  // Both conflicts cross the tenant lock. No loser may retain its other claims or a PIN intent.
  const betaValet = { ...valet, ...beta };
  const lostKey = randomUUID();
  await assert.rejects(call(betaValet, 'openParkingSession', entry('car2', 'b1', 'VALET'), lostKey), /CONFLICT/);
  await assert.rejects(call(betaValet, 'openParkingSession', entry('car1', 'b2', 'VALET')), /CONFLICT/);
  assert.deepEqual(await service.run({ ...worker, ...beta }, workerPermission, s => s.pendingPins(beta)), []);
  await assert.rejects(service.run(worker, workerPermission, s => s.pendingPins(beta)), /FORBIDDEN/);
  await assert.rejects(service.run(parking, workerPermission, s => s.pendingPins(alpha)), /FORBIDDEN/);
  await service.run({ ...worker, ...beta }, workerPermission, async (_, state) => {
    const claims = await state.client.query('SELECT claim_id FROM mobility_claims');
    assert.equal(claims.rowCount, 0);
  });
  const delivery = await service.run(worker, workerPermission, s => s.claimValetPin(alpha, id));
  assert.equal(delivery.owner, 'owner');
  assert.match(delivery.pin, /^\d{6}$/);
  await reboot();
  await assert.rejects(service.run(worker, workerPermission, s => s.claimValetPin(alpha, id)), /UNKNOWN_OUTCOME/);
  await call(owner, 'requestValetReturn', { id, expectedVersion: 1 });
  const offer = await call(valet, 'offerValetCustody', { id, expectedVersion: 2, assignmentId: 'assignment' });
  assert.equal(offer.service.mode, 'VALET');
  const handoverId = offer.service.custody.handoverId;
  await reboot();
  assert.equal((await call(incoming, 'listValetRequests')).requests[0].task.kind, 'HANDOVER');
  await assert.rejects(call({ ...incoming, shiftId: 'other' }, 'acceptValetCustody', { id, expectedVersion: 3, handoverId }), /NOT_FOUND/);
  await call(incoming, 'acceptValetCustody', { id, expectedVersion: 3, handoverId });
  await assert.rejects(call(valet, 'openParkingSession', drop, originalKey), /FORBIDDEN/);
  await assert.rejects(call(valet, 'returnValetVehicle', { id, expectedVersion: 4, pin: delivery.pin }), /NOT_FOUND/);
  const back = { id, expectedVersion: 4, pin: delivery.pin };
  await assert.rejects(call(incoming, 'returnValetVehicle', { ...back, pin: '1234' }), /FORBIDDEN/);
  await reboot();
  const returns = await Promise.allSettled([call(incoming, 'returnValetVehicle', back), call(incoming, 'returnValetVehicle', back)]);
  assert.equal(returns.filter(result => result.status === 'fulfilled').length, 1);
  const exit = await call(parking, 'requestParkingExit', { id, expectedVersion: 5,
    proof: { method: 'FASTAG', observationId: 'out-car1' } });
  const release = { id, expectedVersion: 6, reason: 'PENDING_CONFIRMATION' };
  const releaseKey = randomUUID();
  const authorised = await call(parking, 'releaseParking', release, releaseKey);
  await service.run(worker, workerPermission, s => s.confirmDeparture(alpha, id));
  await reboot();
  assert.deepEqual(await call(parking, 'releaseParking', release, releaseKey), authorised);
  assert.equal((await call(parking, 'getParkingAvailability')).flexibleUsed, 0);
  await assert.rejects(call(betaValet, 'openParkingSession', entry('car2', 'b1', 'VALET'), lostKey), /CONFLICT/);
  const debt: Payment = { source: 'PARKING', id, obligationId: exit.settlement.obligationId, cashPaise: 4000, state: 'UNPAID' };
  await service.run(worker, workerPermission, s => s.applyFunding(alpha, debt));
  await reboot();
  await assert.rejects(service.run(worker, workerPermission, s => {
    s.escalateUnpaid(alpha, id);
    throw new Error('Synthetic interrupted worker');
  }), /UNAVAILABLE/);
  assert.equal((await call(owner, 'getParkingSession', { id })).settlement.state, 'REQUESTED');
  await service.run(worker, workerPermission, s => s.escalateUnpaid(alpha, id));
  await service.run(worker, workerPermission, s => s.escalateUnpaid(alpha, id));
  assert.equal((await call(owner, 'getParkingSession', { id })).settlement.state, 'ESCALATED');
  const settle = () => service.run(worker, workerPermission, s => s.applyFunding(alpha,
    { ...debt, state: 'SETTLED', receiptId: 'receipt' }));
  await Promise.all([settle(), settle()]);
  assert.equal((await call(owner, 'getParkingSession', { id })).settlement.state, 'SETTLED');
  assert.deepEqual((await service.run(worker, workerPermission, s => s.work(alpha))).map(w => w.type),
    ['collect', 'parking.exit-authorised', 'request-payment', 'escalate']);
  await withScope(pool, parking, async client => {
    const events = await client.query('SELECT envelope FROM outbox_events WHERE business_key=$1', [id]);
    assert.equal(events.rowCount, 1);
    assert.deepEqual(events.rows[0].envelope.data,
      { sessionId: id, obligationId: debt.obligationId, settlement: 'PENDING' });
  });

  // A crossed physical slot has one winner even across distinct tenant locks.
  const contender = { ...owner, ...beta };
  const reserve = { vehicleId: 'car1', slotId: 'slot1', expectedVersion: 1 };
  const race = await Promise.allSettled([owner, contender].map(a => call(a, 'reserveEvSlot', reserve)));
  oneWinner(race);
  const [winner, loser] = race[0].status === 'fulfilled' ? [owner, contender] : [contender, owner];
  const job = actor('mobility-worker', 'worker', { tenant: winner.tenant, campus: winner.campus, resource: winner.resource });
  await reboot();
  assert.deepEqual((await call(loser, 'listEvSlots', { from: iso(now) })).slots.map(row => row.id), ['slot2']);
  const [held] = (await call(winner, 'listEvReservations')).reservations;
  now = Date.parse(held.holdExpiresAt);
  const expiredId = randomUUID();
  await assert.rejects(call(winner, 'confirmEvReservation', { id: held.id, expectedVersion: held.version }, expiredId), /EXPIRED/);
  await reboot();
  await assert.rejects(call(winner, 'confirmEvReservation', { id: held.id, expectedVersion: held.version }, expiredId), /EXPIRED/);
  assert.equal((await service.run(job, workerPermission, s => s.work(job))).filter(w => w.type === 'release-benefit').length, 1);
  assert.deepEqual((await call(loser, 'listEvSlots', { from: iso(now) })).slots.map(row => row.id), ['slot1', 'slot2']);
  await service.run(job, workerPermission, s => s.expireHolds(job));
  const late = () => service.run(job, workerPermission, s => s.applyFunding(job, {
    source: 'EV', id: held.id, obligationId: held.settlement.obligationId, cashPaise: 3000,
    state: 'SETTLED', receiptId: 'late',
  }));
  await late();
  await reboot();
  await late();
  assert.equal((await call(winner, 'getEvReservation', { id: held.id })).state, 'EXPIRED');
  assert.equal((await service.run(job, workerPermission, s => s.work(job))).filter(w => w.type === 'reverse').length, 1);
  assert.equal((await call(loser, 'listMobilityVehicles')).vehicles[0].id, reserve.vehicleId);
  const replacement = await call(loser, 'reserveEvSlot', reserve);
  const evDuty = { ...parking, tenant: loser.tenant };
  const evWorker = { ...worker, tenant: loser.tenant };
  const payment = { id: replacement.id, obligationId: replacement.settlement.obligationId,
    source: 'EV', cashPaise: 3000, state: 'SETTLED', receiptId: 'ev-receipt' } as const;
  await service.run(evWorker, workerPermission, s => s.applyFunding(evWorker, payment));
  const confirmed = await call(loser, 'confirmEvReservation', { id: replacement.id, expectedVersion: 2 });
  assert.equal(confirmed.state, 'CONFIRMED');
  now = start + 4000000;
  meter = { reservationId: replacement.id, slotId: reserve.slotId, tariffId: 'rate', state: 'INTERRUPTED',
    reading: { providerSessionId: 'provider-session', meterId: 'meter', startWh: 3000, latestWh: 4900, asOf: iso(now) } };
  const interruption = await call(evDuty, 'reconcileEvSession', { id: replacement.id, expectedVersion: confirmed.version });
  assert.equal(interruption.state, 'INTERRUPTED');
  await reboot();
  meter.state = 'COMPLETED';
  meter.invoice = { obligationId: payment.obligationId, receiptId: payment.receiptId, invoiceId: 'invoice', amountPaise: 3000 };
  const final = await call(evDuty, 'reconcileEvSession', { id: replacement.id, expectedVersion: interruption.version });
  await reboot();
  assert.equal(final.state, 'COMPLETED');
  assert.deepEqual(await call(loser, 'getEvReservation', { id: replacement.id }), final);
  const cancelled = await call(loser, 'reserveEvSlot', { ...reserve, slotId: 'slot2' });
  assert.equal((await call(loser, 'cancelEvReservation', { id: cancelled.id, expectedVersion: 1 })).state, 'CANCELLED');

  // Compare concurrent, distinct authorities for both one bay and one vehicle.
  const betaParking = { ...parking, ...beta };
  const bayRace = await Promise.allSettled([
    call(parking, 'openParkingSession', entry('car3', 'b3')),
    call(betaParking, 'openParkingSession', entry('car1', 'b3')),
  ]);
  oneWinner(bayRace);
  const vehicleRace = await Promise.allSettled([
    call(parking, 'openParkingSession', entry('car2', 'b2')),
    call(betaParking, 'openParkingSession', entry('car2', 'b1')),
  ]);
  oneWinner(vehicleRace);

  // Verify refusal counters persist across processes. Four distinct wrong
  // attempts plus replay of one wrong attempt still allow the fifth attempt.
  options.inAppPin = () => true;
  const requestId = randomUUID();
  const dropoff = { vehicleId: 'car4', termsAccepted: true };
  const waiting = await call(owner, 'requestValetDropoff', dropoff, requestId);
  await reboot();
  assert.deepEqual(await call(owner, 'requestValetDropoff', dropoff, requestId), waiting);
  assert.deepEqual((await call(valet, 'listValetDropoffs')).dropoffs, [waiting]);
  await assert.rejects(call(owner, 'requestValetDropoff', dropoff), /CONFLICT/);
  await assert.rejects(call(parking, 'openParkingSession', entry('car4', 'b4')), /CONFLICT/);
  const locked = await call(valet, 'openParkingSession', entry('car4', 'b4', 'VALET'));
  const peek = { id: locked.id };
  assert.equal((await call(owner, 'listValetDropoffs')).dropoffs[0].sessionId, locked.id);
  assert.deepEqual((await call(valet, 'listValetDropoffs')).dropoffs, []);
  await assert.rejects(call(owner, 'getValetPin', peek), /FORBIDDEN/);
  await call(owner, 'requestValetReturn', { id: locked.id, expectedVersion: 1 });
  await assert.rejects(call(owner, 'getValetPin', peek), /FORBIDDEN/);
  await assert.rejects(call(valet, 'returnValetVehicle', { ...peek, expectedVersion: 2, pin: '0000' }), /CONFLICT/);
  await assert.rejects(call(incoming, 'markValetReady', { ...peek, expectedVersion: 2 }), /NOT_FOUND/);
  const readyKey = randomUUID();
  const ready = await call(valet, 'markValetReady', { ...peek, expectedVersion: 2 }, readyKey);
  assert.ok(ready.service.mode === 'VALET' && ready.service.custody.readyAt);
  await reboot();
  assert.deepEqual(await call(valet, 'markValetReady', { ...peek, expectedVersion: 2 }, readyKey), ready);
  await assert.rejects(call(valet, 'getValetPin', peek), /FORBIDDEN/);
  await assert.rejects(call({ ...owner, sessionId: 'another' }, 'getValetPin', peek), /FORBIDDEN/);
  await assert.rejects(call({ ...owner, principal: 'other' }, 'getValetPin', peek), /NOT_FOUND/);
  assert.match((await call(owner, 'getValetPin', peek)).pin, /^\d{6}$/);
  assert.deepEqual(await service.run(worker, workerPermission, s => s.pendingPins(alpha)), []);
  await assert.rejects(service.run(worker, workerPermission, s => s.claimValetPin(alpha, locked.id)), /UNKNOWN_OUTCOME/);
  const wrong = { id: locked.id, expectedVersion: ready.version, pin: '0000' };
  const wrongId = randomUUID();
  for (const attempt of [wrongId, wrongId, randomUUID(), randomUUID(), randomUUID()]) {
    await assert.rejects(call(valet, 'returnValetVehicle', wrong, attempt), /FORBIDDEN/);
  }
  await reboot();
  await assert.rejects(call(valet, 'returnValetVehicle', wrong), /FORBIDDEN/);
  await reboot();
  await assert.rejects(call(valet, 'returnValetVehicle', wrong), /RATE_LIMITED/);
  await assert.rejects(call(owner, 'getValetPin', peek), /RATE_LIMITED/);
  assert.deepEqual([...covered].sort(), Object.keys(domain.operations).sort());
  await exerciseGuest(pool, restart);
}

async function exerciseGuest(pool: Pool, restart: () => Promise<Pool>) {
  const tower = { tenant: 'visiting', campus: 'north', resource: 'tower' };
  const origin = { ...tower, visitId: 'visit', memberId: 'member', entitlementId: 'pass' };
  const visit = { ...origin, kind: 'VISITOR' as const, holder: 'guest', version: 1,
    startsAt: iso(start), expiresAt: iso(start + 3600000) };
  const staff = { ...parking, ...tower };
  const custodian = { ...valet, ...tower };
  const active = actor('visitor', visit.holder, { ...tower, resource: visit.memberId });
  const read = 'mobility.resolveOutstandingParking';
  const fund = 'mobility.resolveParkingFunding';
  const pay = 'mobility.resolveActiveParking';
  const visitors = { ...actor('visitors-and-parcels'), ...tower, permissions: [read, fund, workerPermission] };
  const finance = { ...actor('payments-and-finance'), ...tower, permissions: [fund] };
  const identity = { ...actor('identity-and-tenancy'), ...tower, permissions: [pay] };
  const job = { ...worker, ...tower };
  let now = start;
  let access: VisitorAccess | undefined = visit;
  const fixture: Inventory = {
    ...tower, bays: ['guest-bay', 'self-bay'].map(id => ({ id, pool: 'FLEXIBLE', version: 1, level: 'main' })),
    vehicles: ['guest-car', 'self-car'].map(id =>
      ({ id, payer: 'VISITOR', version: 1, owner: visit.holder, plateHint: 'xx', identityHint: 'badge' })),
    evSlots: [], evQuota: 0,
  };
  function connect(current: Pool, seed = false) {
    return createPostgresService({
      inventory: seed ? [fixture] : [], now: () => now, current: () => true, eligible: () => true,
      visitorAccess: () => access, quote: () => ({ feePaise: 5100, benefitPaise: 1100 }),
      identify: (_, proof) => {
        const passageId = proof.method === 'CAMPUS_PASS' ? proof.validationId : proof.observationId;
        return { vehicleId: passageId.slice(passageId.indexOf('-') + 1), visit, expiresAt: visit.expiresAt,
          direction: proof.method === 'CAMPUS_PASS' ? 'IN' : 'OUT', passageId };
      },
    }, { pool: current, key, verify: () => true });
  }
  let service = connect(pool, true);
  const call = <K extends Op>(authority: Authority, operation: K, input: Record<string, unknown>, operationId: string = randomUUID()) =>
    service.dispatch({ domain: 'mobility', operation, authority, tenant: authority.tenant, campus: authority.campus,
      input, correlationId: randomUUID(), operationId }) as Promise<Output<K>>;
  const { id } = await call(custodian, 'openParkingSession', entry('guest-car', 'guest-bay', 'VALET'));
  const binding = { ...origin, guestId: visit.holder, resourceId: id };
  const limited = { ...active, resource: id, grantId: 'limited' };
  const cmd = { id, expectedVersion: 1 };
  const op = randomUUID();
  const requested = await call(active, 'requestValetReturn', cmd, op);
  service = connect(await restart());
  assert.deepEqual(await call(active, 'requestValetReturn', cmd, op), requested);
  assert.equal((await call(active, 'getMobilityOperation', { id: op })).result.state, 'COMMITTED');
  access = { ...visit, visitId: 'another' };
  await assert.rejects(call(active, 'requestValetReturn', cmd, op), /FORBIDDEN/);
  await assert.rejects(call(active, 'getMobilityOperation', { id: op }), /FORBIDDEN/);
  const second = await call(staff, 'openParkingSession', entry('self-car', 'self-bay'));
  now += 1000;
  const { settlement } = await call(staff, 'requestParkingExit', { id: second.id, expectedVersion: 1,
    proof: { method: 'PLATE', observationId: 'out-self-car' } });
  const payer = { ...binding, resourceId: second.id };
  const debt = { ...payer, obligationId: settlement.obligationId };
  assert.equal((await service.run(identity, pay, s => s.resolveActiveParking(payer))).obligationId, settlement.obligationId);
  const query = { ...tower, id: visit.visitId, guestId: visit.holder, memberId: visit.memberId,
    entitlementId: visit.entitlementId, resourceId: id, checkedOutAt: iso(now), kind: 'RETURN' as const };
  const pending = () => service.run(visitors, read, s => s.resolveOutstandingParking(query));
  const proof = await pending();
  access = { ...binding, ...proof };
  assert.deepEqual(await call(limited, 'getParkingSession', { id }), requested);
  await assert.rejects(call(limited, 'getParkingSession', { id: second.id }), /FORBIDDEN/);
  await assert.rejects(call(limited, 'requestValetReturn', cmd, op), /FORBIDDEN/);
  await assert.rejects(call(active, 'getParkingSession', { id }), /FORBIDDEN/);
  await assert.rejects(service.run(visitors, read, s => s.work(tower)), /FORBIDDEN/);
  const { pin } = await service.run(job, workerPermission, s => s.claimValetPin(tower, id));
  await call(custodian, 'returnValetVehicle', { id, expectedVersion: 2, pin });
  await assert.rejects(pending(), /FORBIDDEN/);
  await assert.rejects(call(limited, 'getParkingSession', { id }), /FORBIDDEN/);

  // An earlier checkout cannot be used for a charge opened afterwards.
  const paymentQuery = { ...query, resourceId: second.id, kind: 'PARKING_PAYMENT' as const };
  await assert.rejects(service.run(visitors, read, s => s.resolveOutstandingParking({ ...paymentQuery,
    checkedOutAt: iso(start) })), /FORBIDDEN/);
  await assert.rejects(service.run(visitors, read, s => s.resolveParkingFunding(debt, finance)), /FORBIDDEN/);
  await assert.rejects(service.run(visitors, fund, s => s.resolveParkingFunding(debt)), /FORBIDDEN/);
  await assert.rejects(service.run({ ...finance, campus: 'south' }, fund, s => s.resolveParkingFunding(debt)), /FORBIDDEN/);
  await assert.rejects(service.run(identity, pay, s => s.resolveActiveParking({ ...payer, tenant: 'elsewhere' })), /FORBIDDEN/);
  const source = () => service.run(finance, fund, s => s.resolveParkingFunding(debt));
  assert.equal((await source()).state, 'PENDING');
  const bill = { id: second.id, source: 'PARKING' as const, obligationId: debt.obligationId, cashPaise: 4000 };
  await service.run(job, workerPermission, s => s.applyFunding(tower, { ...bill, state: 'UNPAID' }));
  service = connect(await restart());
  assert.equal((await source()).state, 'UNPAID');
  const paymentGrant = { ...limited, resource: second.id, grantId: 'limited-payment' };
  const outstanding = () => service.run(visitors, read, s => s.resolveOutstandingParking(paymentQuery));
  access = { ...payer, ...await outstanding() };
  assert.equal((await call(paymentGrant, 'getParkingSession', { id: second.id })).settlement.state, 'UNPAID');
  await service.run(job, workerPermission, s => s.applyFunding(tower, { ...bill, state: 'SETTLED', receiptId: 'guest-receipt' }));
  service = connect(await restart());
  await assert.rejects(source(), /FORBIDDEN/);
  await assert.rejects(outstanding(), /FORBIDDEN/);
  await assert.rejects(call(paymentGrant, 'getParkingSession', { id: second.id }), /FORBIDDEN/);
  assert.equal((await call(staff, 'getParkingSession', { id: second.id })).settlement.state, 'SETTLED');
}
