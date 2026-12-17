import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { withDatabases } from '../postgres/harness.ts';
import { bookingFixture, site, tower } from './booking-fixtures.ts';
import { call, valueOf } from './commerce-fixtures.ts';

type Fixture = ReturnType<typeof bookingFixture>;
type Checkout = Awaited<ReturnType<Fixture['checkout']>>;

async function expire(h: Fixture, sale: Checkout) {
  const { slotId } = sale.held;
  assert.equal((await h.slot()).remaining, 0);
  await assert.rejects(call(h.bookings(), h.next.employee, 'createBookingHold', {
    bookingId: randomUUID(), slotId, expectedVersion: (await h.slot()).version,
  }), { code: 'CONFLICT' });
  await h.restart();
  assert.equal((await sale.payment()).status, 'PENDING');
  assert.equal((await h.pending()).attempts[0].attempt.attemptId, sale.attempt.attemptId);
  assert.deepEqual(await sale.vouchers(), []);
  const deadline = Date.parse(sale.held.expiresAt);
  await delay(Math.max(0, deadline - Date.now() + 25));
  await h.bookings().run(h.recovery, 'bookings.recovery', s => s.runExpiry(tower));
  await h.restart();
  const expired = await sale.booking();
  assert(expired.state === 'EXPIRED' && expired.recovery === 'PENDING');
  assert.equal((await h.slot()).remaining, 1);
  const queued = await h.decisions();
  assert.equal(queued.length, 1);
  assert.equal(queued[0].decision, 'EXPIRED');
  assert.equal(queued[0].ref.sourceId, sale.bookingId);
  assert.equal(queued[0].input, undefined);
  await sale.reconcile();
  const work = await h.decisions();
  assert.equal(work.length, 1);
  const action = work[0].input;
  assert(action && action.id === sale.obligationId && action.decision === 'EXPIRED');
  // Terminate both pools between recording the obligation revision and sending the decision.
  await h.restart();
  assert.deepEqual(await h.decisions(), work);
  const send = () => call(h.payments(), sale.owner, 'recordFundingDecision', action, action.decisionId);
  const closed = await send();
  assert.equal(closed.status, 'EXPIRED');
  await h.restart();
  assert.deepEqual(await send(), closed);
  // A new transport key must also converge on the original business decision.
  assert.deepEqual(await call(h.payments(), sale.owner, 'recordFundingDecision', action), closed);
  await sale.reconcile();
  assert.deepEqual(await h.decisions(), []);
  assert.equal((await sale.payment()).status, 'EXPIRED');
  assert.deepEqual((await h.pending()).refunds, []);
}

async function replace(h: Fixture, sale: Checkout) {
  const replacement = await h.checkout(h.next);
  assert.notEqual(replacement.bookingId, sale.bookingId);
  assert.equal(replacement.held.slotId, sale.held.slotId);
  assert.equal(replacement.intent.cashDuePaise, 20_000);
  assert.deepEqual(await replacement.vouchers(), []);
  await assert.rejects(call(h.bookings(), h.first.employee, 'getBooking', { id: replacement.bookingId }),
    { code: 'NOT_FOUND' });
  await assert.rejects(call(await replacement.sourceFor(), h.first.payer, 'getPaymentIntent',
    { id: replacement.obligationId }), { code: 'FORBIDDEN' });
  await assert.rejects(h.payments().run(sale.owner, 'payments-and-finance.lookup',
    s => s.lookup(site, 'BOOKING', replacement.bookingId)), { code: 'FORBIDDEN' });
  const capture = await replacement.capture();
  assert.equal(capture.receipt.status, 'CONFIRMED');
  assert(capture.receipt.receiptId);
  const notice = await replacement.deliver('funding.confirmed');
  await h.restart();
  assert.deepEqual(await replacement.deliver('funding.confirmed'), notice);
  const event = await h.confirmedBooking();
  assert.deepEqual(event, { bookingId: replacement.bookingId, obligationId: replacement.obligationId });
  const commit = () => h.payments().run(h.processor, 'payments-and-finance.bookingConfirmed',
    s => s.bookingConfirmed(site, event.bookingId, event.obligationId));
  const committed = await commit();
  assert.equal(committed.status, 'COMMITTED');
  await h.restart();
  assert.deepEqual(await commit(), committed);
  assert.deepEqual(await replacement.payment(), committed);
  assert.equal((await replacement.booking()).state, 'CONFIRMED');
  assert.equal((await h.slot()).remaining, 0);
  return replacement;
}

