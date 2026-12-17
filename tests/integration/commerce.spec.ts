import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { envelope, version, type Authority } from '../../packages/contracts/index.ts';
import { domain as funding } from '../../packages/contracts/payments-and-finance/index.ts';
import { createService as createFood } from '../../services/food-ordering/src/index.ts';
import { createService as createPayments } from '../../services/payments-and-finance/src/index.ts';
import { createService as createRunner } from '../../services/runner-delivery/src/index.ts';
import { call, createCommerceFixture, outlet, valueOf } from './commerce-fixtures.ts';

const startedAt = '2026-12-16T07:00:00.000Z';
const scope = { tenant: 'tenant-a', campus: 'north' };

async function prepareOrder() {
  let time = Date.parse(startedAt);
  const now = () => time;
  const advance = (ms: number) => { time += ms; };
  const fixture = createCommerceFixture(scope, now, {
    lookup: (_actor, id) => payments.lookup(scope, 'FOOD', id),
    pending: () => payments.pending(scope),
    payments: () => payments,
  });
  const { issue, buyer, finance, kitchen, relay, worker, courier, other, pos, clock } = fixture;
  const payments = createPayments(fixture.payments);
  const food = createFood({
    ...fixture.food,
    verifyDelivery: (ref, id, at) => runner.verifyDelivery(ref, id, at, worker),
  });
  const runner = createRunner({ ...fixture.runner, loadOrder: food.loadOrder });
  const { placed, terms, voucher } = await fixture.place(food);
  const { orderId } = placed;
  const order = () => call(food, buyer, 'getFoodOrder', { id: orderId });
  const authoritative = await order();
  expect(authoritative).toMatchObject({ orderId, status: 'AWAITING_FUNDING', grossPaise: 20_000, fulfilment: 'DESK' });
  const ref = fixture.projectOrder(authoritative);
  const makeIntent = () => call(payments, buyer, 'createPaymentIntent', { ...ref, voucherId: voucher.voucherId });
  const intent = await makeIntent();
  expect(await makeIntent()).toEqual(intent);
  expect(intent).toMatchObject({ grossPaise: 20_000, discountPaise: 4_000, benefitPaise: 0, cashDuePaise: 16_000 });
  const id = intent.obligationId;
  expect((await call(payments, buyer, 'getPaymentMethods', { id })).methods)
    .toEqual([{ method: 'MEAL_CARD', flow: 'HOSTED' }]);
  const started = await call(payments, buyer, 'startPaymentAttempt', { id, method: 'MEAL_CARD', expectedVersion: intent.version });
  const { key, gateway, context, checkout } = await fixture.openCheckout(terms, intent, started);
  expect(checkout).toMatchObject({ flow: started.flow, attemptId: key.attemptId, obligationId: id });
  const reconcile = async () => call(food, kitchen, 'reconcileFoodOrder', { id: orderId, expectedVersion: (await order()).version });
  const payment = () => call(payments, buyer, 'getPaymentIntent', { id });
  const benefits = () => call(payments, buyer, 'getPaymentBenefits', ref);
  const queue = () => call(runner, courier, 'listDeliveryJobs', {});
  const day = () => call(payments, finance, 'getDailyReconciliation', { businessDay: '2026-12-16' });

  function eventFor(type: 'funding.confirmed' | 'funding.reversed') {
    // The local Finance outbox emits payload+version. Assemble the CloudEvent as its relay would.
    const events = payments.pending(scope).events.filter(e => e.type === type);
    expect(events).toHaveLength(1);
    const event = events[0];
    const data = funding.emits[type].parse(event.data);
    return envelope.parse({
      specversion: '1.0', id: randomUUID(), source: '/services/' + funding.name, type, subject: data.obligationId,
      time: clock(), datacontenttype: 'application/json', tenantid: scope.tenant, campusid: scope.campus,
      entityversion: event.version, correlationid: randomUUID(), causationid: key.attemptId, schemaversion: version, data,
    });
  }

  async function capture() {
    const hint = gateway.admin.callback(key.attemptId, 'callback-1');
    expect(await gateway.receiveCallback(hint)).toBe('QUEUED');
    expect(await gateway.receiveCallback(hint)).toBe('DUPLICATE');
    expect((await payment()).status).toBe('PENDING');
    expect(payments.pending(scope).events).toHaveLength(0);
    gateway.admin.observe(key.attemptId, 'CAPTURED');
    const observed = valueOf(await gateway.verifyReturn(context(), key, gateway.admin.checkoutReturn(key.attemptId)));
    if (observed.status !== 'CAPTURED') throw new Error('missing provider evidence');
    const verification = {
      ...key, accountId: observed.route.accountId, amountPaise: observed.amountPaise, currency: observed.currency,
      status: observed.status, providerRef: observed.providerPaymentId,
    };
    expect(() => payments.verifyAttempt(scope, { ...verification, amountPaise: observed.amountPaise + 1 }))
      .toThrow('FORBIDDEN');
    const receipt = payments.verifyAttempt(scope, verification);
    expect(payments.verifyAttempt(scope, verification)).toEqual(receipt);
    expect(receipt.status).toBe('CONFIRMED');
    expect(payments.pending(scope).events.filter(event => event.type === 'payment.captured')).toHaveLength(1);
    expect((await benefits()).vouchers).toHaveLength(0);
    return { event: eventFor('funding.confirmed'), captureId: observed.providerPaymentId };
  }

  return { food, payments, runner, gateway, pos, buyer, kitchen, finance, worker, courier, other, relay, issue,
    terms, voucher, orderId, id, key, order, payment, benefits, reconcile, day, queue, capture, context, eventFor, advance };
}

