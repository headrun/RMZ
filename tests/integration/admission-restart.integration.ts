import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { workerPermission } from '../../services/events/src/index.ts';
import { withDatabases } from '../postgres/harness.ts';
import { admissionFixture, organiser, site } from './admission-fixtures.ts';
import { call, valueOf } from './commerce-fixtures.ts';

type Fixture = ReturnType<typeof admissionFixture>;
type Checkout = Awaited<ReturnType<Fixture['checkout']>>;

async function publish(h: Fixture, eventRef: string, capacity: number) {
  const now = Date.now();
  const time = (ms: number) => new Date(now + ms).toISOString();
  return call(h.events(undefined, await h.terms()), h.owner, 'createCampusEvent', {
    eventRef, title: 'Concert', venueId: 'hall', doorIds: ['north', 'east'], capacity, pricePaise: 20000,
    salesOpenAt: time(-60000), salesCloseAt: time(600000), admissionOpensAt: time(-30000),
    admissionClosesAt: time(900000), startsAt: time(800000), endsAt: time(1200000),
  });
}

async function relayDecision(h: Fixture, sale: Checkout, expected: 'COMMITTED' | 'EXPIRED') {
  const decisions = await sale.decisions();
  assert.equal(decisions.length, 1);
  const [decision] = decisions;
  assert.equal(decision.id, sale.obligationId);
  assert.equal(decision.decision, expected);
  // Lose the relay after Events commits, then again after Finance commits.
  await h.restart();
  assert.deepEqual(await sale.decisions(), decisions);
  const send = () => call(h.payments(), sale.agent, 'recordFundingDecision', decision, decision.decisionId);
  const result = await send();
  await h.restart();
  assert.deepEqual(await send(), result);
  assert.deepEqual(await call(h.payments(), sale.agent, 'recordFundingDecision', decision), result);
  return result;
}

async function checkIsolation(h: Fixture, sale: Checkout) {
  const id = sale.ticket.id;
  const source = await h.sourceFor(id);
  for (const area of [{ ...site, tenant: 'other' }, { ...site, campus: 'south' }]) {
    const foreign = h.issue('employee', h.buyer.resource, h.buyer.permissions, h.buyer.principal, area);
    await assert.rejects(call(h.events(), foreign, 'getEventRegistration', { id }), { code: 'NOT_FOUND' });
    await assert.rejects(call(source, foreign, 'getPaymentIntent', { id: sale.obligationId }), { code: 'NOT_FOUND' });
  }
  await assert.rejects(call(h.events(), h.guest, 'getEventRegistration', { id }), { code: 'NOT_FOUND' });
  await assert.rejects(call(source, h.guest, 'getPaymentIntent', { id: sale.obligationId }), { code: 'FORBIDDEN' });
  const stale = { ...h.buyer, grantVersion: h.buyer.grantVersion + 1 };
  await assert.rejects(call(h.events(), stale, 'getEventRegistration', { id }), { code: 'FORBIDDEN' });
  await assert.rejects(call(source, stale, 'getPaymentIntent', { id: sale.obligationId }), { code: 'FORBIDDEN' });
  const wrong = h.issue('organiser', 'other-company', h.owner.permissions, 'other-staff');
  await assert.rejects(call(h.events(), wrong, 'getOrganiserEventSales', { id: sale.ticket.eventId }),
    { code: 'FORBIDDEN' });
  await assert.rejects(call(h.payments(), wrong, 'getPartnerPayouts', { id: organiser }), { code: 'FORBIDDEN' });
  await assert.rejects(call(h.events(), wrong, 'validateEventTicket',
    h.present(sale.ticket.eventId, 'north', h.buyer.principal)), { code: 'FORBIDDEN' });
  await assert.rejects(sale.evidence(h.issue('events', 'another-ticket', sale.agent.permissions)), { code: 'FORBIDDEN' });
  await assert.rejects(h.events().run(h.issue('events-worker', 'elsewhere', [workerPermission]), workerPermission,
    s => s.paymentSource(site, id)), { code: 'NOT_FOUND' });
  assert.equal((await sale.currentTicket()).state, 'CONFIRMED');
}

