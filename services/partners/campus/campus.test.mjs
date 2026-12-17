import test from 'node:test';
import assert from 'node:assert/strict';
import { createCampusSimulator } from './index.mjs';

const scope = { campusId: 'north', tenantId: 'alpha' };
const event = (sequence, fields) => ({ ...scope, eventId: 'event-' + sequence, sequence, ...fields });
const slot = { chargerId: 'charger-1', slotId: 'morning', amountPaise: 15000, available: true };
const booking = { slotId: slot.slotId, reservationId: 'r1' };
function fixture() {
  const simulator = createCampusSimulator({ campuses: [
    { campusId: 'north', slots: [slot, { ...slot, slotId: 'evening', available: false }], bays: [
      { bayId: 'A', tenantId: 'alpha', kind: 'fixed', vehicleId: 'car1' },
      { bayId: 'B', tenantId: 'alpha', kind: 'flexible' },
      { bayId: 'C', tenantId: 'beta', kind: 'flexible' },
    ] },
    { campusId: 'south', slots: [slot] },
  ] });
  return {
    ...simulator.scope(scope),
    beta: simulator.scope({ ...scope, tenantId: 'beta' }),
    south: simulator.scope({ ...scope, campusId: 'south' }),
  };
}

function capture(bill, changes = {}) {
  const { campusId, tenantId, orderId, razorpayOrderId, currency, amountPaise } = bill;
  return { campusId, tenantId, orderId, razorpayOrderId, currency, amountPaise, eventId: 'payment-1',
    paymentId: 'p1', captured: true, status: 'captured', amountRefundedPaise: 0, ...changes };
}

test('pass lifecycle is scoped and terminal, including revocation before issuance', () => {
  const { access, beta, south } = fixture();
  for (const kind of ['employee', 'visitor', 'cab', 'delivery']) {
    const pass = { passId: 'pass-' + kind, kind };
    assert.equal(access.issue(pass), 'active');
    assert.equal(access.issue(pass), 'active');
    assert.equal(beta.access.status(pass.passId), 'unknown');
    assert.equal(south.access.status(pass.passId), 'unknown');
    assert.equal(access.revoke(pass.passId), 'revoked');
    assert.equal(access.revoke(pass.passId), 'revoked');
    assert.throws(() => access.issue(pass), /conflict/);
  }
  access.revoke('late');
  assert.throws(() => access.issue({ passId: 'late', kind: 'visitor' }), /conflict/);
});

test('entry history retains delayed observations in sequence without restoring access', () => {
  const { access, beta, south } = fixture();
  access.issue({ passId: 'p', kind: 'employee' });
  const entries = ['rotating_qr', 'nfc', 'apple_wallet', 'google_wallet'].map((format, i) =>
    event(i + 1, { passId: 'p', format, checkpoint: i % 2 ? 'turnstile' : 'gate' }));
  assert.throws(() => beta.access.syncEntry(entries[0]), /Scope mismatch/);
  assert.throws(() => south.access.syncEntry(entries[0]), /Scope mismatch/);
  for (const e of entries.slice(1)) assert.equal(access.syncEntry(e), 'applied');
  access.revoke('p');
  assert.equal(access.syncEntry(entries[0]), 'applied');
  assert.equal(access.syncEntry(entries[0]), 'duplicate');
  assert.throws(() => access.syncEntry({ ...entries[0], format: 'nfc' }), /conflict/);
  assert.throws(() => access.syncEntry({ ...entries[0], eventId: 'reuse' }), /sequence conflict/);
  assert.deepEqual(access.entries('p').map(e => e.sequence), [1, 2, 3, 4]);
  assert.equal(access.entries('p')[0].review, true);
  assert.equal(access.status('p'), 'revoked');
});

