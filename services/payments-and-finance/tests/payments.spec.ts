import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import type { Authority, Input, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/payments-and-finance';
import { createService, type Source, type VisitorPayment } from '../src/index.ts';
import { member, proof } from './visitor-fixture.ts';

const scope = { tenant: 'tenant', campus: 'campus' };
const day = { businessDay: '2026-12-15' };
type Operation = keyof typeof domain.operations;
type Intent = Output<'getPaymentIntent'>;
type Attempt = Output<'startPaymentAttempt'>['attempt'];
function actor(role: string, resource = scope.campus, principal = role): Authority {
  return { ...scope, principal, role, resource, sessionId: 'session', grantId: 'grant', grantVersion: 1,
    permissions: Object.values(domain.operations).map(o => o.permission) };
}
const finance = actor('finance');
const admin = actor('tenant-admin');
const employee = actor('employee', 'outlet', 'buyer');
const visitor = actor('visitor', 'park', 'guest');
const organiser = actor('organiser', 'partner');
const outlet = actor('outlet', 'outlet');
const food = actor('food-ordering', 'order');
const order = { sourceId: 'order', sourceType: 'FOOD' as const };
const event = { sourceId: 'ticket', sourceType: 'EVENT' as const };
const booking = { sourceId: 'hold', sourceType: 'BOOKING' as const };
const parking = { sourceId: 'park', sourceType: 'PARKING' as const };
const schedule = {
  beneficiaryId: 'buyer', scheduleId: 'lunch', resourceId: 'outlet', useFor: 'FOOD' as const,
  validFrom: '2026-12-01T00:00:00Z', expiresAt: '2026-12-16T00:00:00Z',
  benefit: { kind: 'DISCOUNT' as const, basisPoints: 2000 }, maxUses: 1, issuanceId: 'grant-1',
};

function harness(visitorPayment?: VisitorPayment) {
  let now = Date.parse('2026-12-15T06:00:00Z');
  const changeTime = (iso: string) => { now = Date.parse(iso); };
  const sources = new Map<string, Source>();
  function add(source: Pick<Source, 'sourceId' | 'sourceType'> & Partial<Source>) {
    const record: Source = { ...scope, payerRole: 'employee', payerId: 'buyer', resourceId: 'outlet',
      accountId: 'account', grossPaise: 20000, methods: ['UPI', 'CARD', 'MEAL_CARD'], ...source };
    sources.set(source.sourceId, record);
    return record;
  }
  const item = add({ ...order, mealEligible: true, awardPoints: 16, paisePerPoint: 10 });
  const service = createService({
    visitorPayment,
    clock: () => now,
    source: (_scope, reference) => sources.get(reference.sourceId),
    approveTerms: (_, input) => ['approved', 'updated'].includes(input.approvalId),
    approveVoucher: (_, input) => input.beneficiaryId === 'buyer'
      ? (input.scheduleId === 'sponsored' ? 'REIMBURSED' : 'DISCOUNT') : undefined,
    onSchedule: (_, id) => id === 'lunch' || id === 'sponsored',
    refundDue: (_, request) => ({ ticket: 100000, excess: 4000001, rest: 3900000 })[request.adjustmentId],
    verifyDay: (_, r) => r.unexplainedCount === 0,
    verifySuccessor: (_, a, operation) => a.principal === 'assigned' && operation.originalActor === 'finance',
    verifyEvidence: (_, evidence) => evidence !== 'invalid',
    checkoutHandle: (_, _id, attempt) => 'handle-' + attempt.attemptId,
  });
  function call<K extends Operation>(a: Authority, operation: K, input: Input<K>, operationId: string = randomUUID()) {
    return service.dispatch({ domain: domain.name, operation, input, authority: a, tenant: a.tenant,
      campus: a.campus, correlationId: 'test', operationId }) as Promise<Output<K>>;
  }
  const start = (intent: Intent, method: Attempt['method'] = 'UPI', a = employee) =>
    call(a, 'startPaymentAttempt', { id: intent.obligationId, method, expectedVersion: intent.version });
  const verify = (attempt: Attempt, obligationId: string, status: 'CAPTURED' | 'DECLINED' | 'PENDING' | 'BILLED' = 'CAPTURED') =>
    service.verifyAttempt(scope, { obligationId, attemptId: attempt.attemptId, amountPaise: attempt.amountPaise,
      currency: 'INR', accountId: 'account', providerRef: 'provider-' + attempt.attemptId, status });
  const decision = (i: Intent, d: Input<'recordFundingDecision'>['decision'], a = food) =>
    call(a, 'recordFundingDecision', { id: i.obligationId, decision: d, decisionId: 'decision-' + d, expectedVersion: i.version });
  const terms = (partnerKind: 'OUTLET' | 'ORGANISER' = 'ORGANISER') =>
    call(finance, 'setPartnerTerms', {
      id: partnerKind === 'OUTLET' ? 'outlet' : 'partner', expectedVersion: 0, approvalId: 'approved', partnerKind,
      partnerShareBps: 8800, dueBasis: partnerKind === 'OUTLET' ? 'FULFILMENT' : 'POST_EVENT',
      delayDays: 0, effectiveAt: '2026-12-01T00:00:00Z', rulesId: 'terms-v1',
    });
  return { service, call, add, item, start, verify, decision, changeTime, terms };
}

describe('PRD-32 to 35 · source authority, one obligation and one funding effect', () => {
  test.each(['POS_ACCEPTED', 'POS_REJECTED'] as const)('one pending POS case retires on %s', async outcome => {
    const { call, service, start, verify, decision } = harness();
    const bill = await call(employee, 'createPaymentIntent', order);
    const paid = verify((await start(bill)).attempt, bill.obligationId);
    const notify = () => service.posReview(scope, order.sourceId, bill.obligationId);
    expect(() => service.posReview(scope, 'different-order', bill.obligationId)).toThrow();
    notify();
    notify();
    const cases = () => call(finance, 'getReconciliationExceptions', day);
    expect((await cases()).items).toEqual([expect.objectContaining({
      obligationId: bill.obligationId, category: 'PENDING', status: 'OPEN', amountPaise: 20000,
    })]);
    expect(service.pending(scope).refunds).toEqual([]);
    await decision(paid, outcome);
    notify();
    if (outcome === 'POS_REJECTED') {
      const [refund] = service.pending(scope).refunds;
      service.confirmRefund(scope, refund.refundId, refund.cashPaise);
    }
    expect((await cases()).items).toEqual([]);
  });

  test('scope, replays and lost acknowledgements remain isolated across changes and fresh service instances', async () => {
    const h = harness();
    const operationId = randomUUID();
    const submit = (who = employee) => h.call(who, 'createPaymentIntent', order, operationId);
    const [first, second] = await Promise.all([submit(), submit()]);
    expect(first).toEqual(second);
    expect(await h.call(employee, 'createPaymentIntent', order)).toEqual(first);
    await expect(h.call(employee, 'createPaymentIntent', { ...order, pointsToSpend: 1 }, operationId))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(submit({ ...employee, grantVersion: 2 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(submit({ ...employee, permissions: [] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const status = await h.call(employee, 'getFinanceOperation', { id: operationId });
    expect(status).toEqual({ status: 'COMMITTED', resultId: first.obligationId });
    const id = first.obligationId;
    for (const change of [{ tenant: 'another' }, { campus: 'another' }, { principal: 'other' },
      { resource: 'other' }, { role: 'finance' }]) {
      const other = { ...employee, ...change };
      await expect(h.call(other, 'getPaymentIntent', { id })).rejects.toThrow();
      await expect(h.call(other, 'getFinanceOperation', { id: operationId })).rejects.toThrow();
    }
    await expect(h.call(employee, 'getFinanceTrace', { id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(harness().call(employee, 'getPaymentIntent', { id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await h.call(employee, 'getPaymentIntent', { id })).toEqual(first);
    h.item.payerId = 'another';
    await expect(h.call(employee, 'getPaymentIntent', { id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('₹200 less 20%, declined meal card, same obligation retry, replayed capture and POS rejection', async () => {
    const { call, service, start, verify, decision } = harness();
    const coupon = await call(admin, 'issueVoucher', schedule);
    expect(await call(admin, 'issueVoucher', schedule)).toEqual(coupon);
    await expect(call(employee, 'issueVoucher', schedule)).rejects.toThrow();
    const i = await call(employee, 'createPaymentIntent', { ...order, voucherId: coupon.voucherId });
    expect(i).toMatchObject({ cashDuePaise: 16000, discountPaise: 4000, benefitPaise: 0 });
    const id = i.obligationId;
    const methods = await call(employee, 'getPaymentMethods', { id });
    expect(methods.methods).toContainEqual({ method: 'MEAL_CARD', flow: 'HOSTED' });
    const one = await start(i, 'MEAL_CARD');
    expect(one.checkoutHandle).toBeTruthy();
    const declined = verify(one.attempt, id, 'DECLINED');
    expect(declined.latestAttempt?.status).toBe('DECLINED');
    expect((await call(employee, 'getPaymentBenefits', order)).vouchers[0].remainingUses).toBe(1);
    const next = await start(declined, 'CARD');
    expect(verify(next.attempt, id, 'PENDING').status).toBe('PENDING');
    await expect(start(i, 'CARD')).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    const captured = verify(next.attempt, id);
    expect(verify(next.attempt, id)).toEqual(captured);
    expect(verify(next.attempt, id, 'DECLINED')).toEqual(captured);
    expect(captured.status).toBe('CONFIRMED');
    expect(service.pending(scope).events.map(e => e.type)).toEqual(['payment.captured', 'funding.confirmed']);
    const rejected = await decision(captured, 'POS_REJECTED');
    expect(rejected.status).toBe('REVERSING');
    expect(await decision(captured, 'POS_REJECTED')).toEqual(rejected);
    const refund = service.pending(scope).refunds[0];
    expect(refund.cashPaise).toBe(16000);
    expect(() => service.confirmRefund(scope, refund.refundId, 15000)).toThrow();
    const reversed = service.confirmRefund(scope, refund.refundId, 16000);
    expect(service.confirmRefund(scope, refund.refundId, 16000)).toEqual(reversed);
    await expect(decision(service.lookup(scope, 'FOOD', 'order'), 'POS_ACCEPTED')).rejects.toThrow();
    expect((await call(employee, 'getRefund', { id: refund.refundId })).status).toBe('REVERSED');
    expect(service.pending(scope).events.map(e => e.type)).toEqual(['payment.captured', 'funding.confirmed', 'funding.reversed']);
    expect(service.runPayouts(scope)).toEqual([]);
    const history = await call(employee, 'listMyPaymentActivity', { limit: 1 });
    expect(history.items[0].kind).toBe('REFUND');
    expect((await call(employee, 'listMyPaymentActivity', { cursor: history.nextCursor })).items[0].kind).toBe('PAYMENT');
    expect((await call({ ...employee, principal: 'other' }, 'listMyPaymentActivity', {})).items).toEqual([]);
  });

  test('last sponsored free use races two orders, gives one receipt without cash, and cannot be restored after expiry', async () => {
    const { call, service, add, decision, changeTime } = harness();
    const other = { ...order, sourceId: 'other' };
    add(other);
    const v = await call(admin, 'issueVoucher', { ...schedule, scheduleId: 'sponsored', benefit: { kind: 'FREE_USE' } });
    const results = await Promise.allSettled([order, other].map(o => call(employee, 'createPaymentIntent', { ...o, voucherId: v.voucherId })));
    expect(results.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const winner = results.find(r => r.status === 'fulfilled')!.value;
    expect(winner).toMatchObject({ benefitPaise: 20000, cashDuePaise: 0, status: 'CONFIRMED', receiptId: expect.any(String) });
    expect(service.pending(scope).events.map(e => e.type)).toEqual(['funding.confirmed']);
    expect((await call(employee, 'getPaymentMethods', { id: winner.obligationId })).methods).toEqual([]);
    changeTime('2026-12-16T06:00:00Z');
    const result = await decision(winner, 'POS_REJECTED', actor('food-ordering', winner.sourceId));
    expect(result.status).toBe('REVERSED');
    expect((await call(employee, 'getPaymentBenefits', order)).vouchers).toEqual([]);
    expect((await call(finance, 'getReconciliationExceptions', { businessDay: '2026-12-16' })).items[0].category).toBe('UNEXPLAINED');
  });

  test('earned points are spent once and restored on cancellation, with a deferred desk payout', async () => {
    const { call, service, start, item, add, verify, decision, terms } = harness();
    item.partnerId = 'outlet';
    item.requiresDelivery = true;
    await terms('OUTLET');
    const first = await call(employee, 'createPaymentIntent', order);
    const { attempt } = await start(first);
    const committed = await decision(verify(attempt, first.obligationId), 'POS_ACCEPTED');
    expect(committed.status).toBe('COMMITTED');
    expect(service.runPayouts(scope)).toEqual([]);
    service.deliveryCompleted(scope, order.sourceId);
    expect(service.runPayouts(scope)).toHaveLength(1);
    const next = { ...order, sourceId: 'second' };
    add({ ...next, paisePerPoint: 100, awardPoints: 5 });
    const balance = async () => (await call(employee, 'getPaymentBenefits', next)).availablePoints;
    expect(await balance()).toBe(16);
    await expect(call(employee, 'createPaymentIntent', { ...next, pointsToSpend: 17 })).rejects.toThrow();
    const i = await call(employee, 'createPaymentIntent', { ...next, pointsToSpend: 10 });
    expect(i.cashDuePaise).toBe(19000);
    expect(await balance()).toBe(6);
    const paid = verify((await start(i)).attempt, i.obligationId);
    const accepted = await decision(paid, 'POS_ACCEPTED', actor('food-ordering', next.sourceId));
    expect(await balance()).toBe(11);
    await decision(accepted, 'CANCELLED', actor('food-ordering', next.sourceId));
    const r = service.pending(scope).refunds[0];
    expect(service.confirmRefund(scope, r.refundId, 19000)).toMatchObject({ pointsRestored: 10, pointsReversed: 5 });
    expect(await balance()).toBe(16);
  });

  test('an expired hold remains expired when a late capture arrives', async () => {
    const { add, call, start, verify, service, decision, changeTime } = harness();
    add({ ...booking, expiresAt: '2026-12-15T06:01:00Z' });
    const b = await call(employee, 'createPaymentIntent', booking);
    await expect(start(b, 'MEAL_CARD')).rejects.toThrow();
    const req = await start(b);
    const id = b.obligationId;
    changeTime('2026-12-15T06:01:00Z');
    const pending = await call(employee, 'getPaymentIntent', { id });
    await decision(pending, 'EXPIRED', actor('bookings', booking.sourceId));
    expect(verify(req.attempt, id)).toMatchObject({
      status: 'REVERSING', capturedAt: '2026-12-15T06:01:00.000Z',
    });
    changeTime('2026-12-15T06:01:30Z');
    verify(req.attempt, id);
    expect(service.pending(scope).refunds).toHaveLength(1);
    const r = service.pending(scope).refunds[0];
    expect(r.reason).toBe('EXPIRED');
    expect(r.refundedAt).toBeUndefined();
    const refund = service.confirmRefund(scope, r.refundId, 20000);
    expect(refund.refundedAt).toBe('2026-12-15T06:01:30.000Z');
    changeTime('2026-12-15T06:02:00Z');
    expect(service.confirmRefund(scope, r.refundId, 20000)).toEqual(refund);
    expect((await call(employee, 'getPaymentIntent', { id })).capturedAt).toBe('2026-12-15T06:01:00.000Z');
    expect(service.pending(scope).events.map(e => e.type)).toEqual(['payment.captured', 'funding.reversed']);
    await expect(decision(service.lookup(scope, 'BOOKING', booking.sourceId), 'COMMITTED',
      actor('bookings', booking.sourceId))).rejects.toThrow();
  });

  test('a prepaid EV hold needs both the Mobility owner and the original deadline for expiry', async () => {
    const { add, call, start, verify, service, decision, changeTime } = harness();
    const ev = { sourceType: 'EV' as const, sourceId: 'ev-hold' };
    add({ ...ev, expiresAt: '2026-12-15T06:01:00Z', obligationId: 'ev-payment' });
    const bill = await call(employee, 'createPaymentIntent', ev);
    const confirmed = verify((await start(bill)).attempt, bill.obligationId);
    const mobility = actor('mobility', ev.sourceId);
    const prepaid = await decision(confirmed, 'COMMITTED', mobility);
    await expect(decision(prepaid, 'EXPIRED', mobility)).rejects.toThrow('CONFLICT');
    changeTime('2026-12-15T06:01:00Z');
    await expect(decision(prepaid, 'EXPIRED', actor('mobility', 'another'))).rejects.toThrow('FORBIDDEN');
    await decision(prepaid, 'EXPIRED', mobility);
    expect(service.pending(scope).refunds).toMatchObject([{ reason: 'EXPIRED', cashPaise: 20000 }]);
  });
});

describe('PRD-06/09 · vehicle release remains independent from money', () => {
  test('one automatic attempt, verified unpaid recovery only, visitor outstanding payment on original obligation', async () => {
    const { add, call, service, start, verify } = harness(() => evidence);
    const source = add({ ...parking, resourceId: 'park', payerRole: 'visitor', payerId: 'guest',
      visit: member, obligationId: 'park-bill',
      methods: ['FASTAG', 'UPI', 'HOST_BILLING'] });
    const evidence = proof(visitor, source, Date.parse('2026-12-15T06:00:00Z'), true);
    const mobility = actor('mobility', 'park');
    const intent = await call(mobility, 'createPaymentIntent', parking);
    const id = intent.obligationId;
    await expect(start(intent, 'FASTAG', visitor)).rejects.toThrow();
    const first = await start(intent, 'FASTAG', mobility);
    expect(first.flow).toBe('AUTOMATIC');
    source.outstandingOnly = true;
    service.parkingExit(scope, 'park', id);
    service.parkingExit(scope, 'park', id);
    expect(service.pending(scope).recovery.map(r => r.action)).toEqual(['LOOKUP']);
    expect((await call(visitor, 'getPaymentMethods', { id })).methods).toEqual([]);
    expect(() => service.parkingExit(scope, 'wrong', id)).toThrow();
    const declined = verify(first.attempt, id, 'DECLINED');
    service.parkingExit(scope, 'park', id);
    service.escalateParking(scope, id);
    service.escalateParking(scope, id);
    expect(service.pending(scope).recovery.map(r => r.action)).toEqual(['LOOKUP', 'REQUEST_PAYMENT', 'FINANCE_REVIEW']);
    expect((await call(visitor, 'getPaymentMethods', { id })).methods).toEqual([{ method: 'UPI', flow: 'REDIRECT' }]);
    const retry = await start(declined, 'UPI', visitor);
    const paid = verify(retry.attempt, id);
    expect(paid).toMatchObject({ obligationId: id, status: 'CONFIRMED' });
    expect((await call(finance, 'getReconciliationExceptions', day)).items).toHaveLength(0);
    expect(() => service.escalateParking(scope, id)).toThrow();
  });
  test('concurrent rails cannot double collect, host billing creates no gateway capture and rejects mismatched callback', async () => {
    const { add, call, service, start, verify, decision } = harness();
    const mobility = actor('mobility', 'park');
    add({ ...parking, methods: ['HOST_BILLING', 'FASTAG'] });
    const i = await call(mobility, 'createPaymentIntent', parking);
    const results = await Promise.allSettled([start(i, 'HOST_BILLING', mobility), start(i, 'FASTAG', mobility)]);
    expect(results.map(x => x.status)).toEqual(['fulfilled', 'rejected']);
    const r = results[0];
    if (r.status !== 'fulfilled') throw new Error('missing winner');
    const { attempt } = r.value;
    expect(() => verify(attempt, i.obligationId)).toThrow();
    expect(() => verify({ ...attempt, amountPaise: 1 }, i.obligationId, 'BILLED')).toThrow();
    const billed = verify(attempt, i.obligationId, 'BILLED');
    expect(service.pending(scope).events.map(e => e.type)).toEqual(['funding.confirmed']);
    const committed = await decision(billed, 'COMMITTED', mobility);
    await decision(committed, 'CANCELLED', mobility);
    expect(service.pending(scope).refunds).toEqual([]);
    expect(service.pending(scope).events.map(e => e.type)).toEqual(['funding.confirmed', 'funding.reversed']);
  });
});

async function eventSale() {
  const h = harness();
  const { add, terms, call, start, verify, decision } = h;
  add({ ...event, grossPaise: 4000000, partnerId: 'partner', eventEndsAt: '2026-12-15T08:00:00Z' });
  const t = await terms();
  const i = await call(employee, 'createPaymentIntent', event);
  const payment = verify((await start(i)).attempt, i.obligationId);
  const sold = await decision(payment, 'COMMITTED', actor('events', 'ticket'));
  const list = async () => (await call(organiser, 'getPartnerPayouts', { id: 'partner' })).items[0];
  return { ...h, t, sold, list };
}

describe('W-22/23/24 and PRD-32/36 · signed-off splits, exceptions, close and adjustments', () => {
  test('post-event split, hold ₹500, match ₹34,700, document carry and later resolve', async () => {
    const { call, service, sold, t, changeTime, list } = await eventSale();
    const original = await list();
    expect(original).toMatchObject({ payablePaise: 3520000, heldPaise: 0, instructedPaise: 0 });
    expect(await call(organiser, 'getPartnerTerms', { id: 'partner' })).toEqual(t);
    expect(await call(actor('events', 'partner'), 'getPartnerTerms', { id: 'partner', termsId: t.termsId })).toEqual(t);
    await expect(call(outlet, 'getPartnerPayouts', { id: 'partner' })).rejects.toThrow();
    await expect(call(actor('organiser', 'other'), 'getPartnerTerms', { id: 'partner' })).rejects.toThrow();
    expect(service.runPayouts(scope)).toEqual([]);
    const input = { id: original.payoutId, expectedVersion: original.version, contestedPaise: 50000, evidenceId: 'evidence' };
    await expect(call(organiser, 'openPayoutDispute', { ...input, contestedPaise: 3520001 })).rejects.toThrow();
    const dispute = await call(organiser, 'openPayoutDispute', input);
    expect(await call(organiser, 'openPayoutDispute', input)).toEqual(dispute);
    changeTime('2026-12-15T08:00:00Z');
    expect(service.runPayouts(scope, 'other-payout')).toEqual([]);
    const [tx] = service.runPayouts(scope);
    expect(tx.amountPaise).toBe(3470000);
    expect(service.runPayouts(scope)).toHaveLength(0);
    expect(() => service.settleTransfer(scope, tx.instructionId, 12, 'bank', 'settlement')).toThrow();
    const settled = service.settleTransfer(scope, tx.instructionId, tx.amountPaise, 'bank', 'settlement');
    expect(service.settleTransfer(scope, tx.instructionId, tx.amountPaise, 'bank', 'settlement')).toEqual(settled);
    expect(await list()).toMatchObject({ settledPaise: 3470000, heldPaise: 50000 });
    const { entries } = await call(finance, 'getFinanceTrace', { id: sold.obligationId });
    expect(entries.filter(e => e.debitAccount === 'clearing').reduce((n, row) => n + row.amountPaise, 0)).toBe(4000000);
    expect(entries.every(e => e.debitAccount !== e.creditAccount && e.amountPaise > 0)).toBe(true);
    const report = () => call(finance, 'getDailyReconciliation', day);
    expect(await report()).toMatchObject({ status: 'BLOCKED', retainedPaise: 480000, payoutPaise: 3470000,
      heldPaise: 50000, collectedPaise: 4000000 });
    const pending = (await call(finance, 'getReconciliationExceptions', day)).items[0];
    const followUp = { evidenceId: 'case', ownerId: 'owner', nextAction: 'FINANCE_REVIEW' as const, nextActionAt: '2026-12-17T08:00:00Z' };
    await call(finance, 'documentFinanceException', { id: pending.caseId, expectedVersion: pending.version, ...followUp });
    const unknown = service.reportDifference(scope, sold.obligationId, 'unmatched', 1);
    await expect(call(finance, 'documentFinanceException', { id: unknown.caseId, expectedVersion: 1, ...followUp })).rejects.toThrow();
    const blocked = await report();
    expect(blocked).toMatchObject({ unexplainedCount: 1, carriedPaise: 50000, status: 'BLOCKED' });
    changeTime('2026-12-16T06:00:00Z');
    await expect(call(finance, 'closeReconciliationDay', { ...day, expectedVersion: blocked.version })).rejects.toThrow();
    service.matchException(scope, unknown.caseId, 'match');
    const closed = await call(finance, 'closeReconciliationDay', { ...day, expectedVersion: (await report()).version });
    expect(closed).toMatchObject({ status: 'CLOSED', carriedPaise: 50000 });
    expect(await call(finance, 'closeReconciliationDay', { ...day, expectedVersion: 1 })).toEqual(closed);
    const resolve = { id: dispute.disputeId, expectedVersion: 1, evidenceId: 'decision', resolution: 'RELEASE' as const };
    await expect(call(organiser, 'resolvePayoutDispute', resolve)).rejects.toThrow();
    expect((await call(finance, 'resolvePayoutDispute', resolve)).status).toBe('RELEASED');
    const [remainder] = service.runPayouts(scope);
    expect(remainder.amountPaise).toBe(50000);
    const final = service.settleTransfer(scope, remainder.instructionId, 50000, 'bank-2', 'set-2');
    expect(final).toMatchObject({ heldPaise: 0, settledPaise: 3520000, settledAt: '2026-12-16T06:00:00.000Z' });
    expect(await report()).toEqual(closed);
  });

  test('partial refund after payout preserves historic transfer, caps cumulative refunds and links recovery', async () => {
    const { call, sold, changeTime, service, list } = await eventSale();
    changeTime('2026-12-15T10:00:00Z');
    const [tx] = service.runPayouts(scope);
    const paid = service.settleTransfer(scope, tx.instructionId, tx.amountPaise, 'bank', 'settled');
    const command = { obligationId: sold.obligationId, expectedVersion: sold.version, adjustmentId: 'ticket' };
    await expect(call(employee, 'createRefund', command)).rejects.toThrow();
    await expect(call(finance, 'createRefund', { ...command, adjustmentId: 'unapproved' })).rejects.toThrow();
    await expect(call(finance, 'createRefund', { ...command, adjustmentId: 'excess' })).rejects.toThrow();
    const refund = await call(finance, 'createRefund', command);
    expect(await call(finance, 'createRefund', command)).toEqual(refund);
    expect(service.pending(scope).refunds).toHaveLength(1);
    const result = service.confirmRefund(scope, refund.refundId, 100000);
    expect(result.status).toBe('REVERSED');
    const partial = service.lookup(scope, 'EVENT', 'ticket');
    expect(partial.status).toBe('PARTIALLY_REVERSED');
    expect((await list()).settledPaise).toEqual(paid.settledPaise);
    const final = await call(finance, 'createRefund', { ...command, expectedVersion: partial.version, adjustmentId: 'rest' });
    service.confirmRefund(scope, final.refundId, 3900000);
    expect(service.pending(scope).events.filter(e => e.type === 'funding.reversed').map(e => e.data)).toMatchObject([
      { extent: 'PARTIAL' }, { extent: 'FULL' },
    ]);
    expect(service.runPayouts(scope)).toHaveLength(0);
    const trace = (await call(finance, 'getFinanceTrace', { id: sold.obligationId })).entries;
    expect(trace.filter(row => row.reverses && row.creditAccount === 'gateway')).toHaveLength(2);
    expect(trace.filter(row => row.debitAccount === 'partner-recovery').reduce((sum, row) => sum + row.amountPaise, 0)).toBe(3520000);
  });
});

describe('provider ordering, cancellation and takeover', () => {
  test('a late duplicate collection is refunded separately without reversing the winning payment', async () => {
    const { call, start, verify, service, decision } = harness();
    const original = await call(employee, 'createPaymentIntent', order);
    const id = original.obligationId;
    const older = await start(original, 'CARD');
    const declined = verify(older.attempt, id, 'DECLINED');
    const winner = await start(declined, 'UPI');
    const captured = verify(winner.attempt, id);
    verify(older.attempt, id);
    verify(older.attempt, id);
    const extra = service.pending(scope).refunds;
    expect(extra).toHaveLength(1);
    expect(extra[0].adjustmentId).toBe(older.attempt.attemptId);
    service.confirmRefund(scope, extra[0].refundId, 20000);
    const current = await call(employee, 'getPaymentIntent', { id });
    expect(current).toMatchObject({ receiptId: captured.receiptId, status: 'CONFIRMED' });
    expect(service.pending(scope).events.map(e => e.type)).toEqual(['payment.captured', 'funding.confirmed', 'payment.captured']);
    await decision(current, 'POS_REJECTED');
    const [regular] = service.pending(scope).refunds;
    expect(regular.cashPaise).toBe(20000);
    service.confirmRefund(scope, regular.refundId, 20000);
    expect(service.lookup(scope, 'FOOD', 'order').status).toBe('REVERSED');
  });
  test('employment cleanup compensates pending funding only within the affected employment', async () => {
    const { item, add, call, service, start, verify } = harness();
    item.employmentId = 'leaving';
    const i = await call(employee, 'createPaymentIntent', order);
    const a = await start(i);
    add({ ...booking, employmentId: 'other-job', grossPaise: 0 });
    const court = await call(employee, 'createPaymentIntent', booking);
    service.employeeOffboarded(scope, 'buyer', 'leaving');
    service.employeeOffboarded(scope, 'buyer', 'leaving');
    await expect(call(employee, 'getPaymentIntent', { id: i.obligationId })).rejects.toThrow();
    expect(verify(a.attempt, i.obligationId).status).toBe('REVERSING');
    expect(service.pending(scope).refunds).toHaveLength(1);
    expect(() => service.bookingConfirmed(scope, 'other', court.obligationId)).toThrow();
    const committed = service.bookingConfirmed(scope, booking.sourceId, court.obligationId);
    expect(committed.status).toBe('COMMITTED');
    expect(service.bookingConfirmed(scope, booking.sourceId, court.obligationId)).toEqual(committed);
  });
  test('expired benefit-funded booking rejects a late commitment, and duplicate terms cannot change an approval', async () => {
    const { call, service, changeTime, add, terms } = harness();
    add({ ...booking, grossPaise: 0, expiresAt: '2026-12-15T06:01:00Z' });
    const held = await call(employee, 'createPaymentIntent', booking);
    changeTime('2026-12-15T06:01:01Z');
    expect(service.bookingConfirmed(scope, booking.sourceId, held.obligationId).status).toBe('REVERSED');
    expect(service.pending(scope).events.map(e => e.type)).toEqual(['funding.confirmed', 'funding.reversed']);
    expect(await terms()).toEqual(await terms());
    await expect(terms('OUTLET')).rejects.toThrow();
  });
  test('adjust only the disputed balance and retain dated fee and tax reversal evidence', async () => {
    const h = harness();
    const { item, call, service, start, verify, decision, terms } = h;
    item.partnerId = 'outlet';
    item.feesPaise = 110;
    item.taxesPaise = 213;
    await terms('OUTLET');
    const intent = await call(employee, 'createPaymentIntent', order);
    const sale = await decision(verify((await start(intent)).attempt, intent.obligationId), 'POS_ACCEPTED');
    const p = (await call(outlet, 'getPartnerPayouts', { id: 'outlet' })).items[0];
    expect(p.payablePaise).toBe(17315);
    const dispute = await call(outlet, 'openPayoutDispute', {
      id: p.payoutId, expectedVersion: 1, evidenceId: 'claim', contestedPaise: 50,
    });
    const resolution = await call(finance, 'resolvePayoutDispute', {
      id: dispute.disputeId, expectedVersion: 1, resolution: 'ADJUST', evidenceId: 'evidence',
    });
    expect(resolution.status).toBe('ADJUSTED');
    expect((await call(outlet, 'getPartnerPayouts', { id: 'outlet' })).items[0].payablePaise).toBe(17265);
    await decision(sale, 'CANCELLED');
    const [r] = service.pending(scope).refunds;
    service.confirmRefund(scope, r.refundId, r.cashPaise);
    const { entries } = await call(finance, 'getFinanceTrace', { id: intent.obligationId });
    expect(entries.filter(l => l.reverses).map(l => l.debitAccount)).toEqual(['refund-liability', 'retained', 'fees', 'taxes']);
    expect(service.runPayouts(scope)).toEqual([]);
  });
});

test('scoped operation lookup permits only the assigned successor and never guesses between reused IDs', async () => {
  const { call, add, start } = harness();
  const operationId = randomUUID();
  const command: Input<'setPartnerTerms'> = {
    id: 'outlet', expectedVersion: 0, approvalId: 'approved', partnerKind: 'OUTLET',
    partnerShareBps: 6000, dueBasis: 'FULFILMENT', delayDays: 1, effectiveAt: '2026-12-01T00:00:00Z', rulesId: 'r',
  };
  const terms = await call(finance, 'setPartnerTerms', command, operationId);
  const lookup = (principal: string) => call(actor('finance', 'campus', principal), 'getFinanceOperation', { id: operationId });
  await expect(lookup('unknown')).rejects.toThrow();
  expect(await lookup('assigned')).toEqual({ status: 'COMMITTED', resultId: terms.termsId });
  const first = await call(employee, 'createPaymentIntent', order, operationId);
  await call(employee, 'startPaymentAttempt', { id: first.obligationId, expectedVersion: first.version, method: 'CARD' }, operationId);
  expect(await call(employee, 'getFinanceOperation', { id: operationId })).toEqual({ status: 'REVIEW' });
  add({ ...booking, methods: [] });
  const unpaid = await call(employee, 'createPaymentIntent', booking);
  await expect(start(unpaid)).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('a late host receivable is corrected while the confirmed parking payment stays intact', async () => {
  const { call, add, verify, start, service } = harness();
  add({ ...parking, methods: ['HOST_BILLING', 'UPI'] });
  const p = await call(employee, 'createPaymentIntent', parking);
  const older = await start(p, 'HOST_BILLING', actor('mobility', 'park'));
  const declined = verify(older.attempt, p.obligationId, 'DECLINED');
  const retry = await start(declined);
  const receipt = verify(retry.attempt, p.obligationId);
  const duplicate = verify(older.attempt, p.obligationId, 'BILLED');
  expect(duplicate.receiptId).toBe(receipt.receiptId);
  expect(service.pending(scope).refunds).toHaveLength(0);
  const trace = await call(finance, 'getFinanceTrace', { id: p.obligationId });
  expect(trace.entries.at(-1)).toMatchObject({ creditAccount: 'host-receivable', amountPaise: 20000 });
});

test('changing future commercial terms leaves the prior sale and its settlement schedule untouched', async () => {
  const { call, list, changeTime, t } = await eventSale();
  const next = await call(finance, 'setPartnerTerms', {
    id: 'partner', expectedVersion: 1, approvalId: 'updated', partnerKind: 'ORGANISER',
    partnerShareBps: 7500, dueBasis: 'POST_EVENT', delayDays: 2, effectiveAt: '2026-12-16T00:00:00Z', rulesId: 'rules-2',
  });
  expect(await call(organiser, 'getPartnerTerms', { id: 'partner' })).toEqual(t);
  changeTime('2026-12-16T06:00:00Z');
  expect(await call(organiser, 'getPartnerTerms', { id: 'partner' })).toEqual(next);
  expect(await list()).toMatchObject({ termsId: t.termsId, payablePaise: 3520000, dueAt: '2026-12-15T08:00:00.000Z' });
});

test('missing source and checkout integrations fail closed without reserving a second attempt', async () => {
  const base = { domain: domain.name, authority: employee, correlationId: 'test', ...scope };
  const create = { ...base, operation: 'createPaymentIntent', operationId: randomUUID(), input: order };
  await expect(createService().dispatch(create)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  const source = harness().item;
  const partial = createService({ source: () => source });
  const opened = await partial.dispatch(create) as Intent;
  const attempt = {
    ...base, operation: 'startPaymentAttempt', operationId: randomUUID(),
    input: { id: opened.obligationId, method: 'UPI', expectedVersion: opened.version },
  };
  await expect(partial.dispatch(attempt)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(partial.lookup(scope, 'FOOD', 'order')).toEqual(opened);
  expect(partial.pending(scope).events).toEqual([]);
});

test('preassigned Mobility references survive retries without aliasing a parking session and an EV booking', async () => {
  const { call, add, service } = harness();
  const session = add({ ...parking, obligationId: 'mobility-reference' });
  const opened = await call(employee, 'createPaymentIntent', parking);
  expect(opened.obligationId).toBe('mobility-reference');
  const ev = { sourceType: 'EV' as const, sourceId: 'charging' };
  const charger = add({ ...ev, obligationId: session.obligationId });
  await expect(call(employee, 'createPaymentIntent', ev)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(service.lookup(scope, parking.sourceType, parking.sourceId)).toEqual(opened);
  charger.obligationId = 'ev-reference';
  expect((await call(employee, 'createPaymentIntent', ev)).obligationId).toBe('ev-reference');
  session.obligationId = 'swapped';
  await expect(call(employee, 'createPaymentIntent', parking)).rejects.toThrow();
  await expect(call(employee, 'getPaymentIntent', { id: opened.obligationId })).rejects.toThrow();
});

test('event evidence uses the captured amount and original date even when the seat expired before capture', async () => {
  const { add, call, service, start, verify, changeTime, terms } = harness();
  const contract = await terms();
  add({ ...event, partnerId: 'partner', expiresAt: '2026-12-15T06:01:00Z', eventEndsAt: '2026-12-15T08:00:00Z' });
  const held = await call(employee, 'createPaymentIntent', event);
  const attempt = await start(held);
  expect(() => service.eventEvidence(scope, event.sourceId)).toThrow();
  changeTime('2026-12-15T06:02:00Z');
  verify(attempt.attempt, held.obligationId);
  const evidence = service.eventEvidence(scope, event.sourceId);
  expect(evidence).toMatchObject({ saleAt: '2026-12-15T06:02:00.000Z', intent: { status: 'REVERSING' },
    receipt: { cashPaise: 20000, terms: { termsId: contract.termsId }, refundedCashPaise: 0, payoutId: null } });
  changeTime('2026-12-15T06:03:00Z');
  const [r] = service.pending(scope).refunds;
  service.confirmRefund(scope, r.refundId, r.cashPaise, 'refund');
  expect(service.eventEvidence(scope, event.sourceId)).toMatchObject({ saleAt: evidence.saleAt,
    intent: { status: 'REVERSED' }, receipt: { refundedCashPaise: 20000, payoutId: null } });
});
