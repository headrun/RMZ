import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority, type Input, type OperationName } from '@rmz/contracts';
import { instantiate } from '../../../../packages/platform-runtime/src/registry.ts';
import { withDatabases } from '../../../../tests/postgres/harness.ts';
import { assigned, grants } from '../../runtime/grants.ts';
import { afterCommerce, beforeCommerce, commerceOptions, seedCommerce } from '../commerce.ts';
import { call } from '../commerce/common.ts';
import { funding } from '../commerce/funding.ts';
import { applyMobilityPayment, applyMobilityUnpaid, mobility, mobilitySource } from './mobility.ts';

const payment = 'payments-and-finance';
const names = ['mobility', payment, 'food-ordering', 'runner-delivery', 'events', 'bookings'] as const;
function actor(role: 'parking' | 'valet' | 'employee', shiftId?: string) {
  const portal = role === 'employee' ? 'customer' : 'parking-valet';
  const session = { portal, expiresAtMs: Date.now() + 600_000, mfaVerified: true, sessionId: randomUUID() };
  const member = grants(session).find(row => row.authority.role === role && row.authority.resource === 'parking-a' &&
    (!shiftId || shiftId === row.authority.shiftId));
  assert(member);
  return member.authority;
}

test('Pilot parking, valet and EV share verified S08 receipts across isolated writer restarts', async clock => {
  // Stay inside a single active window, including when CI starts near an hour boundary.
  clock.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-05T03:40:00Z') });
  await withDatabases([...names], async clusters => {
    const keys = new Map(names.map(name => [name, randomBytes(32)]));
    const db = (name: typeof names[number]) => ({ pool: clusters[name].pool, key: keys.get(name)! });
    const parking = actor('parking'), valet = actor('valet', 'shift-valet'), incoming = actor('valet', 'shift-valet-b');
    const owner = actor('employee'), other = actor('employee');
    const live = [parking, valet, incoming, owner, other];
    const current = (candidate: Authority) => live.some(item => isDeepStrictEqual(candidate, item));
    const verify = (candidate: Authority, permission: string) => current(candidate) && candidate.permissions.includes(permission);
    const context = { current, assigned };
    const connect = async () => {
      const options = { ...commerceOptions(context), mobility: mobility(context) };
      await seedCommerce(options, {
        mobility: db('mobility'), [payment]: db(payment), 'food-ordering': db('food-ordering'),
        'runner-delivery': db('runner-delivery'), bookings: db('bookings'), events: db('events'),
      });
      const services = {
        mobility: await instantiate('mobility', options.mobility, { ...db('mobility'), verify }),
        [payment]: await instantiate(payment, options[payment], { ...db(payment), verify }),
      };
      async function send<K extends OperationName>(user: Authority, operation: K, input: Input<K>, key: string = randomUUID()) {
        clock.mock.timers.tick(1_000);
        const { method, permission } = operations[operation];
        if (current(user) && user.permissions.includes(permission)) await beforeCommerce(options, user, operation, input);
        const service = permission.startsWith('mobility.') ? services.mobility : services[payment];
        const result = await call(service, user, operation, input, key);
        if (method === 'POST') await afterCommerce(options, user, operation, result, key, input);
        return result;
      }
      return { send, policy: options.mobility };
    };
    let { send, policy } = await connect();
    async function restart() {
      await clusters.mobility.restart();
      await clusters[payment].restart();
      ({ send, policy } = await connect());
    }

    // The entry scan is independent of the owner's consent and the return proof.
    const vehicleId = 'vehicle-a';
    const drop = { vehicleId, termsAccepted: true as const };
    const dropKey = randomUUID();
    const requested = await send(owner, 'requestValetDropoff', drop, dropKey);
    assert.deepEqual((await send(valet, 'listValetDropoffs', {})).dropoffs, [requested]);
    const proof = { method: 'PLATE' as const, observationId: 'entry-a-' + requested.id };
    const entry = { proof, vehicleId, mode: 'VALET' as const, bayId: 'bay-a' };
    await assert.rejects(send(valet, 'openParkingSession', {
      ...entry, proof: { ...proof, observationId: 'entry-a-' + randomUUID() },
    }), /FORBIDDEN/);
    const ticket = await send(valet, 'openParkingSession', entry);
    const { id } = ticket;
    assert.equal((await send(owner, 'getParkingAvailability', {})).flexibleUsed, 1);
    assert.equal((await send(owner, 'listValetDropoffs', {})).dropoffs[0].sessionId, id);
    await assert.rejects(send(owner, 'getValetPin', { id }), /FORBIDDEN/);
    const retrieval = await send(owner, 'requestValetReturn', { id, expectedVersion: ticket.version });
    await restart();
    assert.deepEqual(await send(owner, 'requestValetDropoff', drop, dropKey), requested);
    assert.equal((await send(valet, 'listValetRequests', {})).requests[0].id, id);
    await assert.rejects(send(owner, 'getValetPin', { id }), /FORBIDDEN/);
    const offer = { id, expectedVersion: retrieval.version, assignmentId: 'shift-valet-b' };
    await assert.rejects(send(valet, 'offerValetCustody', { ...offer, assignmentId: 'another' }), /FORBIDDEN/);
    const handover = await send(valet, 'offerValetCustody', offer);
    assert.ok(handover.service.mode === 'VALET' && handover.service.custody.handoverId);
    await assert.rejects(send(valet, 'markValetReady', { id, expectedVersion: handover.version }), /FORBIDDEN/);
    const transferred = await send(incoming, 'acceptValetCustody', {
      id, expectedVersion: handover.version, handoverId: handover.service.custody.handoverId,
    });
    await assert.rejects(send(valet, 'getParkingSession', { id }), /NOT_FOUND/);
    const ready = await send(incoming, 'markValetReady', { id, expectedVersion: transferred.version });
    assert.ok(ready.service.mode === 'VALET' && ready.service.custody.readyAt);
    const { pin } = await send(owner, 'getValetPin', { id });
    for (const wrong of [valet, incoming, parking, other, { ...owner, principal: 'another' }, { ...owner, grantVersion: 2 }]) {
      await assert.rejects(send(wrong, 'getValetPin', { id }), /FORBIDDEN/);
    }
    const back = { id, expectedVersion: ready.version, pin };
    await assert.rejects(send(incoming, 'returnValetVehicle', { ...back, pin: '0000' }), /FORBIDDEN/);
    const returned = await send(incoming, 'returnValetVehicle', back);
    await assert.rejects(send(owner, 'getValetPin', { id }), /FORBIDDEN/);
    const departure = {
      id, expectedVersion: returned.version, proof: { method: 'FASTAG' as const, observationId: 'exit-a-' + id },
    };
    const exitKey = randomUUID();
    const pending = await send(parking, 'requestParkingExit', departure, exitKey);
    const paid = await send(owner, 'getParkingSession', { id });
    assert.equal(paid.state, 'EXITED');
    assert.ok(paid.exitedAt && Date.parse(paid.exitedAt) >= Date.parse(paid.enteredAt));
    assert.equal(paid.settlement.state, 'SETTLED');
    assert.equal(paid.settlement.feePaise, 8000);
    const receipt = await send(owner, 'getPaymentIntent', { id: paid.settlement.obligationId });
    assert.equal(receipt.receiptId, paid.settlement.receiptId);
    assert.equal(receipt.latestAttempt?.method, 'FASTAG');
    assert.deepEqual(await send(parking, 'requestParkingExit', departure, exitKey), pending);
    assert.deepEqual(await send(owner, 'getParkingSession', { id }), paid);
    assert.equal((await send(owner, 'getParkingAvailability', {})).flexibleUsed, 0);
    const repeat = await send(parking, 'openParkingSession', {
      ...entry, mode: 'SELF', proof: { method: 'PLATE', observationId: 'entry-a-' + id },
    });
    assert.notEqual(repeat.id, id);

    // A timeout cannot settle the charge. Only an explicit release, then a
    // verified non-payment, makes the original obligation collectible again.
    const delayed = await send(parking, 'openParkingSession', {
      vehicleId: 'vehicle-b', bayId: 'bay-b', mode: 'SELF', proof: { method: 'FASTAG', observationId: 'entry-b' },
    });
    const hold = await send(parking, 'requestParkingExit', {
      id: delayed.id, expectedVersion: delayed.version, proof: { method: 'PLATE', observationId: 'exit-b' },
    });
    const due = { id: hold.settlement.obligationId };
    const uncertain = await send(owner, 'getPaymentIntent', due);
    assert.equal(uncertain.status, 'PENDING');
    await assert.rejects(applyMobilityUnpaid(parking, uncertain, policy, db('mobility')), /FORBIDDEN/);
    await send(parking, 'releaseParking', { id: delayed.id, expectedVersion: hold.version, reason: 'PROVIDER_TIMEOUT' });
    await restart();
    const debt = await send(owner, 'getParkingSession', { id: delayed.id });
    assert.equal(debt.state, 'EXITED');
    assert.equal(debt.settlement.state, 'REQUESTED');
    assert.equal(debt.settlement.obligationId, due.id);
    const retry = await send(owner, 'getPaymentIntent', due);
    assert.equal(retry.latestAttempt?.status, 'FAILED');
    await send(owner, 'startPaymentAttempt', { ...due, expectedVersion: retry.version, method: 'CARD' });
    const recovered = await send(owner, 'getPaymentIntent', due);
    assert.equal(recovered.status, 'COMMITTED');
    const closed = await send(owner, 'getParkingSession', { id: delayed.id });
    assert.equal(closed.settlement.state, 'SETTLED');
    assert.equal(closed.settlement.receiptId, recovered.receiptId);
    assert.equal(closed.exitedAt, debt.exitedAt);

    const slots = (await send(owner, 'listEvSlots', { from: new Date().toISOString() })).slots;
    assert.deepEqual(new Set(slots.map(row => row.connector)), new Set(['Type-2', 'CCS2']));
    const minutes = (row: typeof slots[number]) => (Date.parse(row.endsAt) - Date.parse(row.startsAt)) / 60_000;
    assert.deepEqual(new Set(slots.map(minutes)), new Set([30, 60, 90]));
    for (const row of slots) {
      assert.equal(row.feePaise, (row.powerKw === 50 ? 5000 : 3000) * minutes(row) / 60);
      assert.equal(row.ratePaisePerKwh, row.powerKw === 50 ? 2500 : 1800);
    }
    const slot = slots.find(row => row.connector === 'CCS2' && minutes(row) === 60 && Date.parse(row.startsAt) <= Date.now());
    assert(slot && slot.powerKw === 50 && slot.feePaise === 5000);
    const reserve = { vehicleId, slotId: slot.id, expectedVersion: slot.version };
    const held = await send(owner, 'reserveEvSlot', reserve);
    assert.equal(held.billing, 'PREPAID');
    assert.equal(held.slot?.id, slot.id);
    await assert.rejects(send(owner, 'reserveEvSlot', { ...reserve, vehicleId: 'vehicle-c' }), /CONFLICT/);
    await assert.rejects(send(owner, 'confirmEvReservation', { id: held.id, expectedVersion: held.version }), /CONFLICT/);
    for (const wrong of [parking, valet, { ...owner, resource: 'outlet-a' }, { ...owner, grantId: 'foreign' }]) {
      await assert.rejects(mobilitySource(wrong, 'EV', held.id, policy, db('mobility')), /FORBIDDEN/);
    }
    async function payEv(sourceId: string) {
      const intent = await send(owner, 'createPaymentIntent', { sourceType: 'EV', sourceId });
      await send(owner, 'startPaymentAttempt', { id: intent.obligationId, expectedVersion: intent.version, method: 'CARD' });
      const settled = await send(owner, 'getPaymentIntent', { id: intent.obligationId });
      assert.equal(settled.status, 'COMMITTED');
      return settled;
    }
    const settlement = await payEv(held.id);
    assert.equal(settlement.obligationId, held.settlement.obligationId);
    const evidence = await funding(db(payment)).notice(settlement, owner.resource);
    await assert.rejects(applyMobilityPayment(owner, settlement, { ...evidence, subject: 'wrong' },
      policy, db('mobility')), /FORBIDDEN/);
    const ev = { id: held.id };
    const funded = await send(owner, 'getEvReservation', ev);
    assert.equal(funded.settlement.state, 'SETTLED');
    assert.equal(funded.settlement.receiptId, settlement.receiptId);
    const confirmed = await send(owner, 'confirmEvReservation', { ...ev, expectedVersion: funded.version });
    const start = { ...ev, expectedVersion: confirmed.version, action: 'START' as const };
    const startKey = randomUUID();
    const charging = await send(owner, 'reconcileEvSession', start, startKey);
    assert.equal(charging.state, 'CHARGING');
    await restart();
    assert.deepEqual(await send(owner, 'reconcileEvSession', start, startKey), charging);
    assert.equal((await send(parking, 'listEvReservations', {})).reservations[0].id, held.id);
    const sample = await send(parking, 'reconcileEvSession', { ...ev, expectedVersion: charging.version, action: 'READ' });
    assert.ok(sample.reading && sample.reading.latestWh > sample.reading.startWh);
    const interrupted = await send(parking, 'reconcileEvSession', { ...ev, expectedVersion: sample.version, action: 'INTERRUPT' });
    assert.equal(interrupted.state, 'INTERRUPTED');
    await assert.rejects(send(owner, 'reconcileEvSession', {
      ...ev, expectedVersion: interrupted.version, action: 'READ',
    }), /CONFLICT/);
    const resumed = await send(owner, 'reconcileEvSession', { ...ev, expectedVersion: interrupted.version, action: 'RESUME' });
    assert.equal(interrupted.reading?.latestWh, resumed.reading?.latestWh);
    const completed = await send(owner, 'reconcileEvSession', { ...ev, expectedVersion: resumed.version, action: 'STOP' });
    assert.equal(completed.state, 'COMPLETED');
    assert.equal(completed.reading?.providerSessionId, sample.reading.providerSessionId);
    assert.deepEqual(completed.settlement, funded.settlement);
    const future = slots.find(row => Date.parse(row.startsAt) > Date.now() + 3_600_000);
    assert(future);
    const later = await send(owner, 'reserveEvSlot', { ...reserve, slotId: future.id });
    await payEv(later.id);
    const refreshed = await send(owner, 'getEvReservation', { id: later.id });
    await send(owner, 'cancelEvReservation', { id: later.id, expectedVersion: refreshed.version });
    const cancelled = await send(owner, 'getEvReservation', { id: later.id });
    assert.equal(cancelled.state, 'CANCELLED');
    assert.equal(cancelled.settlement.state, 'REVERSED');

    async function beginMetered(duration: number, car: string) {
      const window = slots.find(row => row.connector === 'Type-2' && minutes(row) === duration &&
        Date.parse(row.startsAt) <= Date.now() && Date.now() < Date.parse(row.endsAt));
      assert(window);
      const booked = await send(owner, 'reserveEvSlot', {
        slotId: window.id, vehicleId: car, expectedVersion: window.version, billing: 'METERED',
      });
      assert.equal(booked.billing, 'METERED');
      assert.equal(booked.settlement.state, 'UNPRICED');
      assert.deepEqual(booked.slot, window);
      const verifyId = { id: booked.id };
      assert.deepEqual(await send(owner, 'getEvReservation', verifyId), booked);
      await assert.rejects(send(owner, 'createPaymentIntent', { sourceType: 'EV', sourceId: booked.id }), /EXPIRED/);
      const active = await send(owner, 'confirmEvReservation', { ...verifyId, expectedVersion: booked.version });
      assert.equal(active.settlement.state, 'UNPRICED');
      const connected = await send(parking, 'reconcileEvSession', {
        ...verifyId, expectedVersion: active.version, action: 'START',
      });
      assert.equal(connected.reading?.runningPaise, 0);
      assert.equal(connected.settlement.obligationId, booked.settlement.obligationId);
      return connected;
    }

    const metered = await beginMetered(30, 'vehicle-c');
    const vehicle = { id: metered.id };
    const progress = await send(owner, 'reconcileEvSession', {
      ...vehicle, expectedVersion: metered.version, action: 'READ',
    });
    assert.equal(progress.reading?.runningPaise, 221);
    assert.equal(progress.settlement.state, 'UNPRICED');
    const checkout = { sourceType: 'EV' as const, sourceId: vehicle.id };
    await assert.rejects(send(owner, 'createPaymentIntent', checkout), /EXPIRED/);
    const stop = { ...vehicle, expectedVersion: progress.version, action: 'STOP' as const };
    const stopKey = randomUUID();
    const finished = await send(owner, 'reconcileEvSession', stop, stopKey);
    assert.equal(finished.state, 'COMPLETED');
    assert.equal(finished.reading?.runningPaise, 443);
    const obligationId = metered.settlement.obligationId;
    assert.deepEqual(finished.settlement, { obligationId, state: 'PENDING', feePaise: 443, benefitPaise: 0, cashPaise: 443 });
    await restart();
    assert.deepEqual(await send(owner, 'reconcileEvSession', stop, stopKey), finished);
    const source = await mobilitySource(owner, 'EV', vehicle.id, policy, db('mobility'));
    assert.equal(source.expiresAt, undefined);
    assert.equal(source.evMeter?.latestWh, 10_246);
    assert.equal(source.evMeter?.ratePaisePerKwh, 1800);
    const open = await send(owner, 'createPaymentIntent', checkout);
    assert.equal(open.obligationId, obligationId);
    assert.equal(open.grossPaise, 443);
    const attempt = { id: obligationId, method: 'CARD' as const, expectedVersion: open.version };
    const attemptKey = randomUUID();
    const pendingAttempt = await send(owner, 'startPaymentAttempt', attempt, attemptKey);
    await restart();
    assert.deepEqual(await send(owner, 'startPaymentAttempt', attempt, attemptKey), pendingAttempt);
    const settled = await send(owner, 'getPaymentIntent', { id: obligationId });
    assert.equal(settled.status, 'COMMITTED');
    assert.equal(settled.latestAttempt?.amountPaise, 443);
    assert.ok(settled.receiptId);
    const delivered = await send(owner, 'getEvReservation', vehicle);
    assert.equal(delivered.settlement.state, 'SETTLED');
    assert.equal(delivered.settlement.receiptId, settled.receiptId);
    assert.equal(delivered.version, finished.version + 1);
    assert.deepEqual(delivered.reading, finished.reading);
    const verified = await funding(db(payment)).notice(settled, owner.resource);
    await applyMobilityPayment(owner, settled, verified, policy, db('mobility'));
    await assert.rejects(applyMobilityPayment(owner, { ...settled, cashDuePaise: 1 }, verified, policy, db('mobility')),
      /FORBIDDEN/);
    assert.deepEqual(await send(owner, 'getEvReservation', vehicle), delivered);
    assert.deepEqual((await mobilitySource(owner, 'EV', vehicle.id, policy, db('mobility'))).evMeter, source.evMeter);
    assert.equal((await send(owner, 'createPaymentIntent', checkout)).receiptId, settled.receiptId);

    // The trusted test meter reports a disconnected vehicle with zero energy.
    // S08 still has to issue a receipt, without starting a payment attempt.
    const idle = await beginMetered(90, 'vehicle-d');
    const control = policy.control!;
    policy.control = (...args) => {
      const report = control(...args);
      if (report?.invoice && report.reservationId === idle.id) {
        report.reading.latestWh = report.reading.startWh;
        report.invoice.amountPaise = 0;
      }
      return report;
    };
    const idleEnd = await send(parking, 'reconcileEvSession', { id: idle.id, expectedVersion: idle.version, action: 'STOP' });
    policy.control = control;
    assert.equal(idleEnd.settlement.state, 'PENDING');
    assert.equal(idleEnd.reading?.runningPaise, 0);
    const zero = await send(owner, 'createPaymentIntent', { sourceType: 'EV', sourceId: idle.id });
    assert.equal(zero.obligationId, idle.settlement.obligationId);
    assert.equal(zero.grossPaise, 0);
    assert.equal(zero.latestAttempt, undefined);
    assert.ok(zero.receiptId);
    const noUsage = await send(owner, 'getEvReservation', { id: idle.id });
    assert.equal(noUsage.settlement.state, 'SETTLED');
    assert.equal(noUsage.settlement.receiptId, zero.receiptId);
    live.splice(live.indexOf(owner), 1);
    await assert.rejects(send(owner, 'reconcileEvSession', start, startKey), /FORBIDDEN/);
  });
});