describe('W-05, W-19 and W-22 · PRD-13, 14, 32–34 and 36 · one funded lunch', () => {
  test('a lost POS acknowledgement recovers by lookup, duplicate readiness delivers once and releases one split', async () => {
    const h = await prepareOrder();
    const { event, captureId } = await h.capture();
    h.pos.admin.failNext('submit', 'AFTER_COMMIT');
    await Promise.all([h.food.consume(event, h.kitchen), h.food.consume(event, h.kitchen)]);
    expect(await h.order()).toMatchObject({ status: 'POS_PENDING', reviewOpen: false });
    expect((await h.payment()).status).toBe('CONFIRMED');
    expect(h.payments.pending(scope).refunds).toHaveLength(0);
    expect(h.payments.runPayouts(scope)).toHaveLength(0);
    expect(await h.food.outbox(h.relay)).toHaveLength(0);
    expect((await h.queue()).items).toHaveLength(0);
    expect(h.pos.admin.calls('submit')).toBe(1);
    expect(await h.reconcile()).toMatchObject({ status: 'ACCEPTED', reviewOpen: false });
    expect(h.pos.admin.calls('lookup')).toBe(1);
    expect((await h.payment()).status).toBe('COMMITTED');
    h.pos.admin.observe(h.orderId, 'READY');
    expect((await h.reconcile()).status).toBe('READY');
    expect(h.pos.admin.calls('submit')).toBe(1);
    await expect(call(h.food, h.buyer, 'getFoodPickupCode', { id: h.orderId })).rejects.toThrow('CONFLICT');

    const ready = await h.food.outbox(h.relay);
    expect(ready).toHaveLength(1);
    expect(ready[0].data).toEqual({ orderId: h.orderId, outletId: outlet, fulfilment: 'DESK' });
    await expect(h.runner.consume({ ...ready[0], campusid: 'east' }, h.worker)).rejects.toThrow('FORBIDDEN');
    const ids = await Promise.all([ready[0], ready[0], { ...ready[0], id: randomUUID() }]
      .map(e => h.runner.consume(e, h.worker)));
    const [id] = ids;
    if (!id) throw new Error('missing delivery');
    expect(ids).toEqual([id, id, id]);
    const [job] = (await h.queue()).items;
    expect((await h.queue()).items).toEqual([{ id, outletId: outlet, state: 'AVAILABLE', version: 1, action: 'CLAIM' }]);
    const destination = (who: Authority) => call(h.runner, who, 'getDeliveryDestination', { id });
    await expect(destination(h.courier)).rejects.toThrow('FORBIDDEN');
    const candidates = [h.courier, h.other];
    const claims = await Promise.allSettled(candidates.map(who =>
      call(h.runner, who, 'claimDelivery', { id, expectedVersion: job.version })));
    expect(claims.filter(c => c.status === 'fulfilled')).toHaveLength(1);
    const winner = claims.findIndex(c => c.status === 'fulfilled');
    const holder = candidates[winner];
    await expect(destination(candidates[1 - winner])).rejects.toThrow('FORBIDDEN');
    const location = await destination(holder);
    expect(location).toMatchObject({ orderId: h.orderId, desk: 'D1', tower: 'A', floor: '2' });
    const pickup = await call(h.runner, holder, 'pickUpDelivery', { id, expectedVersion: location.version });
    const viewer = h.issue('employee', h.orderId, ['runner-delivery.getDeliveryProgress'], h.buyer.principal);
    expect(await call(h.runner, viewer, 'getDeliveryProgress', { id: h.orderId })).toEqual(pickup);
    expect(h.payments.runPayouts(scope)).toHaveLength(0);

    const opId = randomUUID();
    const finish = () => call(h.runner, holder, 'completeDelivery', { id, expectedVersion: pickup.version }, opId);
    const [receipt, replay] = await Promise.all([finish(), finish()]);
    expect(receipt).toEqual(replay);
    await expect(destination(holder)).rejects.toThrow('FORBIDDEN');
    const completed = await h.runner.outbox(h.relay);
    expect(completed).toHaveLength(1);
    const { orderId, deliveryId, completedAt } = completed[0].data;
    expect(completed[0].data).toEqual({ orderId: h.orderId, deliveryId: id, completedAt: receipt.completedAt });
    await expect(h.food.consume({ ...completed[0], data: { ...completed[0].data, completedAt: '2026-12-16T06:00:00Z' } },
      h.kitchen)).rejects.toThrow('CONFLICT');
    expect((await h.order()).status).toBe('READY');
    for (const delivery of [completed[0], completed[0]]) {
      await h.food.consume(delivery, h.kitchen);
      expect(await h.runner.verifyDelivery({ ...scope, outletId: outlet, orderId }, deliveryId, completedAt, h.worker)).toBe(true);
      h.payments.deliveryCompleted(scope, orderId);
    }
    expect((await h.order()).status).toBe('DELIVERED');
    expect((await h.queue()).items).toEqual([]);

    const transfers = h.payments.runPayouts(scope);
    expect(transfers).toHaveLength(1);
    const transfer = transfers[0];
    expect(transfer.amountPaise).toBe(11_600);
    expect(h.payments.runPayouts(scope)).toHaveLength(0);
    const [payout] = (await call(h.payments, h.finance, 'getPartnerPayouts', { id: outlet })).items;
    const paid = valueOf(await h.gateway.submitInstruction(h.context(), {
      ...h.key, kind: 'PAYOUT', captureId, instructionId: transfer.instructionId, amountPaise: transfer.amountPaise,
      currency: 'INR', approvalId: 'approved-terms', payee: { kind: 'OUTLET', outletId: outlet },
      payoutId: payout.payoutId, termsId: payout.termsId, termsVersion: h.terms.version, dueAt: payout.dueAt,
    }));
    if (paid.status !== 'PROCESSED') throw new Error('missing transfer confirmation');
    // Separate synthetic statement evidence. A simulator payout response alone is not a bank settlement.
    const settle = () => h.payments.settleTransfer(scope, paid.instructionId, paid.amountPaise, 'bank-a', 'settlement-a');
    const settled = settle();
    expect(settle()).toEqual(settled);
    expect(settled.settledPaise).toBe(11_600);
    const report = await h.day();
    expect(report).toMatchObject({ collectedPaise: 16_000, benefitPaise: 0, refundedPaise: 0, payoutPaise: 11_600,
      feesPaise: 500, taxesPaise: 1_000, retainedPaise: 2_900, unexplainedCount: 0, status: 'OPEN' });
    expect(report.collectedPaise).toBe(report.payoutPaise + report.retainedPaise + report.taxesPaise + report.feesPaise);
    const trace = await call(h.payments, h.finance, 'getFinanceTrace', { id: h.id });
    expect(trace.entries.filter(e => e.debitAccount === 'gateway')).toHaveLength(1);
    expect(trace.entries.filter(e => e.creditAccount === 'bank')).toHaveLength(1);
    expect(h.gateway.admin.calls('startCheckout')).toBe(1);
    expect(h.gateway.admin.calls('submitInstruction')).toBe(1);
  });

  test('a definitive POS rejection after uncertainty reverses cash and restores the voucher exactly once', async () => {
    const h = await prepareOrder();
    const { event, captureId } = await h.capture();
    h.pos.admin.failNext('submit', 'AFTER_COMMIT');
    await h.food.consume(event, h.kitchen);
    expect((await h.order()).status).toBe('POS_PENDING');
    expect(h.payments.pending(scope).refunds).toHaveLength(0);
    h.pos.admin.observe(h.orderId, 'REJECTED');
    expect((await h.reconcile()).status).toBe('REJECTED');
    expect((await h.payment()).status).toBe('REVERSING');
    const refunds = h.payments.pending(scope).refunds;
    expect(refunds).toHaveLength(1);
    const [refund] = refunds;
    expect(refund.cashPaise).toBe(16_000);
    const reply = valueOf(await h.gateway.submitInstruction(h.context(), {
      ...h.key, instructionId: refund.refundId, captureId, amountPaise: refund.cashPaise, currency: 'INR',
      kind: 'REFUND', reversalId: refund.refundId, reason: 'POS_REJECTED', approvalId: refund.adjustmentId,
    }));
    if (reply.status !== 'PROCESSED') throw new Error('missing refund confirmation');
    const confirm = () => h.payments.confirmRefund(scope, refund.refundId, reply.amountPaise);
    const reversed = confirm();
    expect(confirm()).toEqual(reversed);
    await h.food.consume(h.eventFor('funding.reversed'), h.kitchen);
    await h.food.consume({ ...event, id: randomUUID() }, h.kitchen);
    expect((await h.order()).status).toBe('REJECTED');
    expect((await h.payment()).status).toBe('REVERSED');
    expect((await h.benefits()).vouchers).toMatchObject([{ voucherId: h.voucher.voucherId, remainingUses: 1 }]);
    expect(await h.day()).toMatchObject({ collectedPaise: 16_000, refundedPaise: 16_000, payoutPaise: 0 });
    expect(h.payments.runPayouts(scope)).toHaveLength(0);
    expect(await h.food.outbox(h.relay)).toHaveLength(0);
    expect((await h.queue()).items).toHaveLength(0);
    expect(h.pos.admin.calls('submit')).toBe(1);
    expect(h.gateway.admin.calls('submitInstruction')).toBe(1);
  });

  test('a pending attempt, another customer or an unrelated campus cannot release the order to POS', async () => {
    const h = await prepareOrder();
    const provisional = await h.payment();
    const unverified = envelope.parse({
      specversion: '1.0', id: randomUUID(), source: '/services/' + funding.name, type: 'funding.confirmed',
      subject: h.id, time: startedAt, datacontenttype: 'application/json', tenantid: scope.tenant, campusid: scope.campus,
      entityversion: provisional.version, correlationid: randomUUID(), causationid: h.key.attemptId,
      schemaversion: version, data: { sourceId: h.orderId, sourceType: 'FOOD', obligationId: h.id },
    });
    await expect(h.food.consume(unverified, h.kitchen)).rejects.toThrow('CONFLICT');
    for (const actor of [
      h.issue('employee', outlet, h.buyer.permissions, 'different-person'),
      h.issue('employee', 'another-outlet', h.buyer.permissions, h.buyer.principal),
      h.issue('employee', outlet, h.buyer.permissions, h.buyer.principal, { ...scope, tenant: 'other' }),
      h.issue('employee', outlet, h.buyer.permissions, h.buyer.principal, { ...scope, campus: 'other' }),
    ]) {
      await expect(call(h.food, actor, 'getFoodOrder', { id: h.orderId })).rejects.toThrow('FORBIDDEN');
      await expect(call(h.payments, actor, 'getPaymentIntent', { id: h.id })).rejects.toThrow(/NOT_FOUND|FORBIDDEN/);
    }
    expect((await h.order()).status).toBe('AWAITING_FUNDING');
    expect((await h.payment()).status).toBe('PENDING');
    expect(h.pos.admin.calls('submit')).toBe(0);
    const { event } = await h.capture();
    await expect(h.food.consume({ ...event, tenantid: 'other' }, h.kitchen)).rejects.toThrow('FORBIDDEN');
    await expect(h.food.consume({ ...event, campusid: 'other' }, h.kitchen)).rejects.toThrow('FORBIDDEN');
    expect(h.pos.admin.calls('submit')).toBe(0);
    await h.food.consume(event, h.kitchen);
    expect((await h.order()).status).toBe('ACCEPTED');
    expect(h.pos.admin.calls('submit')).toBe(1);
  });
});

