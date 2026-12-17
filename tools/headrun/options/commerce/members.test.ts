import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority, type Input, type OperationName } from '@rmz/contracts';
import { instantiate } from '../../../../packages/platform-runtime/src/registry.ts';
import { withDatabases } from '../../../../tests/postgres/harness.ts';
import { assigned, assignmentMatches, dutyAssignment, employeeAssignments, grants } from '../../runtime/grants.ts';
import type { FixtureContext } from '../../runtime/types.ts';
import { staffSlots } from '../../staff/contracts.ts';
import type { PilotVisit } from '../../visits/index.ts';
import { afterCommerce, beforeCommerce, commerceOptions, seedCommerce } from '../commerce.ts';
import { site } from '../operations/site.ts';
import { pilotOffers, tenantOffers } from './benefits.ts';
import { call, desk, iso, outlet, tower } from './common.ts';
import { foodOptions } from './food.ts';
import { funding } from './funding.ts';

const services = ['food-ordering', 'runner-delivery', 'bookings', 'events', 'payments-and-finance'] as const;
type Domain = typeof services[number];
const forbidden = { code: 'FORBIDDEN' };

function member(pilot = false) {
  const sessionId = randomUUID();
  const rows = employeeAssignments(pilot ? undefined : {
    ...site, principal: randomUUID(), employmentId: randomUUID(), grantId: randomUUID(),
    grantVersion: 2, level: 2, grantStartsAtMs: Date.now() - 1000,
  });
  const session = rows.map(grant => ({ ...grant, sessionId }));
  return { rows, session, account: session[0], buyer: session.find(a => a.resource === outlet)!,
    booker: session.find(a => a.resource === tower.resource)! };
}

test('Food eligibility keeps the authenticated linked visitor and refuses a changed owner or session', async () => {
  const grantStartsAtMs = Date.now() - 1_000, grantEndsAtMs = Date.now() + 600_000;
  const guestId = 'guest-001', memberId = randomUUID(), visitId = randomUUID(), entitlementId = randomUUID();
  const visitor: PilotVisit = {
    guestId, memberId, visitId, entitlementId, invitationId: memberId, towerId: desk, state: 'ARRIVED', version: 2,
    grantStartsAtMs, grantEndsAtMs, eligibilityVersion: 1, eligibilityExpiresAtMs: grantEndsAtMs,
    campusLabel: 'Pilot', destinationLabel: 'Lobby', staffedContact: 'Reception',
    services: ['FOOD', 'FOOD_PAYMENT'], outletIds: [outlet],
    route: { fromLocationId: 'lift-a', toLocationId: 'lobby-a', stepFree: true, mapVersion: 1 },
  };
  const [{ authority }] = grants({ portal: 'visitor', principal: guestId, role: 'visitor', sessionId: randomUUID(),
    expiresAtMs: grantEndsAtMs, mfaVerified: false, guestLink: { ...site, guestId, memberId, visitId, entitlementId,
      hostId: randomUUID(), grantId: randomUUID(), grantVersion: 1, memberVersion: 1, meetingPlaceId: 'lobby-a',
      start: grantStartsAtMs, end: grantEndsAtMs } }, visitor);
  const ctx: FixtureContext = { assigned, visitor, sessionExpiresAtMs: grantEndsAtMs,
    visitorAuthority: () => authority, current: actor => isDeepStrictEqual(actor, authority) };
  const { eligible } = foodOptions(ctx, () => { throw new Error('Unexpected funding'); }, () => ({
    ...visitor, authority, kind: 'VISIT', grantActive: true, sessionActive: true, sessionExpiresAtMs: grantEndsAtMs,
  }))['food-ordering'];
  const ref = { ...site, outletId: outlet, orderId: randomUUID() };
  const owner = { ...authority, memberId, visitId, entitlementId, towerId: desk, eligibilityVersion: 1,
    startsAt: iso(grantStartsAtMs), expiresAt: iso(grantEndsAtMs) };
  assert.equal(await eligible?.(ref, owner), true);
  for (const change of [{ principal: 'pilot-visitor' }, { sessionId: randomUUID() }, { memberId: randomUUID() },
    { entitlementId: randomUUID() }, { grantVersion: 1 }]) {
    assert.equal(await eligible?.(ref, { ...owner, ...change }), false);
  }
  assert.equal(await eligible?.(ref, owner, desk), false);
  ctx.visitorAuthority = () => undefined;
  assert.equal(await eligible?.(ref, owner), false);
});

