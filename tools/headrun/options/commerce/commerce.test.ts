import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority, type Input, type OperationName, type Output } from '@rmz/contracts';
import { instantiate } from '../../../../packages/platform-runtime/src/registry.ts';
import { createPostgresService as createBookings } from '../../../../services/bookings/src/index.ts';
import { withDatabases } from '../../../../tests/postgres/harness.ts';
import { assigned, grants } from '../../runtime/grants.ts';
import { afterCommerce, beforeCommerce, commerceOptions, seedCommerce } from '../commerce.ts';
import { eventAt, inventory } from './catalogue.ts';
import { call, employment, organiser, outlet, privateDb, site, tower, worker, type Databases } from './common.ts';

const services = ['food-ordering', 'runner-delivery', 'bookings', 'events', 'payments-and-finance'] as const;
type Domain = typeof services[number];

function member(portal: string, id: string, shift?: string) {
  const rows = grants({ portal, sessionId: randomUUID(), expiresAtMs: Date.now() + 3600000, mfaVerified: true });
  const row = rows.find(item => item.authority.resource === id && (!shift || item.authority.shiftId === shift));
  assert(row);
  return row.authority;
}

test('Headrun SQL commerce with isolated pilot benefits, authoritative rechecks and restart', async () => {
  await withDatabases([...services], async clusters => {
    const keys = new Map(services.map(name => [name, randomBytes(32)]));
    const database = (name: Domain) => ({ pool: clusters[name].pool, key: keys.get(name)! });
    function databases(): Databases {
      return { bookings: database('bookings'), events: database('events'), 'food-ordering': database('food-ordering'),
        'runner-delivery': database('runner-delivery'), 'payments-and-finance': database('payments-and-finance') };
    }
    const buyer = member('customer', outlet);
    const employee = member('customer', tower.resource);
    const attendee = member('customer', employment);
    const partner = member('partner', outlet);
    const owner = member('partner', organiser);
    const runner = member('delivery-runner', outlet, 'shift-runner');
    const relief = member('delivery-runner', outlet, 'shift-runner-b');
    const finance = member('admin', site.campus);
    const sessions = [buyer, employee, attendee, partner, owner, runner, relief, finance];
    const current = (actor: Authority) => sessions.some(a => isDeepStrictEqual(actor, a));
    let options = commerceOptions({ current, assigned, sessionExpiresAtMs: Date.now() + 3600000 });
    // Upgrade an existing SQL installation. A previously held gym seat must
    // survive the addition of showers, lockers and the evening gym session.
    const stock = worker('booking-inventory', tower.resource, ['bookings.inventory']);
    const legacy = inventory(Date.now()).filter(({ slot }) =>
      slot.kind !== 'SHOWER' && slot.kind !== 'LOCKER' && !(slot.kind === 'GYM' && slot.pricePaise));
    const existing = createBookings(options.bookings, privateDb(database('bookings'), stock, employee));
    await existing.run(stock, 'bookings.inventory', s => s.installInventory(legacy));
    const oldGym = legacy.find(({ slot }) => slot.kind === 'GYM' && Date.parse(slot.startsAt) > Date.now() + 3_600_000);
    assert(oldGym);
    const oldSlot = await call(existing, employee, 'getBookingSlot', { id: oldGym.slot.slotId });
    const holdId = randomUUID();
    const prior = await call(existing, employee, 'createBookingHold',
      { slotId: oldSlot.slotId, bookingId: randomUUID(), expectedVersion: oldSlot.version }, holdId);
    await clusters.bookings.restart();
    const { eventId, paidEventId, activeEventId } = await seedCommerce(options, databases());
    async function run<K extends OperationName>(actor: Authority, op: K, input: Input<K>, operationId: string = randomUUID()) {
      const meta = operations[op];
      const domain = meta.permission.split('.')[0] as Domain;
      const service = await instantiate(domain, options[domain], { ...database(domain),
        verify: (candidate, permission) => current(candidate) && assigned(candidate, permission) });
      await beforeCommerce(options, actor, op, input);
      const response = await call(service, actor, op, input, operationId);
      if (meta.method === 'POST') await afterCommerce(options, actor, op, response, operationId, input);
      return response;
    }

    assert.deepEqual((await run(employee, 'getBooking', { id: prior.bookingId })).booking, prior);
    const imported = async () => (await run(employee, 'listMyBookings', {})).items.filter(row => row.owner === 'LEGACY');
    const [previous] = await imported();
    assert(previous && previous.owner === 'LEGACY' && previous.state === 'CONFIRMED');
    assert.equal(previous.resourceId, 'legacy-magnolia');
    assert.match(previous.bookingId, /^HR-MAG-[0-9]{6}-12$/);
    assert.deepEqual((await run(employee, 'getBooking', { id: previous.bookingId })).booking, previous);
    await assert.rejects(run(employee, 'getBookingSlot', { id: previous.slotId }), /NOT_FOUND/);
    await assert.rejects(run(employee, 'cancelBooking', {
      id: previous.bookingId, expectedVersion: previous.version,
    }), /FORBIDDEN/);
    await assert.rejects(run(employee, 'createPaymentIntent', {
      sourceId: previous.bookingId, sourceType: 'BOOKING',
    }), /FORBIDDEN/);
    assert.equal((await run(employee, 'getBookingSlot', { id: oldSlot.slotId })).remaining, oldSlot.remaining - 1);
    await afterCommerce(options, employee, 'createBookingHold', prior, holdId);
    const menu = await run(buyer, 'getOutletMenu', { id: outlet });
    const forbidden = { ...buyer, permissions: [...buyer.permissions, operations.createPaymentIntent.permission] };
    await assert.rejects(run(forbidden, 'createPaymentIntent', { sourceId: 'unverified', sourceType: 'FOOD' }), /FORBIDDEN/);
    await assert.rejects(run(owner, 'createCampusEvent', {
      ...eventAt(Date.now()), eventRef: randomUUID(), pricePaise: 1,
    }), /FORBIDDEN/);
    await assert.rejects(run(owner, 'createCampusEvent', {
      ...eventAt(Date.now()), eventRef: randomUUID(), venueId: 'foreign',
    }), /FORBIDDEN/);
    assert.equal(menu.items.length, 3);
    assert.equal((await run(runner, 'listDeliveryJobs', {})).items.length, 1);
    assert.equal((await run(partner, 'getPartnerTerms', { id: outlet })).partnerKind, 'OUTLET');
    assert.equal((await run(owner, 'getOrganiserTerms', {})).partnerShareBps, 8000);
    await assert.rejects(run(owner, 'getPartnerTerms', { id: outlet }), /FORBIDDEN/);
    await assert.rejects(run({ ...buyer, tenant: 'foreign' }, 'getOutletMenu', { id: outlet }), /FORBIDDEN/);
    await assert.rejects(run({ ...buyer, campus: 'foreign' }, 'getOutletMenu', { id: outlet }), /FORBIDDEN/);
    await assert.rejects(run(buyer, 'getOutletMenu', { id: 'foreign' }), /FORBIDDEN/);

    async function order(desk: boolean) {
      const cart = await run(buyer, 'quoteFoodCart', { id: outlet, expectedVersion: menu.version,
        lines: [{ sku: 'coffee', quantity: 2 }] });
      assert.equal(cart.grossPaise, 12_000);
      const op = randomUUID();
      const input: Input<'placeFoodOrder'> = { cartId: cart.cartId, expectedVersion: cart.version,
        fulfilment: desk ? { mode: 'DESK', destinationId: 'desk-a' } : { mode: 'PICKUP' } };
      const original = await run(buyer, 'placeFoodOrder', input, op);
      assert.deepEqual(await run(buyer, 'placeFoodOrder', input, op), original);
      const { orderId: id } = original;
      assert.equal((await run(buyer, 'getFoodOperation', { id: op })).resourceId, id);
      assert.equal((await run(buyer, 'getFoodOrder', { id })).status, 'READY');
      return id;
    }
    const pickup = await order(false);
    const code = await run(buyer, 'getFoodPickupCode', { id: pickup });
    const redemption = { id: pickup, expectedVersion: code.version, code: code.code };
    const restricted = { ...partner, permissions: partner.permissions.filter(p => p !== operations.redeemFoodPickup.permission) };
    sessions.push(restricted);
    for (const denied of [restricted, buyer, owner, { ...partner, shiftId: undefined },
      { ...partner, resource: 'outlet-b' }, { ...partner, tenant: 'foreign' }, { ...partner, campus: 'foreign' }]) {
      await assert.rejects(run(denied, 'redeemFoodPickup', redemption), /FORBIDDEN/);
    }
    await assert.rejects(run(partner, 'getFoodPickupCode', { id: pickup }), /FORBIDDEN/);
    await assert.rejects(run(partner, 'redeemFoodPickup',
      { ...redemption, code: code.code === '000000' ? '111111' : '000000' }), /FORBIDDEN/);
    const collect = (op: string) => run(partner, 'redeemFoodPickup', redemption, op);
    const attempts = [randomUUID(), randomUUID()];
    const results = await Promise.allSettled(attempts.map(collect));
    const winner = results.findIndex(result => result.status === 'fulfilled');
    assert(winner >= 0 && results[1 - winner].status === 'rejected');
    const collected = await collect(attempts[winner]);
    assert.equal(collected.status, 'COLLECTED');
    assert.equal((await run(partner, 'getFoodOperation', { id: attempts[winner] })).resourceId, pickup);
    await assert.rejects(collect(randomUUID()), /VERSION_CONFLICT|CONFLICT/);
    await assert.rejects(run(buyer, 'getFoodPickupCode', { id: pickup }), /CONFLICT/);
    const tracked = await run(buyer, 'getFoodOrder', { id: pickup });
    assert.deepEqual(tracked.timeline?.map(item => item.status), ['AWAITING_FUNDING', 'POS_PENDING', 'ACCEPTED', 'READY', 'COLLECTED']);
    assert.equal(tracked.timeline?.at(-1)?.at, collected.collectedAt);
    await assert.rejects(run(buyer, 'getDeliveryProgress', { id: pickup }), /FORBIDDEN/);
    assert.equal((await run(runner, 'listDeliveryJobs', {})).items.length, 1);

    async function deliver(forId?: string) {
      const job = (await run(runner, 'listDeliveryJobs', {})).items[0];
      const { id } = job;
      await assert.rejects(run(runner, 'getDeliveryDestination', { id }), /FORBIDDEN/);
      const claimed = await run(runner, 'claimDelivery', { id, expectedVersion: job.version });
      const destination = await run(runner, 'getDeliveryDestination', { id });
      if (forId) {
        assert.equal(destination.orderId, forId);
        assert.deepEqual(await run(buyer, 'getDeliveryProgress', { id: forId }), claimed);
        assert.deepEqual(await run(partner, 'getDeliveryProgress', { id: forId }), claimed);
      } else {
        await assert.rejects(run(buyer, 'getDeliveryProgress', { id: destination.orderId }), /FORBIDDEN/);
      }
      assert.equal(destination.desk, 'Desk A');
      const picked = await run(runner, 'pickUpDelivery', { id, expectedVersion: claimed.version });
      let version = picked.version;
      if (forId) {
        assert.deepEqual(await run(buyer, 'getDeliveryProgress', { id: forId }), picked);
        const offer = (incomingShiftId: string) => run(runner, 'offerDeliveryTransfer',
          { id, expectedVersion: version, incomingShiftId });
        await assert.rejects(offer('unknown-shift'), /FORBIDDEN/);
        await assert.rejects(offer(runner.shiftId!), /CONFLICT/);
        const pending = await offer(relief.shiftId!);
        assert.equal(pending.state, 'TRANSFER_PENDING');
        assert.deepEqual(await run(buyer, 'getDeliveryProgress', { id: forId }), pending);
        assert.equal((await run(relief, 'listDeliveryJobs', {})).items[0].action, 'ACCEPT_CUSTODY');
        await assert.rejects(run(relief, 'getDeliveryDestination', { id }), /FORBIDDEN/);
        const take = (actor: Authority) => run(actor, 'acceptDeliveryTransfer', { id, expectedVersion: pending.version });
        await assert.rejects(take(runner), /FORBIDDEN/);
        const accepted = await take(relief);
        assert.equal(accepted.state, 'PICKED_UP');
        await assert.rejects(run(runner, 'getDeliveryDestination', { id }), /FORBIDDEN/);
        assert.equal((await run(relief, 'getDeliveryDestination', { id })).orderId, forId);
        version = accepted.version;
      }
      const op = randomUUID();
      const finish = () => run(forId ? relief : runner, 'completeDelivery', { id, expectedVersion: version }, op);
      const result = await finish();
      assert.deepEqual(await finish(), result);
      return result.orderId;
    }
    const desk = await order(true);
    await assert.rejects(run(buyer, 'getFoodPickupCode', { id: desk }), /CONFLICT/);
    assert.notEqual(await deliver(), desk);
    assert.equal((await run(buyer, 'getDeliveryProgress', { id: desk })).state, 'AVAILABLE');
    assert.equal(await deliver(desk), desk);
    const delivered = await run(buyer, 'getDeliveryProgress', { id: desk });
    assert.equal(delivered.state, 'DELIVERED');
    const meal = await run(buyer, 'getFoodOrder', { id: desk });
    assert.equal(meal.status, 'DELIVERED');
    assert.equal(meal.timeline?.at(-1)?.at, delivered.updatedAt);

    const payouts = await run(partner, 'getPartnerPayouts', { id: outlet });
    assert.equal(payouts.items.length, 3);
    assert(payouts.items.every(row => row.instructedPaise === 0 && row.settledPaise === 0));
    const trace = await run(finance, 'getFinanceTrace', { id: payouts.items[0].obligationId });
    assert.equal(trace.obligation.sourceType, 'FOOD');
    assert.equal(trace.obligation.cashDuePaise, 0);
    assert.equal(trace.obligation.benefitPaise, trace.obligation.grossPaise);
    assert(!trace.obligation.latestAttempt);
    assert(trace.obligation.receiptId);
    const slots = await run(employee, 'listBookingSlots', { from: new Date(Date.now() + 3_600_000).toISOString() });
    for (const kind of ['MEETING_ROOM', 'COURT']) {
      const slot = slots.items.find(row => row.kind === kind);
      assert(slot);
      const id = randomUUID();
      const { slotId, version } = slot;
      const input = { bookingId: id, slotId, expectedVersion: version };
      const op = randomUUID();
      const hold = await run(employee, 'createBookingHold', input, op);
      const confirmed = (await run(employee, 'getBooking', { id })).booking;
      assert(confirmed.owner === 'PLATFORM' && confirmed.state === 'CONFIRMED');
      assert.deepEqual(await run(employee, 'createBookingHold', input, op), hold);
      const trace = await run(finance, 'getFinanceTrace', { id: confirmed.obligationId });
      assert.equal(trace.obligation.status, 'COMMITTED');
      assert.equal(trace.obligation.cashDuePaise, 0);
      assert.equal(trace.obligation.benefitPaise, slot.pricePaise);
      assert(!trace.obligation.latestAttempt);
      assert(trace.obligation.receiptId);
      await run(employee, 'cancelBooking', { id, expectedVersion: confirmed.version });
      const closed = (await run(employee, 'getBooking', { id })).booking;
      assert('recovery' in closed && closed.recovery === 'REVERSED');
      assert.equal((await run(finance, 'getFinanceTrace', { id: confirmed.obligationId })).obligation.status, 'REVERSED');
      assert.equal((await run(employee, 'getBookingSlot', { id: slotId })).remaining, 1);
    }

    // Board 18. Three independent reservations share a visit, never a receipt.
    const locker = slots.items.find(row => row.resourceId === 'locker-l12');
    assert(locker && locker.kind === 'LOCKER' && locker.remaining === 1 && locker.pricePaise === 0);
    assert.equal(Date.parse(locker.endsAt) - Date.parse(locker.startsAt), 90 * 60_000);
    const gym = slots.items.find(row => row.kind === 'GYM' && row.startsAt === locker.startsAt);
    assert(gym && gym.pricePaise === 15_000);
    const showers = slots.items.filter(row => row.kind === 'SHOWER' && row.resourceId === 'shower-step-free' &&
      Date.parse(row.startsAt) >= Date.parse(gym.endsAt)).slice(0, 3);
    assert.deepEqual(showers.map(row => (Date.parse(row.startsAt) - Date.parse(gym.endsAt)) / 60_000), [0, 15, 30]);
    assert(showers.every(row => row.pricePaise === 0 && row.remaining === 1 &&
      Date.parse(row.endsAt) - Date.parse(row.startsAt) === 15 * 60_000));
    const shower = showers[0];
    const standard = slots.items.find(row => row.resourceId === 'shower-standard' && row.startsAt === shower.startsAt);
    assert(standard);
    const read = async (id: string) => (await run(employee, 'getBooking', { id })).booking;
    const available = async (slot: Output<'getBookingSlot'>) =>
      (await run(employee, 'getBookingSlot', { id: slot.slotId })).remaining;
    async function reserve(slot: Output<'getBookingSlot'>) {
      const { bookingId } = await run(employee, 'createBookingHold', {
        slotId: slot.slotId, bookingId: randomUUID(), expectedVersion: slot.version,
      });
      const result = await read(bookingId);
      assert(result.owner === 'PLATFORM' && result.state === 'CONFIRMED' && result.kind === slot.kind);
      const { obligation } = await run(finance, 'getFinanceTrace', { id: result.obligationId });
      assert(obligation.receiptId && obligation.cashDuePaise === 0 && !obligation.latestAttempt);
      return result;
    }
    const workout = await reserve(gym);
    const storage = await reserve(locker);
    const wash = await reserve(shower);
    assert.equal(new Set([workout.obligationId, storage.obligationId, wash.obligationId]).size, 3);
    assert.equal(await available(shower), 0);
    assert.equal(await available(standard), 1);
    assert.equal(await available(locker), 0);
    await assert.rejects(reserve(locker), /CONFLICT/);
    const cancel = { id: wash.bookingId, expectedVersion: wash.version };
    for (const denied of [attendee, owner, { ...employee, tenant: 'foreign' }, { ...employee, campus: 'foreign' },
      { ...employee, sessionId: randomUUID() }]) {
      await assert.rejects(run(denied, 'cancelBooking', cancel), /FORBIDDEN/);
    }
    assert.deepEqual(await read(wash.bookingId), wash);
    await run(employee, 'cancelBooking', cancel);
    assert.equal((await read(wash.bookingId)).state, 'CANCELLED');
    assert.equal(await available(shower), 1);
    assert.deepEqual(await read(storage.bookingId), storage);
    assert.deepEqual(await read(workout.bookingId), workout);
    const replacement = await reserve(shower);
    const catalogue = (await run(attendee, 'listCampusEvents', {})).items;
    const studio = catalogue.find(event => event.id === activeEventId);
    assert(studio && Date.parse(studio.admissionOpensAt) <= Date.now() && Date.parse(studio.admissionClosesAt) > Date.now());
    await assert.rejects(run(owner, 'validateEventTicket', { eventId: studio.id, expectedVersion: studio.version,
      doorId: 'door-a', presentationRef: 'missing-proof' }), /FORBIDDEN/);
    const listing = catalogue.find(event => event.id === eventId);
    assert(listing && listing.pricePaise === 0);
    const register = () => run(attendee, 'registerForEvent', { eventId, expectedVersion: listing.version });
    const registration = await register();
    const ticket = await run(attendee, 'getEventRegistration', { id: registration.id });
    assert.equal(ticket.state, 'CONFIRMED');
    const sales = () => run(owner, 'getOrganiserEventSales', { id: eventId });
    assert.equal((await sales()).bookedCount, 1);
    await run(attendee, 'cancelEventRegistration', { id: registration.id, expectedVersion: ticket.version });
    assert.equal((await run(attendee, 'getEventRegistration', { id: registration.id })).funding, 'REVERSED');
    const second = await register();

    const workshop = catalogue.find(event => event.id === paidEventId);
    assert(workshop && workshop.pricePaise === 15_000);
    const apply = () => run(attendee, 'registerForEvent', { eventId: workshop.id, expectedVersion: workshop.version });
    const abandoned = await apply();
    await run(attendee, 'cancelEventRegistration', { id: abandoned.id, expectedVersion: abandoned.version });
    await assert.rejects(run(attendee, 'createPaymentIntent', { sourceType: 'EVENT', sourceId: abandoned.id }), /EXPIRED/);
    const paid = await apply();
    const ticketStatus = () => run(attendee, 'getEventRegistration', { id: paid.id });
    const paidSales = () => run(owner, 'getOrganiserEventSales', { id: workshop.id });
    assert.equal((await ticketStatus()).state, 'HELD');
    assert.equal((await paidSales()).bookedCount, 0);
    await assert.rejects(apply(), /CONFLICT/);
    await assert.rejects(run(buyer, 'createPaymentIntent', { sourceType: 'EVENT', sourceId: paid.id }), /FORBIDDEN/);
    const invoice = await run(attendee, 'createPaymentIntent', { sourceType: 'EVENT', sourceId: paid.id });
    assert.equal(invoice.cashDuePaise, workshop.pricePaise);
    assert.equal(invoice.status, 'OPEN');
    const ticketPayment = () => run(attendee, 'getPaymentIntent', { id: invoice.obligationId });
    const paymentKey = randomUUID();
    const charge = () => run(attendee, 'startPaymentAttempt', { id: invoice.obligationId,
      expectedVersion: invoice.version, method: 'CARD' }, paymentKey);
    const started = await charge();
    assert.deepEqual(await charge(), started);
    assert.equal((await ticketStatus()).state, 'HELD');
    const settled = await ticketPayment();
    assert.equal(settled.status, 'COMMITTED');
    assert.equal(settled.latestAttempt?.attemptId, started.attempt.attemptId);
    assert.equal(settled.latestAttempt?.status, 'CAPTURED');
    assert.equal((await ticketStatus()).state, 'CONFIRMED');
    const verified = await paidSales();
    assert.equal(verified.bookedCount, 1);
    const receipt = verified.items.find(row => row.registrationId === paid.id)?.receipt;
    assert(receipt && receipt.obligationId === invoice.obligationId && receipt.cashPaise === workshop.pricePaise);
    assert.equal(receipt.partnerPayablePaise, 12_000);
    for (const domain of services) await clusters[domain].restart();
    options = commerceOptions({ current, assigned });
    assert.deepEqual(await seedCommerce(options, databases()), { eventId, paidEventId, activeEventId });
    assert.deepEqual(await imported(), [previous]);
    assert.deepEqual(await run(buyer, 'getDeliveryProgress', { id: desk }), delivered);
    assert.deepEqual((await run(buyer, 'getFoodOrder', { id: desk })).timeline, meal.timeline);
    assert.deepEqual(await ticketPayment(), settled);
    await run(attendee, 'cancelEventRegistration', { id: paid.id, expectedVersion: (await ticketStatus()).version });
    assert.equal((await ticketPayment()).status, 'REVERSED');
    assert.equal((await ticketStatus()).funding, 'REVERSED');
    const refunded = await paidSales();
    assert.equal(refunded.bookedCount, 0);
    assert.equal(refunded.items.find(row => row.registrationId === paid.id)?.receipt?.refundedCashPaise, workshop.pricePaise);
    assert.equal(await available(locker), 0);
    assert.equal(await available(shower), 0);
    await run(employee, 'cancelBooking', { id: storage.bookingId, expectedVersion: storage.version });
    assert.equal((await read(storage.bookingId)).state, 'CANCELLED');
    assert.equal(await available(locker), 1);
    assert.deepEqual(await read(replacement.bookingId), replacement);
    assert.deepEqual(await read(workout.bookingId), workout);
    assert.equal((await read(prior.bookingId)).state, 'CONFIRMED');
    assert.equal((await run(runner, 'listDeliveryJobs', {})).items.length, 0);
    assert.equal((await sales()).bookedCount, 1);
    await run(owner, 'cancelCampusEvent', { id: eventId, expectedVersion: listing.version });
    assert.equal((await run(attendee, 'getEventRegistration', { id: second.id })).funding, 'REVERSED');
    assert.equal((await sales()).bookedCount, 0);

    // No timer or reboot is needed to return an unpaid order's allocation.
    // PostgreSQL independently rejects expiry before the original deadline.
    options['food-ordering'].policy!.holdMs = 3_000;
    const stockLeft = async () => (await run(partner, 'getOutletStock', { id: outlet }))
      .items.find(item => item.sku === 'wrap')!.stock;
    const before = await stockLeft();
    const cart = await run(buyer, 'quoteFoodCart', { id: outlet, expectedVersion: menu.version,
      lines: [{ sku: 'wrap', quantity: 1 }] });
    const unpaid = await run(buyer, 'placeFoodOrder', { cartId: cart.cartId, expectedVersion: cart.version,
      fulfilment: { mode: 'PICKUP' }, checkout: 'SELECT_METHOD' });
    assert.equal(await stockLeft(), before - 1);
    await delay(Math.max(0, Date.parse(cart.expiresAt) - Date.now()) + 10);
    assert.equal(await stockLeft(), before);
    assert.equal((await run(buyer, 'getFoodOrder', { id: unpaid.orderId })).status, 'EXPIRED');
  });
});