test('self parking uses the scoped pass, collects one bill and permits safe redelivery after gaps', () => {
  const { access, parking, beta } = fixture();
  const session = { method: 'pass', sessionId: 'park', passId: 'p' };
  const start = event(1, { ...session, type: 'entered', vehicleId: 'car1' });
  const exit = event(3, { ...session, type: 'exited', amountPaise: 5000, payer: 'host' });
  assert.throws(() => parking.sync({ ...start, type: 'other' }), /Unknown parking event/);
  assert.throws(() => parking.sync(start), /Inactive pass/);
  access.issue({ passId: 'p', kind: 'visitor' });
  assert.throws(() => beta.parking.sync(start), /Scope mismatch/);
  parking.sync(start);
  assert.throws(() => parking.sync(exit), /sequence/);
  assert.equal(parking.bill('park'), null);
  parking.sync(event(2, { sessionId: 'park', type: 'parked', bayId: 'A' }));
  access.issue({ passId: 'other', kind: 'visitor' });
  assert.throws(() => parking.sync({ ...exit, passId: 'other' }), /Pass mismatch/);
  assert.throws(() => parking.sync({ ...exit, amountPaise: -1 }), /Invalid amount/);
  assert.equal(parking.bays()[0].available, false);
  parking.sync(exit);
  assert.equal(parking.sync(exit), 'duplicate');
  assert.throws(() => parking.sync({ ...exit, eventId: 'again' }), /sequence/);
  assert.equal(parking.bays()[0].available, true);
  assert.equal(parking.bill('park').payer, 'host');
  assert.equal(beta.parking.bill('park'), null);
  const bill = parking.bindOrder('park', 'order-p');
  assert.equal(bill.amountPaise, 5000);
  assert.equal(parking.reconcile(capture(bill)).status, 'paid');
  assert.equal(parking.reconcile(capture(bill)).status, 'paid');
});

test('fixed and flexible inventory prevents foreign, unassigned and concurrent bay claims', () => {
  const { parking, beta } = fixture();
  assert.deepEqual(beta.parking.bays().map(b => b.bayId), ['C']);
  const sessionId = 'first';
  parking.sync(event(1, { sessionId, type: 'entered', method: 'fastag', vehicleId: 'car2' }));
  const park = event(2, { sessionId, type: 'parked', bayId: 'B' });
  assert.throws(() => parking.sync({ ...park, bayId: 'C' }), /unavailable/);
  assert.throws(() => parking.sync({ ...park, bayId: 'A' }), /Fixed bay/);
  parking.sync(park);
  parking.sync(event(1, { sessionId: 'second', eventId: 's1', type: 'entered', method: 'plate', vehicleId: 'car3' }));
  const second = { ...park, sessionId: 'second', eventId: 's2' };
  assert.throws(() => parking.sync(second), /unavailable/);
  parking.sync(event(3, { sessionId, type: 'exited', method: 'plate', amountPaise: 0, payer: 'visitor' }));
  assert.equal(parking.bill(sessionId).status, 'no_fee');
  assert.throws(() => parking.bindOrder(sessionId, 'free'), /No payable bill/);
  assert.equal(parking.sync(second), 'applied');
});

test('valet requires a return request and a verified handover before one fee is recorded', () => {
  const { parking } = fixture();
  const sessionId = 'valet';
  parking.sync(event(1, { sessionId, type: 'dropped', vehicleId: 'car1' }));
  parking.sync(event(2, { sessionId, type: 'parked', bayId: 'B' }));
  const returned = event(4, { sessionId, type: 'returned', payer: 'employee', amountPaise: 500, pinVerified: true });
  assert.throws(() => parking.sync({ ...returned, sequence: 3 }), /Unverified/);
  parking.sync(event(3, { sessionId, type: 'return_requested' }));
  assert.throws(() => parking.sync({ ...returned, pinVerified: false }), /Unverified/);
  assert.equal(parking.bill(sessionId), null);
  parking.sync(returned);
  assert.equal(parking.sync(returned), 'duplicate');
  assert.equal(parking.session(sessionId).state, 'returned');
  assert.equal(parking.bill(sessionId).amountPaise, 500);
  assert.equal(parking.bays()[1].available, true);
});

test('campus-wide EV contention allows one reservation, with no cross-tenant details', async () => {
  const { ev, beta, south } = fixture();
  assert.throws(() => ev.reserve({ ...booking, slotId: 'evening' }), /unavailable/);
  const outcomes = await Promise.allSettled([ev, beta.ev].map(async provider => provider.reserve(booking)));
  assert.deepEqual(outcomes.map(o => o.status), ['fulfilled', 'rejected']);
  assert.deepEqual(ev.reserve(booking), outcomes[0].value);
  assert.throws(() => ev.reserve({ ...booking, slotId: 'evening' }), /conflict/);
  assert.equal(beta.ev.reservation('r1'), null);
  assert.deepEqual(beta.ev.availability()[0], { ...slot, available: false });
  assert.equal(south.ev.reserve(booking).state, 'reserved');
  assert.notEqual(ev.bill('r1').orderId, south.ev.bill('r1').orderId);
});