async function paidAdmission(h: Fixture) {
  const listing = await publish(h, 'paid', 1);
  const sale = await h.checkout(listing, h.buyer);
  const { obligationId } = sale;
  await h.restart();
  assert.equal((await h.pending()).attempts[0].obligationId, obligationId);
  const receipt = await sale.capture();
  assert.equal(receipt.payment.status, 'CONFIRMED');
  assert.equal((await h.outbox('payment.captured', obligationId)).length, 1);
  assert.equal((await sale.currentTicket()).state, 'HELD');
  // Change the effective fee before delivering the original confirmation.
  // The historical Finance agreement must survive a cold read and settlement.
  const original = await sale.evidence();
  const renewal = await call(h.payments(), h.finance, 'setPartnerTerms', {
    id: organiser, expectedVersion: 1, approvalId: 'renewal', partnerKind: 'ORGANISER',
    partnerShareBps: 7500, dueBasis: 'POST_EVENT', delayDays: 1, rulesId: 'new-schedule',
    effectiveAt: new Date().toISOString(),
  });
  await h.restart();
  assert.deepEqual(await h.terms(), renewal);
  const confirmed = await sale.deliver('funding.confirmed');
  assert.deepEqual(confirmed.data, { sourceType: 'EVENT', sourceId: sale.ticket.id, obligationId });
  await h.restart();
  assert.deepEqual(await sale.deliver('funding.confirmed'), confirmed);
  assert.equal((await relayDecision(h, sale, 'COMMITTED')).status, 'COMMITTED');
  await checkIsolation(h, sale);

  await h.restart();
  const duties = [h.owner, h.colleague];
  const scans = listing.doorIds.map((door, i) => ({
    duty: duties[i], id: randomUUID(), input: h.present(listing.id, door, h.buyer.principal),
  }));
  const scan = async (entry: typeof scans[number]) => call(await sale.hydrated(), entry.duty,
    'validateEventTicket', entry.input, entry.id);
  const replies = await Promise.all(scans.map(scan));
  assert.deepEqual(replies.map(r => r.decision).sort(), ['ADMITTED', 'DUPLICATE']);
  const index = replies.findIndex(r => r.decision === 'ADMITTED');
  const winner = scans[index];
  await h.restart();
  // Status is the recovery path. A replay of the original receipt cannot read
  // another pass or cause a second business effect.
  const status = await call(h.events(), winner.duty, 'getEventOperation', {
    id: winner.id, operation: 'validateEventTicket',
  });
  assert.deepEqual(status.outcome, { status: 'SCANNED', ...replies[index] });
  assert.deepEqual(await scan(winner), replies[index]);
  await assert.rejects(scan({ ...winner, input: { ...winner.input, presentationRef: randomUUID() } }),
    { code: 'IDEMPOTENCY_CONFLICT' });
  const admitted = await h.outbox('ticket.admitted');
  assert.equal(admitted.length, 1);
  assert.equal(admitted[0].subject, sale.ticket.id);
  assert.deepEqual(admitted[0].data, { eventId: listing.id, organiserId: organiser, doorId: winner.input.doorId });
  assert(!JSON.stringify(admitted).includes(winner.input.presentationRef));
  assert.equal((await sale.currentTicket()).state, 'ADMITTED');

  const sales = await call(await sale.hydrated(), h.owner, 'getOrganiserEventSales', { id: listing.id });
  const payouts = await call(h.payments(), h.owner, 'getPartnerPayouts', { id: organiser });
  assert.equal(sales.bookedCount, 1);
  assert.equal(sales.grossPaise, 20000);
  assert.equal(payouts.items.length, 1);
  const [payout] = payouts.items;
  assert.equal(payout.obligationId, obligationId);
  assert.equal(payout.termsId, original.receipt.terms.termsId);
  assert.notEqual(payout.termsId, renewal.termsId);
  assert.equal(payout.payablePaise, 16000);
  assert.equal(payout.dueAt, new Date(Date.parse(listing.endsAt) + 2 * 86400000).toISOString());
  assert.equal(payout.settledPaise, 0);
  const receiptRow = sales.items[0].receipt;
  assert(receiptRow && receiptRow.terms.termsId === payout.termsId && receiptRow.payoutId === payout.payoutId);
  assert.equal(receiptRow.partnerPayablePaise, payout.payablePaise);
  assert(!JSON.stringify(sales).includes(h.buyer.principal));
  return sale;
}