test('PRD-13 a pre-receipt interruption retries only after lookup and a second unknown stays pending for review', async () => {
  const h = await prepareOrder();
  const { event } = await h.capture();
  h.pos.admin.failNext('submit', 'BEFORE_RECEIPT');
  await h.food.consume(event, h.kitchen);
  expect(h.pos.admin.calls('submit')).toBe(1);
  expect(h.pos.admin.calls('lookup')).toBe(0);
  h.pos.admin.failNext('submit', 'BEFORE_RECEIPT');
  expect((await h.reconcile()).status).toBe('POS_PENDING');
  expect(h.pos.admin.calls('lookup')).toBe(1);
  expect(h.pos.admin.calls('submit')).toBe(2);
  h.advance(60_001);
  expect(await h.reconcile()).toMatchObject({ status: 'POS_PENDING', reviewOpen: true });
  expect(h.pos.admin.calls('lookup')).toBe(2);
  expect(h.pos.admin.calls('submit')).toBe(2);
  expect((await h.order()).status).toBe('POS_PENDING');
  expect((await h.payment()).status).toBe('CONFIRMED');
  expect(h.gateway.admin.calls('startCheckout')).toBe(1);
  expect(h.payments.pending(scope).refunds).toHaveLength(0);
  expect(h.payments.runPayouts(scope)).toHaveLength(0);
  expect(await h.food.outbox(h.relay)).toHaveLength(0);
  expect((await h.queue()).items).toHaveLength(0);
});
