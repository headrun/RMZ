import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { domain as mobilityDomain } from '../../packages/contracts/mobility/index.ts';
import { domain as financeDomain } from '../../packages/contracts/payments-and-finance/index.ts';
import type { Payment } from '../../services/mobility/src/index.ts';
import { withDatabases } from '../postgres/harness.ts';
import { call } from './commerce-fixtures.ts';
import { evidenceId, exitDay, fee, parkingFixture, paymentDay, totals } from './parking-fixtures.ts';

async function exercise(h: ReturnType<typeof parkingFixture>, tagResult: 'CAPTURED' | 'DECLINED') {
  const { staff, employee, finance, worker, processor, area, site } = h;
  const entry = await call(h.mobility, staff, 'openParkingSession', {
    vehicleId: 'car1', bayId: 'b1', mode: 'SELF', proof: { method: 'CAMPUS_PASS', validationId: 'in-car1' },
  });
  const sessionId = entry.id;
  const id = entry.settlement.obligationId;
  h.moveTo(exitDay + 'T15:00:00+05:30');
  const ticket = await call(h.mobility, staff, 'requestParkingExit', {
    id: sessionId, expectedVersion: entry.version, proof: { method: 'FASTAG', observationId: 'out-car1' },
  });
  assert.equal(ticket.state, 'EXIT_REQUESTED');
  assert.deepEqual(ticket.settlement, {
    obligationId: id, state: 'PENDING', feePaise: fee, cashPaise: fee, benefitPaise: 0,
  });
  await h.project(sessionId);
  const owner = h.issue('mobility', sessionId, [
    'payments-and-finance.createPaymentIntent', 'payments-and-finance.startPaymentAttempt',
    'payments-and-finance.getPaymentIntent', 'payments-and-finance.recordFundingDecision',
  ]);
  const ref = { sourceType: 'PARKING', sourceId: sessionId } as const;
  const intent = await call(h.payments, owner, 'createPaymentIntent', ref);
  assert.equal(intent.obligationId, id);
  assert.equal(intent.cashDuePaise, fee);
  assert.deepEqual(await call(h.payments, owner, 'createPaymentIntent', ref), intent);
  const attemptKey = randomUUID();
  const automatic = { id, method: 'FASTAG', expectedVersion: intent.version } as const;
  await assert.rejects(call(h.payments, employee, 'startPaymentAttempt', automatic), /FORBIDDEN/);
  const tag = await call(h.payments, owner, 'startPaymentAttempt', automatic, attemptKey);
  assert.equal(tag.flow, 'AUTOMATIC');
  assert.equal(tag.attempt.status, 'PENDING');
  const waiting = await h.observation(tag, 'PENDING');
  const lookup = () => call(h.payments, employee, 'getPaymentIntent', { id });
  const session = () => h.session(sessionId);
  const restart = () => h.restart(sessionId);
  const trace = () => call(h.payments, finance, 'getFinanceTrace', { id });
  const day = (businessDay: string) => call(h.payments, finance, 'getDailyReconciliation', { businessDay });
  const cases = (businessDay: string) => call(h.payments, finance, 'getReconciliationExceptions', { businessDay });
  const recovery = async (...actions: string[]) => {
    const { recovery } = await h.pending();
    assert(recovery.every(item => item.obligationId === id));
    assert.deepEqual(recovery.map(item => item.action).sort(), actions.sort());
    const effects = (await h.work()).filter(item => item.type === 'request-payment' || item.type === 'escalate');
    const expected = ['REQUEST_PAYMENT', 'FINANCE_REVIEW'].filter(action => actions.includes(action));
    assert.deepEqual(effects.sort((a, b) => a.type.localeCompare(b.type)), expected.map(action => ({
      type: action === 'REQUEST_PAYMENT' ? 'request-payment' : 'escalate',
      sourceId: sessionId, obligationId: id, cashPaise: fee,
    })).sort((a, b) => a.type.localeCompare(b.type)));
  };

  // Authorization records an operational release only. Occupancy changes on confirmed departure.
  const release = { id: sessionId, expectedVersion: ticket.version, reason: 'PENDING_CONFIRMATION' } as const;
  const releaseKey = randomUUID();
  const authorized = await call(h.mobility, staff, 'releaseParking', release, releaseKey);
  assert.equal(authorized.state, 'EXIT_AUTHORISED');
  assert.deepEqual(authorized.settlement, ticket.settlement);
  await restart();
  assert.deepEqual(await call(h.mobility, staff, 'getMobilityOperation', { id: releaseKey }), {
    id: releaseKey, result: { state: 'COMMITTED', entityId: sessionId, version: authorized.version },
  });
  assert.deepEqual(await call(h.mobility, staff, 'releaseParking', release, releaseKey), authorized);
  await assert.rejects(call(h.mobility, staff, 'releaseParking',
    { ...release, reason: 'PROVIDER_TIMEOUT' }, releaseKey), /IDEMPOTENCY_CONFLICT/);
  await assert.rejects(call(h.mobility, staff, 'releaseParking', release), /VERSION_CONFLICT/);
  await assert.rejects(call(h.mobility, { ...staff, shiftId: randomUUID() }, 'releaseParking', release, releaseKey), /FORBIDDEN/);
  assert.deepEqual(await call(h.payments, owner, 'startPaymentAttempt', automatic, attemptKey), tag);
  const occupied = async () => (await call(h.mobility, staff, 'getParkingAvailability', {})).flexibleUsed;
  assert.equal(await occupied(), 1);
  const depart = () => h.mobility.run(worker, 'mobility.worker', s => s.confirmDeparture(site, sessionId));
  await assert.rejects(h.mobility.run(worker, 'mobility.worker',
    s => s.confirmDeparture({ ...site, campus: 'unassigned' }, sessionId)), /FORBIDDEN/);
  await depart();
  await depart();
  assert.equal(await occupied(), 0);
  assert.equal((await session()).state, 'EXITED');
  assert.deepEqual((await session()).settlement, ticket.settlement);

  // Relay only the committed scoped event. The first callback may have committed before disconnect.
  const exitEvent = () => h.event('mobility', 'parking.exit-authorised', sessionId);
  const event = await exitEvent();
  const exit = mobilityDomain.emits['parking.exit-authorised'].parse(event.data);
  assert.equal(event.causationid, releaseKey);
  assert.equal(event.entityversion, authorized.version);
  assert.deepEqual(exit, { sessionId, obligationId: id, settlement: 'PENDING' });
  const relay = () => h.payments.run(processor, 'payments-and-finance.parkingExit',
    s => s.parkingExit(area, exit.sessionId, exit.obligationId));
  await assert.rejects(h.payments.run(processor, 'payments-and-finance.parkingExit',
    s => s.parkingExit(area, 'other-session', id)), /FORBIDDEN/);
  await assert.rejects(h.payments.run(processor, 'payments-and-finance.parkingExit',
    s => s.parkingExit({ ...area, tenant: 'another-tenant' }, sessionId, id)), /FORBIDDEN/);
  assert.equal((await relay()).status, 'PENDING');
  await restart();
  assert.equal((await relay()).status, 'PENDING');
  await assert.rejects(h.verifyResult({ ...waiting, status: 'CAPTURED', accountId: 'another-account' }), /FORBIDDEN/);
  await assert.rejects(h.verifyResult({ ...waiting, status: 'CAPTURED', amountPaise: fee + 1 }), /FORBIDDEN/);
  assert.equal((await h.verifyResult(waiting)).status, 'PENDING');
  assert.deepEqual((await call(h.payments, employee, 'getPaymentMethods', { id })).methods, []);
  await assert.rejects(call(h.payments, employee, 'startPaymentAttempt',
    { id, method: 'UPI', expectedVersion: tag.version }), /CONFLICT/);
  await recovery('LOOKUP');
  assert.deepEqual((await trace()).entries, []);
  assert.equal((await cases(exitDay)).items[0].category, 'PENDING');
  assert.deepEqual(await h.outbox('payments-and-finance', 'funding.confirmed'), []);

  const apply = (payment: Payment) => h.mobility.run(worker, 'mobility.worker', s => s.applyFunding(site, payment));
  const close = async (businessDay: string) => call(h.payments, finance, 'closeReconciliationDay', {
    businessDay, expectedVersion: (await day(businessDay)).version,
  });

  async function collect() {
    if (tagResult === 'CAPTURED') {
      h.moveTo(exitDay + 'T17:30:00+05:30');
      return { started: tag, replay: () => call(h.payments, owner, 'startPaymentAttempt', automatic, attemptKey),
        businessDay: exitDay, previous: undefined };
    }
    // Only a verified decline creates a payment request for this debt.
    const decline = await h.observation(tag, 'DECLINED');
    const unpaid = await h.verifyResult(decline);
    assert.equal(unpaid.status, 'OPEN');
    assert.equal(unpaid.latestAttempt?.status, 'DECLINED');
    assert.equal(unpaid.receiptId, undefined);
    const outstanding = { source: 'PARKING', id: unpaid.sourceId, obligationId: unpaid.obligationId,
      cashPaise: unpaid.cashDuePaise, state: 'UNPAID' } as const;
    await assert.rejects(apply({ ...outstanding, obligationId: 'another-debt' }), /CONFLICT/);
    await apply(outstanding);
    await restart();
    assert.deepEqual(await h.verifyResult(decline), unpaid);
    await apply(outstanding);
    assert.equal((await session()).settlement.state, 'REQUESTED');
    await recovery('LOOKUP', 'REQUEST_PAYMENT');
    assert.deepEqual((await h.pending()).attempts, []);
    h.moveTo(exitDay + 'T21:00:00+05:30');
    const escalate = async () => {
      await h.mobility.run(worker, 'mobility.worker', s => s.escalateUnpaid(site, sessionId));
      await h.payments.run(processor, 'payments-and-finance.escalateParking', s => s.escalateParking(area, id));
    };
    await escalate();
    await escalate();
    assert.equal((await session()).settlement.state, 'ESCALATED');
    await recovery('LOOKUP', 'REQUEST_PAYMENT', 'FINANCE_REVIEW');
    const exceptions = (await cases(exitDay)).items;
    assert.equal(exceptions.length, 1);
    const due = exceptions[0];
    assert.equal(due.obligationId, id);
    assert.equal(due.category, 'UNPAID');
    assert.equal(due.amountPaise, fee);
    assert.equal((await day(exitDay)).status, 'BLOCKED');
    assert.deepEqual(await h.journal(id), []);
    h.authorizeEvidence(due.caseId);
    const documented = await call(h.payments, finance, 'documentFinanceException', {
      id: due.caseId, expectedVersion: due.version, evidenceId, ownerId: finance.principal,
      nextAction: 'FINANCE_REVIEW', nextActionAt: paymentDay + 'T05:30:00.000Z',
    });
    assert.equal(documented.status, 'DOCUMENTED');
    h.moveTo(paymentDay + 'T00:01:00+05:30');
    await restart();
    const previous = await close(exitDay);
    assert.deepEqual(previous, { businessDay: exitDay, version: previous.version, status: 'CLOSED', ...totals(0, fee) });
    assert.equal((await day(paymentDay)).carriedPaise, fee);
    assert.deepEqual((await cases(paymentDay)).items, [documented]);

    // The owner pays the outstanding obligation on the next business day. No second automatic debit.
    const other = h.issue('employee', site.resource, [...employee.permissions], 'another-person');
    await assert.rejects(call(h.mobility, other, 'getParkingSession', { id: sessionId }), /NOT_FOUND/);
    await assert.rejects(call(h.payments, other, 'getPaymentIntent', { id }), /FORBIDDEN/);
    assert.deepEqual((await call(h.payments, employee, 'getPaymentMethods', { id })).methods,
      [{ method: 'UPI', flow: 'REDIRECT' }]);
    const upi = { id, method: 'UPI', expectedVersion: unpaid.version } as const;
    const key = randomUUID();
    const started = await call(h.payments, employee, 'startPaymentAttempt', upi, key);
    assert.equal(started.obligationId, id);
    assert.notEqual(started.attempt.attemptId, tag.attempt.attemptId);
    assert.equal(started.attempt.amountPaise, fee);
    await assert.rejects(call(h.payments, employee, 'startPaymentAttempt', upi), /VERSION_CONFLICT/);
    return { started, replay: () => call(h.payments, employee, 'startPaymentAttempt', upi, key),
      businessDay: paymentDay, previous };
  }

  const { started, replay, previous, businessDay } = await collect();
  const captured = await h.observation(started, 'CAPTURED');
  const [confirmed, duplicate] = await Promise.all([h.verifyResult(captured), h.verifyResult(captured)]);
  assert.deepEqual(duplicate, confirmed);
  assert.equal(confirmed.status, 'CONFIRMED');
  assert(confirmed.receiptId);
  await restart();
  assert.deepEqual(await h.verifyResult(captured), confirmed);
  assert.deepEqual(await lookup(), confirmed);
  await assert.rejects(replay(), /UNKNOWN_OUTCOME/);
  const funding = await h.event('payments-and-finance', 'funding.confirmed', id);
  assert.deepEqual(financeDomain.emits['funding.confirmed'].parse(funding.data), { ...ref, obligationId: id });
  assert.equal(funding.entityversion, confirmed.version);
  assert.deepEqual(await call(h.payments, owner, 'getPaymentIntent', { id }), confirmed);
  const decision = { id, expectedVersion: confirmed.version, decisionId: funding.id, decision: 'COMMITTED' } as const;
  const ack = randomUUID();
  const [committed, repeated] = await Promise.all([
    call(h.payments, owner, 'recordFundingDecision', decision, ack),
    call(h.payments, owner, 'recordFundingDecision', decision),
  ]);
  assert.deepEqual(repeated, committed);
  assert.equal(committed.status, 'COMMITTED');
  assert.equal(committed.receiptId, confirmed.receiptId);
  const paid = { source: 'PARKING', id: committed.sourceId, obligationId: committed.obligationId,
    cashPaise: committed.cashDuePaise, state: 'SETTLED', receiptId: committed.receiptId } as const;
  await apply(paid);
  const settled = await session();
  assert.equal(settled.state, 'EXITED');
  assert.deepEqual(settled.settlement, { ...ticket.settlement, state: 'SETTLED', receiptId: confirmed.receiptId });
  await restart();
  assert.deepEqual(await call(h.payments, owner, 'recordFundingDecision', decision, ack), committed);
  assert.deepEqual(await call(h.payments, owner, 'recordFundingDecision', decision), committed);
  await assert.rejects(call(h.payments, owner, 'recordFundingDecision', { ...decision, decision: 'REJECTED' }), /CONFLICT/);
  await apply(paid);
  await assert.rejects(apply({ ...paid, receiptId: 'unrelated-receipt' }), /CONFLICT/);
  await assert.rejects(apply({ source: 'PARKING', id: sessionId, obligationId: id,
    cashPaise: fee, state: 'UNPAID' }), /CONFLICT/);
  assert.deepEqual(await h.verifyResult(captured), committed);
  assert.deepEqual(await relay(), committed);
  assert.deepEqual(await session(), settled);
  assert.deepEqual(await exitEvent(), event);
  assert.deepEqual(await h.event('payments-and-finance', 'funding.confirmed', id), funding);
  const capture = await h.event('payments-and-finance', 'payment.captured', id);
  assert.deepEqual(financeDomain.emits['payment.captured'].parse(capture.data), {
    obligationId: id, attemptId: captured.attemptId, amountPaise: fee, captureId: captured.providerRef,
  });
  if (previous) await recovery('LOOKUP', 'REQUEST_PAYMENT', 'FINANCE_REVIEW');
  else await recovery('LOOKUP');
  const remaining = await h.pending();
  assert.deepEqual(remaining.attempts, []);
  assert.deepEqual(remaining.refunds, []);

  // Compare the service trace with the independently stored SQL journal and closed days.
  const ledger = await trace();
  assert.deepEqual(ledger.obligation, committed);
  assert.equal(ledger.nextCursor, undefined);
  const expected = [
    { debit_account: 'gateway', credit_account: 'clearing', paise: fee, reference_id: captured.providerRef },
    { debit_account: 'clearing', credit_account: 'retained', paise: fee, reference_id: confirmed.receiptId },
  ];
  assert.deepEqual(ledger.entries.map(entry => ({
    debit_account: entry.debitAccount, credit_account: entry.creditAccount,
    paise: entry.amountPaise, reference_id: entry.referenceId,
  })), expected);
  assert.deepEqual(await h.journal(id), expected);
  assert.deepEqual((await cases(businessDay)).items, []);
  h.moveTo((previous ? '2028-02-03' : paymentDay) + 'T00:01:00+05:30');
  const reconciled = await close(businessDay);
  assert.deepEqual(reconciled, { businessDay, version: reconciled.version, status: 'CLOSED', ...totals(fee, 0) });
  await restart();
  if (previous) assert.deepEqual(await day(exitDay), previous);
  assert.deepEqual(await day(businessDay), reconciled);
  assert.deepEqual(await lookup(), committed);
  assert.deepEqual(await session(), settled);
}

void withDatabases(['mobility', 'payments-and-finance'], async db => {
  // Keep both campuses' records in the same service databases to exercise scope isolation.
  await exercise(parkingFixture(db, 'north', exitDay), 'CAPTURED');
  await exercise(parkingFixture(db, 'south', paymentDay), 'DECLINED');
  console.log('PASS parking release, late FASTag, outstanding recovery and reconciled days across two isolated databases');
});