async function refundOnce(h: Fixture, sale: Checkout, captureId: string) {
  const { attempt, gateway, context, obligationId } = sale;
  const refunds = (await h.pending()).refunds.filter(r => r.obligationId === obligationId);
  assert.equal(refunds.length, 1);
  const [refund] = refunds;
  assert.equal(refund.cashPaise, sale.ticket.pricePaise);
  const instruction = { ...attempt, captureId, instructionId: refund.refundId };
  gateway.admin.failNext('submitInstruction', 'AFTER_COMMIT');
  const lost = valueOf(await gateway.submitInstruction(context(), {
    ...instruction, amountPaise: refund.cashPaise, currency: 'INR', kind: 'REFUND',
    reason: 'EXPIRED', approvalId: refund.adjustmentId, reversalId: refund.refundId,
  }));
  assert.deepEqual(lost, { status: 'UNKNOWN', retry: 'LOOKUP' });
  await h.restart();
  assert.deepEqual((await h.pending()).refunds.filter(r => r.obligationId === obligationId), refunds);
  const reply = valueOf(await gateway.lookupInstruction(context(), instruction));
  assert(reply.status === 'PROCESSED');
  const confirm = () => h.payments().run(h.processor, 'payments-and-finance.confirmRefund',
    s => s.confirmRefund(site, refund.refundId, reply.amountPaise, reply.providerRef));
  const [first, duplicate] = await Promise.all([confirm(), confirm()]);
  assert.deepEqual(duplicate, first);
  assert.equal(first.status, 'REVERSED');
  await h.restart();
  assert.deepEqual(await confirm(), first);
  assert.equal(gateway.admin.calls('submitInstruction'), 1);
  const proof = valueOf(await gateway.lookupPayment(context(), attempt));
  assert(proof.status === 'CAPTURED' && proof.refundedPaise === sale.ticket.pricePaise);
  const reversed = await sale.deliver('funding.reversed');
  await h.restart();
  assert.deepEqual(await sale.deliver('funding.reversed'), reversed);
  assert.deepEqual(reversed.data, { sourceType: 'EVENT', sourceId: sale.ticket.id, obligationId,
    reversalId: refund.refundId, extent: 'FULL' });
  const registration = await sale.currentTicket();
  assert.equal(registration.state, 'EXPIRED');
  assert.equal(registration.funding, 'REVERSED');
  const payment = await call(await h.sourceFor(sale.ticket.id), sale.actor, 'getRefund', { id: refund.refundId });
  assert.deepEqual(payment, first);
  const trace = await call(h.payments(), h.finance, 'getFinanceTrace', { id: obligationId });
  assert.equal(trace.obligation.status, 'REVERSED');
  const captured = trace.entries.filter(r => r.debitAccount === 'gateway');
  const paidBack = trace.entries.filter(r => r.creditAccount === 'gateway');
  assert.equal(captured.length, 1);
  assert.equal(paidBack.length, 1);
  assert.equal(captured[0].referenceId, captureId);
  assert.equal(paidBack[0].amountPaise, captured[0].amountPaise);
  assert.equal(paidBack[0].referenceId, refund.refundId);
  assert.equal(paidBack[0].reverses?.journalId, captured[0].journalId);
}

async function latePayments(h: Fixture) {
  // Two independent cases share a deadline window. One payment succeeds on time
  // but its confirmation reaches Events late. The other rail captures after expiry.
  const listing = await publish(h, 'delayed', 2);
  const [delayed, late] = await Promise.all([h.buyer, h.guest].map(a => h.checkout(listing, a, 6000)));
  const captured = await delayed.capture();
  assert.equal(captured.payment.status, 'CONFIRMED');
  const deadline = Math.max(Date.parse(delayed.ticket.holdUntil), Date.parse(late.ticket.holdUntil));
  await delay(Math.max(0, deadline - Date.now() + 20));
  await h.restart();
  await h.events().run(h.worker, workerPermission, s => s.expireHolds());
  const lateResult = await late.capture();
  assert.equal(lateResult.payment.status, 'REVERSING');
  assert.equal((await h.outbox('funding.confirmed', late.obligationId)).length, 0);
  await delayed.deliver('funding.confirmed');
  assert.equal((await delayed.currentTicket()).funding, 'REVERSAL_PENDING');
  assert.equal((await relayDecision(h, delayed, 'EXPIRED')).status, 'REVERSING');
  assert.equal((await h.pending()).refunds.length, 2);
  const replacement = await call(h.events(), h.buyer, 'registerForEvent', {
    eventId: listing.id, expectedVersion: listing.version,
  });
  assert.notEqual(replacement.id, delayed.ticket.id);
  await refundOnce(h, delayed, captured.captureId);
  await refundOnce(h, late, lateResult.captureId);
  // A very old duplicate must neither revive the expired ticket nor touch its replacement.
  await delayed.deliver('funding.confirmed');
  assert.equal((await delayed.currentTicket()).funding, 'REVERSED');
  assert.deepEqual(await call(h.events(), h.buyer, 'getEventRegistration', { id: replacement.id }), replacement);
  for (const sale of [delayed, late]) {
    await assert.rejects(call(await sale.hydrated(), h.owner, 'validateEventTicket',
      h.present(listing.id, 'north', sale.actor.principal)), { code: 'FORBIDDEN' });
  }
  assert.equal((await h.pending()).refunds.length, 0);
  assert.equal((await h.outbox('payment.captured')).length, 3);
  assert.equal((await h.outbox('funding.confirmed')).length, 2);
  assert.equal((await h.outbox('funding.reversed')).length, 2);
  assert.equal((await h.outbox('ticket.admitted')).length, 1);
  assert.equal((await call(h.payments(), h.owner, 'getPartnerPayouts', { id: organiser })).items.length, 1);
}

void withDatabases(['events', 'payments-and-finance'], async db => {
  const h = admissionFixture(db);
  const approved = await call(h.payments(), h.finance, 'setPartnerTerms', {
    id: organiser, expectedVersion: 0, approvalId: 'approved', partnerKind: 'ORGANISER',
    partnerShareBps: 8000, dueBasis: 'POST_EVENT', delayDays: 2, rulesId: 'test-schedule',
    effectiveAt: new Date(Date.now() - 86400000).toISOString(),
  });
  await h.restart();
  assert.deepEqual(await h.terms(), approved);
  const admitted = await paidAdmission(h);
  await latePayments(h);
  assert.equal((await admitted.currentTicket()).state, 'ADMITTED');
  console.log('PASS PostgreSQL 16 · paid event, concurrent admission, late capture and refund recovery');
});