async function reverseLateCapture(h: Fixture, sale: Checkout) {
  const { gateway, context, attempt, obligationId } = sale;
  const { captureId, verifyCapture, receipt } = await sale.capture();
  assert.equal(receipt.status, 'REVERSING');
  assert.equal(receipt.receiptId, undefined);
  await h.restart();
  assert.deepEqual(await verifyCapture(), receipt);
  assert.equal((await h.fundingEvents('payment.captured', obligationId)).length, 1);
  assert.deepEqual(await h.fundingEvents('funding.confirmed', obligationId), []);
  assert.equal((await h.pending()).attempts.length, 0);
  const { refunds } = await h.pending();
  assert.equal(refunds.length, 1);
  const [refund] = refunds;
  assert.equal(refund.obligationId, obligationId);
  assert.equal(refund.cashPaise, 16_000);
  assert.equal(refund.benefitPaise, 0);
  await sale.reconcile();
  assert.deepEqual(await h.decisions(), []);
  const instruction = { ...attempt, captureId, instructionId: refund.refundId };
  gateway.admin.failNext('submitInstruction', 'AFTER_COMMIT');
  const lost = valueOf(await gateway.submitInstruction(context(), {
    ...instruction, amountPaise: refund.cashPaise, currency: 'INR', kind: 'REFUND',
    reason: 'EXPIRED', approvalId: refund.adjustmentId, reversalId: refund.refundId,
  }));
  assert.deepEqual(lost, { status: 'UNKNOWN', retry: 'LOOKUP' });
  await h.restart();
  assert.deepEqual((await h.pending()).refunds, refunds);
  const proof = valueOf(await gateway.lookupInstruction(context(), instruction));
  assert(proof.status === 'PROCESSED' && proof.amountPaise === refund.cashPaise);
  const confirm = () => h.payments().run(h.processor, 'payments-and-finance.confirmRefund',
    s => s.confirmRefund(site, refund.refundId, proof.amountPaise, proof.providerRef));
  const [one, two] = await Promise.all([confirm(), confirm()]);
  assert.equal(one.status, 'REVERSED');
  assert.deepEqual(one, two);
  await h.restart();
  assert.deepEqual(await confirm(), one);
  const reversal = await sale.deliver('funding.reversed');
  assert.deepEqual(reversal.data, { sourceType: 'BOOKING', sourceId: sale.bookingId, obligationId,
    reversalId: refund.refundId, extent: 'FULL' });
  await h.restart();
  assert.deepEqual(await sale.deliver('funding.reversed'), reversal);
  assert.equal((await verifyCapture()).status, 'REVERSED');
  assert.equal((await sale.payment()).status, 'REVERSED');
  const prior = await sale.booking();
  assert(prior.state === 'EXPIRED' && prior.recovery === 'REVERSED');
  assert.deepEqual(await call(await sale.sourceFor(), h.first.payer, 'getRefund', { id: refund.refundId }), one);
  assert.deepEqual((await h.pending()).refunds, []);
  assert.deepEqual(await h.decisions(), []);
  const rail = valueOf(await gateway.lookupPayment(context(), attempt));
  assert(rail.status === 'CAPTURED' && rail.refundedPaise === 16_000);
  assert.equal(gateway.admin.calls('startCheckout'), 1);
  assert.equal(gateway.admin.calls('submitInstruction'), 1);
  assert.equal(gateway.admin.calls('lookupInstruction'), 1);
  const trace = await call(h.payments(), h.finance, 'getFinanceTrace', { id: obligationId });
  assert.equal(trace.nextCursor, undefined);
  const debits = trace.entries.filter(leg => leg.debitAccount === 'gateway');
  const credits = trace.entries.filter(leg => leg.creditAccount === 'gateway');
  assert.deepEqual(debits.map(leg => [leg.referenceId, leg.amountPaise]), [[captureId, 16_000]]);
  assert.deepEqual(credits.map(leg => [leg.referenceId, leg.amountPaise]), [[refund.refundId, 16_000]]);
  assert.deepEqual(credits[0].reverses, { journalId: debits[0].journalId, legNo: debits[0].legNo });
  assert(!trace.entries.some(leg => leg.debitAccount === 'benefits' || leg.creditAccount === 'benefits'));
}

void withDatabases(['bookings', 'payments-and-finance'], async db => {
  const h = bookingFixture(db);
  const voucher = await h.prepare();
  const original = await h.checkout(h.first, voucher.voucherId, 6000);
  assert.equal(original.intent.grossPaise, 20_000);
  assert.equal(original.intent.benefitPaise, 4_000);
  assert.equal(original.intent.cashDuePaise, 16_000);
  await expire(h, original);
  // Finance must reject a benefits quote against an expired source. Verify
  // restoration through the same employee's next eligible hold, with no charge.
  await assert.rejects(original.vouchers(), { code: 'EXPIRED' });
  const eligible = await h.nextHold();
  assert.equal(eligible.held.resourceId, original.held.resourceId);
  assert.notEqual(eligible.held.slotId, original.held.slotId);
  const restored = await eligible.vouchers();
  assert.deepEqual(restored.map(v => [v.voucherId, v.remainingUses, v.version]), [[voucher.voucherId, 1, voucher.version + 2]]);
  const replacement = await replace(h, original);
  const winner = await replacement.booking();
  await reverseLateCapture(h, original);
  // A captured callback cannot reoccupy the unit or restore a benefit already returned at expiry.
  await assert.rejects(original.vouchers(), { code: 'EXPIRED' });
  assert.deepEqual(await eligible.vouchers(), restored);
  assert.deepEqual(await replacement.booking(), winner);
  assert.equal((await h.confirmedBooking()).bookingId, replacement.bookingId);
  assert.equal((await replacement.payment()).status, 'COMMITTED');
  assert.equal((await h.slot()).remaining, 0);
  await assert.rejects(call(h.bookings(), h.first.employee, 'confirmBooking', {
    bookingId: original.bookingId, expectedVersion: original.held.version, obligationId: original.obligationId,
  }), { code: 'EXPIRED' });
  assert.deepEqual(await h.decisions(), []);
  assert.deepEqual(await eligible.vouchers(), restored);
  console.log('PASS PostgreSQL 16 · booking expiry, last court reallocation, late capture, one voucher release and refund');
});