test('payment references are bound to one order and scope, failures cannot undo capture', () => {
  const { ev, south } = fixture();
  ev.reserve(booking);
  south.ev.reserve(booking);
  const bill = ev.bindOrder('r1', 'order-1');
  assert.throws(() => south.ev.bindOrder('r1', 'order-1'), /Order conflict/);
  const other = south.ev.bindOrder('r1', 'order-2');
  assert.throws(() => ev.reconcile(capture(other)), /Scope mismatch/);
  assert.throws(() => ev.reconcile(capture(bill, { razorpayOrderId: 'wrong' })), /Unmatched/);
  for (const status of ['created', 'authorized']) {
    assert.equal(ev.reconcile(capture(bill, { eventId: status, status, captured: false })).status, 'pending');
  }
  const failed = capture(bill, { eventId: 'failed', paymentId: 'p0', status: 'failed', captured: false });
  assert.equal(ev.reconcile(failed).status, 'failed');
  assert.equal(ev.reconcile(capture(bill)).status, 'paid');
  assert.throws(() => south.ev.reconcile(capture(other)), /Payment conflict/);
  assert.equal(ev.reconcile({ ...failed, eventId: 'late' }).status, 'paid');
  assert.throws(() => ev.reconcile(capture(bill, { amountPaise: 1 })), /event conflict/);
  assert.equal(ev.reconcile(capture(bill, { eventId: 'refund', amountRefundedPaise: 100 })).status, 'review');
  assert.equal(ev.reconcile(capture(bill)).status, 'review');
});

test('currency, amount, capture proof, refunds and duplicate captures require review', () => {
  for (const changes of [{ currency: 'USD' }, { amountPaise: 500 }, { captured: false },
    { amountRefundedPaise: 1 }, { paymentId: 'second' }]) {
    const { ev } = fixture();
    ev.reserve(booking);
    const bill = ev.bindOrder('r1', 'order-1');
    if (changes.paymentId) ev.reconcile(capture(bill));
    const update = capture(bill, { ...changes, eventId: 'different' });
    assert.equal(ev.reconcile(update).status, 'review');
    assert.equal(ev.reconcile(capture(bill, { eventId: 'stale' })).status, 'review');
  }
});

test('wayfinding uses only visible endpoints and intermediate stops across buildings and floors', () => {
  const place = (destinationId, buildingId, floorId, visitors, tenantId) =>
    ({ destinationId, buildingId, floorId, visitors, tenantId });
  const campus = { campusId: 'north', places: [
    place('lobby', 'A', 'G', true), place('private', 'A', '1', false, 'alpha'),
    place('walk', 'B', 'G', true), place('lift', 'B', '2', true), place('outlet', 'B', '2', true),
  ], links: [['lobby', 'private'], ['private', 'outlet'], ['lobby', 'walk'],
    ['walk', 'lobby'], ['walk', 'lift'], ['lift', 'outlet']] };
  const simulator = createCampusSimulator({ campuses: [campus, { campusId: 'south' }] });
  const { maps } = simulator.scope(scope);
  const beta = simulator.scope({ ...scope, tenantId: 'beta' }).maps;
  const req = { from: 'lobby', to: 'outlet', actor: 'employee' };
  const publicPath = ['lobby', 'walk', 'lift', 'outlet'];
  const ids = path => path.map(p => p.destinationId);
  assert.deepEqual(ids(maps.route(req)), ['lobby', 'private', 'outlet']);
  assert.deepEqual(ids(beta.route(req)), publicPath);
  assert.deepEqual(ids(maps.route({ ...req, actor: 'visitor' })), publicPath);
  assert.equal(maps.route({ ...req, to: 'private', actor: 'visitor' }), null);
  assert.equal(maps.route({ ...req, from: 'outlet', to: 'lobby' }), null);
  assert.equal(simulator.scope({ ...scope, campusId: 'south' }).maps.route(req), null);
  assert.deepEqual(ids(maps.destinations('visitor')), publicPath);
  assert.throws(() => maps.destinations('other'), /audience/);
  assert.throws(() => simulator.scope({ ...scope, campusId: 'unknown' }), /Unknown campus/);
  assert.throws(() => createCampusSimulator({ campuses: [campus, campus] }), /Duplicate/);
  assert.throws(() => createCampusSimulator({ campuses: [{ ...campus, links: [['lobby', 'missing']] }] }),
    /Unknown route endpoint/);
});
