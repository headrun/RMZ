import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority, type Input, type OperationName } from '@rmz/contracts';
import { instantiate } from '../../../../packages/platform-runtime/src/registry.ts';
import { withDatabases } from '../../../../tests/postgres/harness.ts';
import { assigned, grants } from '../../runtime/grants.ts';
import { afterCommerce, afterCommerceRead, beforeCommerce, commerceOptions, seedCommerce } from '../commerce.ts';
import { mobility } from '../operations/mobility.ts';
import { pilotOffers } from './benefits.ts';
import { call, iso, outlet, site, tower } from './common.ts';

const services = ['food-ordering', 'runner-delivery', 'bookings', 'events', 'payments-and-finance', 'mobility'] as const;
type Domain = typeof services[number];

test('Restricted checkout binds durable grants, charged orders, returns, rewards and mobility receipts', async () => {
  await withDatabases([...services], async clusters => {
    const keys = new Map(services.map(name => [name, randomBytes(32)]));
    const database = (name: Domain) => ({ pool: clusters[name].pool, key: keys.get(name)! });
    const sessions: Authority[] = [];
    function member(portal: string, resource: string) {
      const row = grants({ portal, sessionId: randomUUID(), expiresAtMs: Date.now() + 600_000, mfaVerified: true })
        .find(item => item.authority.resource === resource);
      assert(row);
      sessions.push(row.authority);
      return row.authority;
    }
    const customer = member('customer', outlet);
    const booker = member('customer', tower.resource);
    const driver = member('customer', 'parking-a');
    const parking = member('parking-valet', 'parking-a');
    const finance = member('admin', site.campus);
    const issuer = member('tenant', site.campus);
    const current = (actor: Authority) => sessions.some(row => isDeepStrictEqual(actor, row));
    const ctx = { current, assigned };
    async function host() {
      const options = { ...commerceOptions(ctx), mobility: mobility(ctx) };
      await seedCommerce(options, { bookings: database('bookings'), events: database('events'),
        'runner-delivery': database('runner-delivery'), 'food-ordering': database('food-ordering'),
        'payments-and-finance': database('payments-and-finance'), mobility: database('mobility') });
      return options;
    }
    let options = await host();
    async function run<K extends OperationName>(actor: Authority, name: K, input: Input<K>, op: string = randomUUID()) {
      const meta = operations[name];
      const domain = meta.permission.split('.')[0] as Domain;
      const service = await instantiate(domain, options[domain], { ...database(domain),
        verify: (a, p) => current(a) && assigned(a, p) });
      await beforeCommerce(options, actor, name, input);
      const result = await call(service, actor, name, input, op);
      if (meta.method === 'POST') await afterCommerce(options, actor, name, result, op, input);
      else await afterCommerceRead(options, actor, name, result);
      return result;
    }
    const tenantGrant = pilotOffers[0];
    const issue = await run(issuer, 'issueVoucher', tenantGrant);
    assert.equal((await run(issuer, 'issueVoucher', tenantGrant)).voucherId, issue.voucherId);
    for (const altered of [{ issuanceId: randomUUID() }, { maxUses: tenantGrant.maxUses + 1 },
      { beneficiaryId: 'someone' }, { resourceId: 'elsewhere' }]) {
      await assert.rejects(run(issuer, 'issueVoucher', { ...tenantGrant, ...altered }), { code: 'FORBIDDEN' });
    }
    await assert.rejects(run(customer, 'issueVoucher', tenantGrant), { code: 'FORBIDDEN' });
    const menu = await run(customer, 'getOutletMenu', { id: outlet });
    async function meal() {
      const cart = await run(customer, 'quoteFoodCart', { id: outlet, expectedVersion: menu.version,
        lines: [{ sku: 'lunch', quantity: 1 }] });
      const { orderId } = await run(customer, 'placeFoodOrder', { cartId: cart.cartId, expectedVersion: cart.version,
        fulfilment: { mode: 'PICKUP' }, checkout: 'SELECT_METHOD' });
      assert.equal((await run(customer, 'getFoodOrder', { id: orderId })).status, 'AWAITING_FUNDING');
      return { sourceId: orderId, sourceType: 'FOOD' as const };
    }
    const order = await meal();
    const benefits = await run(customer, 'getPaymentBenefits', order);
    assert.equal(benefits.availablePoints, 0);
    assert(benefits.vouchers.some(v => v.voucherId === issue.voucherId && v.remainingUses === tenantGrant.maxUses));
    const request = { ...order, voucherId: issue.voucherId };
    const operationId = randomUUID();
    const bill = await run(customer, 'createPaymentIntent', request, operationId);
    const id = bill.obligationId;
    assert.equal(bill.discountPaise, 4_000);
    assert.equal(bill.cashDuePaise, 16_000);
    assert.deepEqual(await run(customer, 'createPaymentIntent', request, operationId), bill);
    await assert.rejects(run(customer, 'createPaymentIntent', order, operationId), { code: 'IDEMPOTENCY_CONFLICT' });
    for (const foreign of [booker, driver, { ...customer, sessionId: randomUUID() },
      { ...customer, principal: 'another' }, { ...customer, campus: 'another' }, { ...customer, tenant: 'another' }]) {
      await assert.rejects(run(foreign, 'getPaymentIntent', { id }), { code: 'FORBIDDEN' });
    }
    await assert.rejects(run(booker, 'createPaymentIntent', order), { code: 'FORBIDDEN' });
    await assert.rejects(run(customer, 'createPaymentIntent', { ...order, grossPaise: 1 } as typeof order), { code: 'INVALID_INPUT' });
    const methods = await run(customer, 'getPaymentMethods', { id });
    assert.deepEqual(methods.methods.map(row => row.method), ['CARD', 'UPI', 'MEAL_CARD']);
    const decline = await run(customer, 'startPaymentAttempt', { id, method: 'MEAL_CARD', expectedVersion: methods.version });
    assert.equal(decline.attempt.status, 'PENDING');
    const failed = await run(customer, 'getPaymentIntent', { id });
    assert.equal(failed.status, 'OPEN');
    assert.equal(failed.latestAttempt?.status, 'DECLINED');
    assert.equal(failed.receiptId, undefined);
    assert.equal((await run(customer, 'getPaymentBenefits', order)).vouchers
      .find(v => v.voucherId === issue.voucherId)?.remainingUses, tenantGrant.maxUses);
    const attemptId = randomUUID();
    const retry = { id, method: 'UPI' as const, expectedVersion: failed.version };
    const pending = await run(customer, 'startPaymentAttempt', retry, attemptId);
    const deadline = Date.now() + 5_050;
    assert.equal((await run(customer, 'getPaymentIntent', { id })).status, 'PENDING');
    assert.deepEqual(await run(customer, 'startPaymentAttempt', retry, attemptId), pending);
    await assert.rejects(run(customer, 'startPaymentAttempt', {
      id, method: 'CARD', expectedVersion: pending.version,
    }), { code: 'CONFLICT' });
    await assert.rejects(run(customer, 'recordFundingDecision', {
      id, expectedVersion: pending.version, decision: 'POS_ACCEPTED', decisionId: 'browser',
    }), { code: 'FORBIDDEN' });
    assert.deepEqual((await run(customer, 'getPaymentMethods', { id })).methods, []);
    for (const name of services) await clusters[name].restart();
    options = await host();
    assert.equal((await run(customer, 'getFinanceOperation', { id: attemptId })).resultId, pending.attempt.attemptId);
    await delay(Math.max(0, deadline - Date.now()));
    const paid = await run(customer, 'getPaymentIntent', { id });
    assert.equal(paid.status, 'COMMITTED');
    assert(paid.capturedAt && paid.receiptId && paid.latestAttempt?.attemptId === pending.attempt.attemptId);
    assert.deepEqual(await run(customer, 'getPaymentIntent', { id }), paid);
    await assert.rejects(run(customer, 'startPaymentAttempt', retry, attemptId), { code: 'UNKNOWN_OUTCOME' });
    assert.equal((await run(customer, 'getFoodOrder', { id: order.sourceId })).status, 'READY');
    const trace = await run(finance, 'getFinanceTrace', { id });
    assert.deepEqual(trace.entries.filter(e => e.debitAccount === 'gateway').map(e => e.amountPaise), [16_000]);
    const balance = async () => (await run(customer, 'listMyPaymentActivity', {})).rewards;
    assert.equal((await balance())?.availablePoints, 5);
    assert.equal((await balance())?.vouchers.find(v => v.voucherId === issue.voucherId)?.remainingUses, tenantGrant.maxUses - 1);
    const another = await meal();
    await assert.rejects(run(customer, 'createPaymentIntent', { ...another, pointsToSpend: 6 }), { code: 'CONFLICT' });
    const next = await run(customer, 'createPaymentIntent', { ...another, pointsToSpend: 3 });
    assert.equal(next.cashDuePaise, 19_700);
    assert.equal((await balance())?.availablePoints, 2);
    const card = { id: next.obligationId, expectedVersion: next.version, method: 'CARD' as const };
    await run(customer, 'startPaymentAttempt', card);
    assert.equal((await run(customer, 'getPaymentIntent', { id: card.id })).status, 'COMMITTED');
    assert.equal((await balance())?.availablePoints, 7);
    const item = (await run(customer, 'listMyPaymentActivity', { obligationId: card.id })).items[0];
    assert(item.kind === 'PAYMENT' && item.rewards?.earned === 5 && item.rewards.spent === 3);
    assert.deepEqual((await run(booker, 'listMyPaymentActivity', {})).items, []);

    const { items: slots } = await run(booker, 'listBookingSlots', { from: iso(Date.now() + 3_600_000) });
    const gym = slots.find(slot => slot.kind === 'GYM' && slot.pricePaise);
    assert(gym);
    const hold = await run(booker, 'createBookingHold', { expectedVersion: gym.version, slotId: gym.slotId,
      bookingId: randomUUID(), checkout: 'SELECT_METHOD' });
    const booking = { sourceType: 'BOOKING' as const, sourceId: hold.bookingId };
    await assert.rejects(run(booker, 'createPaymentIntent', { ...booking, voucherId: issue.voucherId }), { code: 'CONFLICT' });
    const offers = await run(booker, 'getPaymentBenefits', booking);
    const discount = offers.vouchers.find(v => v.benefit.kind === 'DISCOUNT');
    assert(discount);
    const charge = await run(booker, 'createPaymentIntent', { ...booking, voucherId: discount.voucherId });
    assert.equal(charge.cashDuePaise, 12_000);
    await run(booker, 'startPaymentAttempt', { id: charge.obligationId, expectedVersion: charge.version, method: 'CARD' });
    assert.equal((await run(booker, 'getPaymentIntent', { id: charge.obligationId })).status, 'COMMITTED');
    const confirmed = (await run(booker, 'getBooking', { id: booking.sourceId })).booking;
    assert.equal(confirmed.state, 'CONFIRMED');
    const cancel = { id: booking.sourceId, expectedVersion: confirmed.version };
    const cancellation = randomUUID();
    await run(booker, 'cancelBooking', cancel, cancellation);
    await run(booker, 'cancelBooking', cancel, cancellation);
    const history = await run(booker, 'listMyPaymentActivity', {});
    assert.equal(history.rewards?.vouchers.find(v => v.voucherId === discount.voucherId)?.remainingUses, discount.remainingUses);
    assert.equal(history.items.length, 2);
    const refund = history.items[0];
    assert(refund.kind === 'REFUND' && refund.refund.status === 'REVERSED' && refund.refund.cashPaise === 12_000);
    assert(refund.refund.refundedAt && refund.refund.reason === 'CANCELLED');
    assert.deepEqual(await run(booker, 'getRefund', { id: refund.refund.refundId }), refund.refund);
    await assert.rejects(run(customer, 'getRefund', { id: refund.refund.refundId }), { code: 'FORBIDDEN' });
    assert.equal((await run(booker, 'getPaymentIntent', { id: charge.obligationId })).status, 'REVERSED');

    const [slot] = (await run(driver, 'listEvSlots', { from: iso(Date.now() + 3_600_000) })).slots;
    const ev = await run(driver, 'reserveEvSlot', { slotId: slot.id, expectedVersion: slot.version, vehicleId: 'vehicle-a' });
    const prepay = await run(driver, 'createPaymentIntent', { sourceType: 'EV', sourceId: ev.id });
    assert.equal(prepay.obligationId, ev.settlement.obligationId);
    await run(driver, 'startPaymentAttempt', { id: prepay.obligationId, method: 'CARD', expectedVersion: prepay.version });
    assert.equal((await run(driver, 'getPaymentIntent', { id: prepay.obligationId })).status, 'COMMITTED');
    const charged = await run(driver, 'getEvReservation', { id: ev.id });
    assert.equal(charged.settlement.state, 'SETTLED');
    await run(driver, 'cancelEvReservation', { id: ev.id, expectedVersion: charged.version });
    assert.equal((await run(driver, 'getEvReservation', { id: ev.id })).settlement.state, 'REVERSED');
    assert.equal((await run(driver, 'getPaymentIntent', { id: prepay.obligationId })).status, 'REVERSED');

    for (const suffix of ['a', 'b']) {
      const car = await run(parking, 'openParkingSession', { vehicleId: 'vehicle-' + suffix, mode: 'SELF',
        bayId: 'bay-' + suffix, proof: { method: 'FASTAG', observationId: 'entry-' + suffix } });
      const exit = await run(parking, 'requestParkingExit', { id: car.id, expectedVersion: car.version,
        proof: { method: 'FASTAG', observationId: 'exit-' + suffix } });
      const id = exit.settlement.obligationId;
      if (suffix === 'b') {
        const waiting = await run(driver, 'getPaymentIntent', { id });
        assert.equal(waiting.status, 'PENDING');
        assert.equal(waiting.latestAttempt?.method, 'FASTAG');
        assert.deepEqual((await run(driver, 'getPaymentMethods', { id })).methods, []);
        await run(parking, 'releaseParking', { id: car.id, expectedVersion: exit.version, reason: 'PROVIDER_TIMEOUT' });
        const due = await run(driver, 'getPaymentIntent', { id });
        assert.equal(due.latestAttempt?.status, 'FAILED');
        assert.equal(due.status, 'OPEN');
        await run(driver, 'startPaymentAttempt', { id, expectedVersion: due.version, method: 'CARD' });
      }
      const receipt = await run(driver, 'getPaymentIntent', { id });
      assert.equal(receipt.status, 'COMMITTED');
      assert.equal(receipt.cashDuePaise, 5_000);
      assert.equal(receipt.latestAttempt?.method, suffix === 'a' ? 'FASTAG' : 'CARD');
      const result = await run(driver, 'getParkingSession', { id: car.id });
      assert.equal(result.state, 'EXITED');
      assert(result.settlement.state === 'SETTLED' && result.settlement.receiptId === receipt.receiptId);
    }
  });
});