test('Rostered employees retain separate orders, vouchers, points, bookings and event tickets across restart', async () => {
  await withDatabases([...services], async clusters => {
    const keys = new Map(services.map(name => [name, randomBytes(32)]));
    const database = (name: Domain) => ({ pool: clusters[name].pool, key: keys.get(name)! });
    const a = member(), b = member(), pilot = member(true);
    const expiresAtMs = Date.now() + 600_000;
    const staff = (portal: string) => grants({ portal, sessionId: randomUUID(), expiresAtMs, mfaVerified: true })
      .map(row => row.authority);
    const issuer = staff('tenant').find(row => row.resource === site.campus)!;
    const [runner] = staff('delivery-runner');
    const slot = staffSlots.find(row => row.slotId === 'pilot-runner-b-outlet-a')!;
    const duty = dutyAssignment(slot.slotId, { ...slot, principal: b.account.principal, employmentId: b.account.resource,
      startsAtMs: Date.now() - 1_000, endsAtMs: expiresAtMs, revision: 3 });
    assert(duty?.shiftId);
    const relief = { ...duty, sessionId: randomUUID() };
    const sessions = [...a.session, ...b.session, ...pilot.session, issuer, runner, relief];
    let roster = [a, b, pilot];
    let requester: Authority;
    const ctx: FixtureContext = {
      sessionExpiresAtMs: expiresAtMs,
      current: actor => isDeepStrictEqual(actor, requester) && sessions.some(row => isDeepStrictEqual(row, actor)),
      assigned: (actor, permission) => actor.role === 'employee'
        ? roster.some(person => person.rows.some(row => assignmentMatches(row, actor, permission)))
        : assignmentMatches(duty, actor, permission) || assigned(actor, permission),
      duty: id => id === slot.slotId ? duty : dutyAssignment(id),
      employee(principal, resource) {
        if (requester?.role === 'employee' && requester.principal !== principal) return;
        const person = roster.find(entry => entry.account.principal === principal);
        return person?.rows.find(row => resource === undefined || resource === row.resource);
      },
    };
    let options = commerceOptions(ctx);
    const start = () => seedCommerce(options, { bookings: database('bookings'), events: database('events'),
      'food-ordering': database('food-ordering'), 'runner-delivery': database('runner-delivery'),
      'payments-and-finance': database('payments-and-finance') });
    const { eventId, paidEventId } = await start();
    async function run<K extends OperationName>(actor: Authority, name: K, input: Input<K>, op: string = randomUUID()) {
      requester = actor;
      const meta = operations[name];
      const domain = meta.permission.split('.')[0] as Domain;
      const service = await instantiate(domain, options[domain], { ...database(domain),
        verify: (candidate, permission) => ctx.current(candidate) && ctx.assigned(candidate, permission) });
      await beforeCommerce(options, actor, name, input);
      const result = await call(service, actor, name, input, op);
      if (meta.method === 'POST') await afterCommerce(options, actor, name, result, op, input);
      return result;
    }
    const rewards = async (actor: Authority) => (await run(actor, 'listMyPaymentActivity', {})).rewards!;
    const [welcome] = (await rewards(pilot.buyer)).vouchers;
    assert(welcome);
    assert.deepEqual((await rewards(a.buyer)).vouchers, []);
    assert.deepEqual((await rewards(b.booker)).vouchers, []);
    const [mealOffer, bookingOffer] = tenantOffers(a.account.principal);
    const [secondMealOffer] = tenantOffers(b.account.principal);
    const first = await run(issuer, 'issueVoucher', mealOffer);
    const second = await run(issuer, 'issueVoucher', secondMealOffer);
    assert.notEqual(first.voucherId, second.voucherId);
    for (const invalid of [tenantOffers(randomUUID())[0], tenantOffers(a.account.resource)[0],
      { ...mealOffer, beneficiaryId: b.account.principal }, { ...mealOffer, issuanceId: pilotOffers[0].issuanceId }]) {
      await assert.rejects(run(issuer, 'issueVoucher', invalid), forbidden);
    }
    const place = async (buyer: Authority) => {
      const menu = await run(buyer, 'getOutletMenu', { id: outlet });
      const cart = await run(buyer, 'quoteFoodCart', { id: outlet, expectedVersion: menu.version,
        lines: [{ sku: 'lunch', quantity: 1 }] });
      const { orderId } = await run(buyer, 'placeFoodOrder', { cartId: cart.cartId, expectedVersion: cart.version,
        checkout: 'SELECT_METHOD', fulfilment: { mode: 'DESK', destinationId: desk } });
      return { sourceType: 'FOOD' as const, sourceId: orderId };
    };
    const mine = await place(a.buyer);
    const other = await place(b.buyer);
    const order = { id: mine.sourceId };
    assert.deepEqual((await run(a.buyer, 'getPaymentBenefits', mine)).vouchers.map(v => v.voucherId), [first.voucherId]);
    for (const voucherId of [welcome.voucherId, second.voucherId]) {
      await assert.rejects(run(a.buyer, 'createPaymentIntent', { ...mine, voucherId }), { code: 'CONFLICT' });
    }
    await assert.rejects(run(b.buyer, 'getFoodOrder', order), forbidden);
    await assert.rejects(run(b.buyer, 'getPaymentBenefits', mine), forbidden);
    await assert.rejects(run(b.buyer, 'createPaymentIntent', mine), forbidden);
    const charge = async (actor: Authority, input: Input<'createPaymentIntent'>) => {
      const op = randomUUID();
      const bill = await run(actor, 'createPaymentIntent', input, op);
      assert.deepEqual(await run(actor, 'createPaymentIntent', input, op), bill);
      const id = bill.obligationId;
      const attempt = { id, expectedVersion: bill.version, method: 'CARD' as const };
      const key = randomUUID();
      const started = await run(actor, 'startPaymentAttempt', attempt, key);
      assert.deepEqual(await run(actor, 'startPaymentAttempt', attempt, key), started);
      const paid = await run(actor, 'getPaymentIntent', { id });
      assert.equal(paid.status, 'COMMITTED');
      return paid;
    };
    const paid = await charge(a.buyer, { ...mine, voucherId: first.voucherId });
    assert.equal(paid.cashDuePaise, 16_000);
    await assert.rejects(run(b.buyer, 'getPaymentIntent', { id: paid.obligationId }), forbidden);
    assert.equal((await rewards(a.buyer)).availablePoints, 5);
    assert.equal((await rewards(b.buyer)).availablePoints, 0);
    assert.equal((await rewards(pilot.buyer)).availablePoints, 0);
    await assert.rejects(run(b.buyer, 'createPaymentIntent', { ...other, pointsToSpend: 1 }), { code: 'CONFLICT' });
    const job = await run(a.buyer, 'getDeliveryProgress', order);
    await assert.rejects(run(b.buyer, 'getDeliveryProgress', order), forbidden);
    const claimed = await run(runner, 'claimDelivery', { id: job.id, expectedVersion: job.version });
    const to = await run(runner, 'getDeliveryDestination', { id: job.id });
    assert.equal(to.orderId, mine.sourceId);
    assert.equal(to.desk, 'Desk A');
    const picked = await run(runner, 'pickUpDelivery', { id: job.id, expectedVersion: claimed.version });
    const offer = (incomingShiftId: string) => run(runner, 'offerDeliveryTransfer',
      { id: job.id, expectedVersion: picked.version, incomingShiftId });
    await assert.rejects(offer('shift-runner-b'), forbidden);
    const transfer = await offer(duty.shiftId);
    await assert.rejects(run(relief, 'getDeliveryDestination', { id: job.id }), forbidden);
    const accepted = await run(relief, 'acceptDeliveryTransfer', { id: job.id, expectedVersion: transfer.version });
    await assert.rejects(run(runner, 'getDeliveryDestination', { id: job.id }), forbidden);
    assert.equal((await run(relief, 'getDeliveryDestination', { id: job.id })).orderId, mine.sourceId);
    await run(relief, 'completeDelivery', { id: job.id, expectedVersion: accepted.version });
    await assert.rejects(run(b.buyer, 'getDeliveryProgress', order), forbidden);
    assert.equal((await run(a.buyer, 'getFoodOrder', order)).status, 'DELIVERED');

    assert.deepEqual((await run(a.booker, 'listMyBookings', {})).items, []);
    const voucher = await run(issuer, 'issueVoucher', bookingOffer);
    const slots = await run(a.booker, 'listBookingSlots', { from: iso(Date.now() + 3_600_000) });
    const court = slots.items.find(s => s.kind === 'COURT')!;
    const hold = await run(a.booker, 'createBookingHold', { slotId: court.slotId, expectedVersion: court.version,
      bookingId: randomUUID(), checkout: 'SELECT_METHOD' });
    const booking = { sourceType: 'BOOKING' as const, sourceId: hold.bookingId };
    await assert.rejects(run(b.booker, 'createPaymentIntent', booking), forbidden);
    const free = await run(a.booker, 'createPaymentIntent', { ...booking, voucherId: voucher.voucherId });
    assert.equal(free.cashDuePaise, 0);
    assert.equal((await run(a.booker, 'getBooking', { id: hold.bookingId })).booking.state, 'CONFIRMED');
    assert.deepEqual((await run(b.booker, 'listMyBookings', {})).items, []);
    await assert.rejects(run(b.booker, 'getBooking', { id: hold.bookingId }), { code: 'NOT_FOUND' });

    const register = (actor: Authority, eventId: string) => run(actor, 'registerForEvent', { eventId, expectedVersion: 1 });
    const ticket = await register(a.account, eventId);
    const another = await register(b.account, eventId);
    assert.deepEqual((await run(b.account, 'listMyEventRegistrations', {})).items.map(t => t.id), [another.id]);
    await assert.rejects(run(b.account, 'getEventRegistration', { id: ticket.id }), { code: 'NOT_FOUND' });
    const workshop = await register(a.account, paidEventId);
    const event = { sourceType: 'EVENT' as const, sourceId: workshop.id };
    await assert.rejects(run(b.account, 'createPaymentIntent', event), forbidden);
    const admission = await charge(a.account, event);
    const finance = funding(database('payments-and-finance'));
    for (const receipt of [paid, free, admission]) {
      const { source } = await finance.inspect(receipt.obligationId);
      assert.equal(source.payerId, a.account.principal);
      assert.equal(source.employmentId, a.account.resource);
    }

    for (const domain of services) await clusters[domain].restart();
    options = commerceOptions(ctx);
    await start();
    assert.equal((await run(issuer, 'issueVoucher', mealOffer)).voucherId, first.voucherId);
    assert.equal((await rewards(a.buyer)).vouchers[0].remainingUses, first.maxUses - 1);
    assert.equal((await rewards(b.buyer)).vouchers[0].remainingUses, second.maxUses);
    assert.equal((await run(a.account, 'getEventRegistration', { id: workshop.id })).state, 'CONFIRMED');
    assert.equal((await run(a.account, 'getEventRegistration', { id: ticket.id })).state, 'CONFIRMED');
    assert.equal((await run(a.buyer, 'getDeliveryProgress', order)).state, 'DELIVERED');
    roster = [b, pilot];
    await assert.rejects(run(issuer, 'issueVoucher', mealOffer), forbidden);
    await assert.rejects(run(a.buyer, 'getPaymentIntent', { id: paid.obligationId }), forbidden);
    assert.deepEqual(await options['food-ordering'].offboardedGrants?.({ ...site, outletId: outlet },
      a.account.principal, a.account.resource), [a.buyer.grantId]);
    assert.equal((await run(b.account, 'getEventRegistration', { id: another.id })).state, 'CONFIRMED');
  });
});
