import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Authority, Input, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/payments-and-finance';
import { withRecords, type Pool } from '@rmz/db-core';
import { createPostgresService, type Options, type Source, type Verification, type VisitorPaymentEvidence } from '../src/index.ts';
import { member, proof } from './visitor-fixture.ts';

type Operation = keyof typeof domain.operations;
type Workers = Parameters<Parameters<ReturnType<typeof createPostgresService>['run']>[2]>[0];
const area = { tenant: 'synthetic', campus: 'east' };
const key = Buffer.alloc(32, 0xb2);
const order = { sourceId: 'food-8', sourceType: 'FOOD' as const };
function user(role: string, resource = area.campus, principal = role): Authority {
  return { ...area, role, resource, principal, sessionId: 'session', grantId: 'grant', grantVersion: 1,
    permissions: Object.values(domain.operations).map(o => o.permission) };
}
const employee = user('employee', 'cafe', 'buyer');
const food = user('food-ordering', order.sourceId);
const partner = user('outlet', 'cafe');
const finance = user('finance');
const worker = user('payments-worker');

export async function exercise(pool: Pool, restart: () => Promise<Pool>) {
  let now = Date.parse('2025-12-15T08:00:00Z');
  const item: Source = {
    ...area, ...order, payerId: employee.principal, payerRole: 'employee', resourceId: 'cafe',
    grossPaise: 5000000, accountId: 'provider-account', partnerId: 'cafe', awardPoints: 40,
    methods: ['UPI', 'MEAL_CARD'], mealEligible: true,
  };
  const sources = new Map([[item.sourceId, item]]);
  let evidenceForVisit: VisitorPaymentEvidence | undefined;
  const options: Options = {
    clock: () => now,
    source: (_scope, req) => sources.get(req.sourceId),
    visitorPayment: async () => evidenceForVisit,
    approveTerms: (_scope, req) => req.approvalId === 'approval',
    approveVoucher: () => 'DISCOUNT', onSchedule: () => true, verifyDay: () => true,
    verifyEvidence: () => true, refundDue: () => 10000,
    checkoutHandle: (_scope, _id, attempt) => 'checkout-' + attempt.attemptId,
  };
  let live = true;
  const connect = () => createPostgresService(options, { pool, key, verify: a => live && a.grantVersion === 1 });
  let service = connect();
  async function coldRestart() { pool = await restart(); service = connect(); }
  async function call<K extends Operation>(actor: Authority, operation: K, input: Input<K>,
    operationId: string = randomUUID(), instance = service): Promise<Output<K>> {
    return await instance.dispatch({ domain: domain.name, operation, input, authority: actor, tenant: actor.tenant,
      campus: actor.campus, correlationId: 'trace', operationId }) as Output<K>;
  }
  function run<T>(name: keyof Workers, work: (s: Workers) => T, instance = service) {
    const permission = domain.name + '.' + name;
    return instance.run({ ...worker, permissions: [permission] }, permission, work);
  }
  const terms = await call(finance, 'setPartnerTerms', { id: 'cafe', expectedVersion: 0, approvalId: 'approval',
    partnerKind: 'OUTLET', partnerShareBps: 8800, dueBasis: 'FULFILMENT', delayDays: 0,
    effectiveAt: '2025-12-01T00:00:00Z', rulesId: 'rule' });
  assert.equal((await call(partner, 'getPartnerTerms', { id: 'cafe' })).termsId, terms.termsId);
  const voucher = await call(user('tenant-admin'), 'issueVoucher', {
    issuanceId: 'issue', beneficiaryId: 'buyer', useFor: 'FOOD', resourceId: 'cafe', scheduleId: 's',
    validFrom: '2025-12-01T00:00:00Z', expiresAt: '2026-01-01T00:00:00Z', maxUses: 1,
    benefit: { kind: 'DISCOUNT', basisPoints: 2000 },
  });
  const input = { ...order, voucherId: voucher.voucherId };
  const op = randomUUID();
  const intent = await call(employee, 'createPaymentIntent', input, op);
  const id = intent.obligationId;
  assert.equal(intent.cashDuePaise, 4000000);
  await coldRestart();
  assert.deepEqual(await call(employee, 'createPaymentIntent', input, op), intent);
  assert.deepEqual(await call(employee, 'getFinanceOperation', { id: op }), { status: 'COMMITTED', resultId: id });
  await assert.rejects(call(employee, 'createPaymentIntent', order, op), /IDEMPOTENCY_CONFLICT/);
  assert.deepEqual(await call(employee, 'createPaymentIntent', input), intent);
  item.payerId = 'different';
  await assert.rejects(call(employee, 'createPaymentIntent', input, op), /FORBIDDEN/);
  item.payerId = employee.principal;
  for (const patch of [{ tenant: 'other' }, { campus: 'other' }, { resource: 'foreign' }, { principal: 'foreign' },
    { grantVersion: 2 }]) await assert.rejects(call({ ...employee, ...patch }, 'getPaymentIntent', { id }), /FORBIDDEN|NOT_FOUND/);
  live = false;
  await assert.rejects(call(employee, 'createPaymentIntent', input, op), /FORBIDDEN/);
  live = true;
  await assert.rejects(run('lookup', s => s.pending(area)), /FORBIDDEN/);
  await assert.rejects(run('lookup', s => s.lookup({ ...area, campus: 'other' }, 'FOOD', order.sourceId)), /FORBIDDEN/);
  const lookupPermission = 'payments-and-finance.lookup';
  const readAs = (actor: Authority) => service.run({ ...actor, permissions: [lookupPermission] }, lookupPermission,
    s => s.lookup(area, 'FOOD', order.sourceId));
  assert.deepEqual(await readAs(food), intent);
  await assert.rejects(readAs(employee), /FORBIDDEN/);

  assert.deepEqual(await call(employee, 'getPaymentMethods', { id }), {
    version: intent.version,
    methods: [{ method: 'UPI', flow: 'REDIRECT' }, { method: 'MEAL_CARD', flow: 'HOSTED' }],
  });
  const attempts = await Promise.allSettled([service, connect()].map(instance =>
    call(employee, 'startPaymentAttempt', { id, method: 'MEAL_CARD', expectedVersion: intent.version }, randomUUID(), instance)));
  const successes = attempts.filter(r => r.status === 'fulfilled');
  assert.equal(successes.length, 1);
  const attempt = successes[0].value.attempt;
  await coldRestart();
  assert.equal((await run('pending', s => s.pending(area))).attempts[0].attempt.attemptId, attempt.attemptId);
  const evidence: Verification = { obligationId: id, attemptId: attempt.attemptId, accountId: item.accountId,
    providerRef: 'provider-capture', currency: 'INR', amountPaise: attempt.amountPaise, status: 'CAPTURED' };
  await assert.rejects(run('verifyAttempt', s => {
    s.verifyAttempt(area, evidence);
    throw new Error('interrupted before commit');
  }), /UNAVAILABLE/);
  assert.equal((await call(employee, 'getPaymentIntent', { id })).status, 'PENDING');
  const [receipt, duplicate] = await Promise.all([service, connect()].map(instance =>
    run('verifyAttempt', s => s.verifyAttempt(area, evidence), instance)));
  assert.deepEqual(receipt, duplicate);
  assert.equal(receipt.status, 'CONFIRMED');
  await coldRestart();
  assert.equal((await call(employee, 'getPaymentIntent', { id })).latestAttempt?.status, 'CAPTURED');
  assert.deepEqual((await call(employee, 'getPaymentMethods', { id })).methods, []);
  assert.deepEqual(await run('verifyAttempt', s => s.verifyAttempt(area, evidence)), receipt);
  const sale = await call(food, 'recordFundingDecision', {
    id, expectedVersion: receipt.version, decision: 'POS_ACCEPTED', decisionId: 'pos-accept',
  });
  assert.equal((await call(employee, 'getPaymentBenefits', order)).availablePoints, 40);
  const payout = async () => (await call(partner, 'getPartnerPayouts', { id: 'cafe' })).items[0];
  await assert.rejects(call(user('outlet', 'other'), 'getPartnerPayouts', { id: 'cafe' }), /FORBIDDEN/);
  const payable = await payout();
  assert.equal(payable.payablePaise, 3520000);
  const held = await call(partner, 'openPayoutDispute', { id: payable.payoutId, expectedVersion: payable.version,
    contestedPaise: 50000, evidenceId: 'claim' });
  await coldRestart();
  const batches = await Promise.all([service, connect()].map(instance => run('runPayouts', s => s.runPayouts(area), instance)));
  assert.equal(batches.flat().length, 1);
  const [first] = batches.flat();
  assert.equal(first.amountPaise, 3470000);
  await coldRestart();
  assert.deepEqual(await run('runPayouts', s => s.runPayouts(area)), []);
  const settle = (instance = service) => run('settleTransfer', s =>
    s.settleTransfer(area, first.instructionId, first.amountPaise, 'bank', 'settlement', 'transfer'), instance);
  const settlements = await Promise.all([settle(), settle(connect())]);
  assert.deepEqual(settlements[0], settlements[1]);
  assert.equal((await payout()).settledPaise, 3470000);
  const date = { businessDay: '2025-12-15' };
  const [exception] = (await call(finance, 'getReconciliationExceptions', date)).items;
  await call(finance, 'documentFinanceException', { id: exception.caseId, expectedVersion: exception.version,
    ownerId: 'finance', evidenceId: 'claim', nextAction: 'FINANCE_REVIEW', nextActionAt: '2025-12-17T08:00:00Z' });
  const daily = await call(finance, 'getDailyReconciliation', date);
  assert.equal(daily.heldPaise, 50000);
  assert.equal(daily.carriedPaise, 50000);
  now += 86400000;
  const closed = await call(finance, 'closeReconciliationDay', { ...date, expectedVersion: daily.version });
  await call(finance, 'resolvePayoutDispute', {
    id: held.disputeId, expectedVersion: held.version, resolution: 'RELEASE', evidenceId: 'resolved',
  });
  const [remainder] = await run('runPayouts', s => s.runPayouts(area));
  assert.equal(remainder.amountPaise, 50000);
  await assert.rejects(run('settleTransfer', s =>
    s.settleTransfer(area, remainder.instructionId, 50000, 'bank', 'settlement', 'transfer')), /CONFLICT/);
  await run('settleTransfer', s => s.settleTransfer(area, remainder.instructionId, 50000, 'bank2', 'settlement2'));
  assert.equal((await payout()).settledPaise, 3520000);
  const request = { obligationId: id, adjustmentId: 'partial', expectedVersion: sale.version };
  const refunds = await Promise.all([service, connect()].map(instance =>
    call(finance, 'createRefund', request, randomUUID(), instance)));
  assert.equal(refunds[0].refundId, refunds[1].refundId);
  await coldRestart();
  const r = refunds[0];
  const finish = (instance = service) => run('confirmRefund', s => s.confirmRefund(area, r.refundId, 10000, 'provider-refund'), instance);
  await Promise.all([finish(), finish(connect())]);
  await coldRestart();
  assert.deepEqual(await call(finance, 'getDailyReconciliation', date), closed);
  assert.equal((await call(employee, 'getRefund', { id: r.refundId })).status, 'REVERSED');
  assert.equal((await call(employee, 'listMyPaymentActivity', {})).items.length, 2);
  const history = (await call(finance, 'getFinanceTrace', { id })).entries;
  assert.equal(history.filter(line => line.referenceId === 'provider-capture').length, 1);
  assert.equal(history.filter(line => line.debitAccount === 'partner-recovery').length, 1);
  assert.deepEqual((await run('pending', s => s.pending(area))).events.map(e => e.type),
    ['payment.captured', 'funding.confirmed', 'funding.reversed']);

  // Inspect the actual non-owner roles and transaction-local projections.
  await withRecords(pool, worker, domain.name, key, async ({ client }) => {
    const ledger = await client.query('SELECT * FROM finance_entries');
    assert.equal(ledger.rowCount, history.length);
    assert.ok(ledger.rows.every(row => row.debit_account !== row.credit_account && Number(row.amount_paise) > 0));
    const rows = await client.query('SELECT * FROM rmz_records');
    assert.equal(rows.rows.filter(row => row.collection === 'entries').length, history.length);
    assert.ok(rows.rows.every(row => !row.ciphertext.includes(Buffer.from('provider-capture'))));
    assert.equal((await client.query('SELECT * FROM funding_confirmations')).rowCount, 1);
    assert.equal((await client.query('SELECT * FROM payout_transfers')).rowCount, 2);
    assert.equal((await client.query('SELECT * FROM payment_refunds')).rowCount, 1);
    assert.equal((await client.query('SELECT * FROM outbox_events')).rowCount, 3);
  });
  for (const sql of ['UPDATE finance_entries SET amount_paise=1', 'DELETE FROM finance_entries',
    'INSERT INTO finance_entries SELECT * FROM finance_entries', 'INSERT INTO payout_transfers SELECT * FROM payout_transfers']) {
    await assert.rejects(withRecords(pool, worker, domain.name, key, async ({ client }) => { await client.query(sql); }),
      /permission denied|duplicate key/);
  }
  for (const change of [{ tenant: 'other' }, { campus: 'other', resource: 'other' }]) {
    await withRecords(pool, { ...worker, ...change }, domain.name, key, async ({ client }) => {
      assert.equal((await client.query('SELECT * FROM finance_entries')).rowCount, 0);
      assert.equal((await client.query('SELECT * FROM rmz_records')).rowCount, 0);
    });
  }

  // Release during a pending FASTag attempt. Unknown payment survives a pool restart.
  const parking = { sourceType: 'PARKING' as const, sourceId: 'session-1' };
  const mobile = user('mobility', parking.sourceId);
  const guest = user('visitor', parking.sourceId);
  sources.set(parking.sourceId, {
    ...area, ...parking, obligationId: 'mobility-session-obligation', resourceId: parking.sourceId, visit: member,
    payerId: guest.principal, payerRole: 'visitor',
    methods: ['FASTAG', 'UPI'], accountId: item.accountId, grossPaise: 500,
  });
  const parkingBill = await call(mobile, 'createPaymentIntent', parking);
  const parkingId = parkingBill.obligationId;
  const parkingSource = sources.get(parking.sourceId)!;
  evidenceForVisit = proof(guest, parkingSource, now);
  assert.deepEqual((await call(guest, 'getPaymentMethods', { id: parkingId })).methods,
    [{ method: 'UPI', flow: 'REDIRECT' }]);
  await assert.rejects(call(guest, 'createPaymentIntent', parking), /FORBIDDEN/);
  assert.equal(parkingId, 'mobility-session-obligation');
  const automatic = await call(mobile, 'startPaymentAttempt', { id: parkingId, method: 'FASTAG', expectedVersion: 1 });
  await run('parkingExit', s => s.parkingExit(area, parking.sourceId, parkingId));
  await coldRestart();
  await run('parkingExit', s => s.parkingExit(area, parking.sourceId, parkingId));
  assert.deepEqual((await run('pending', s => s.pending(area))).recovery.map(r => r.action), ['LOOKUP']);
  const declined = await run('verifyAttempt', s => s.verifyAttempt(area, {
    obligationId: parkingId, attemptId: automatic.attempt.attemptId, accountId: item.accountId,
    providerRef: 'declined', currency: 'INR', amountPaise: 500, status: 'DECLINED',
  }));
  await coldRestart();
  await run('escalateParking', s => s.escalateParking(area, parkingId));
  assert.deepEqual((await run('pending', s => s.pending(area))).recovery.map(r => r.action),
    ['LOOKUP', 'REQUEST_PAYMENT', 'FINANCE_REVIEW']);
  const limited = { ...guest, grantId: 'limited', sessionId: 'after-checkout' };
  evidenceForVisit = proof(limited, parkingSource, now, true);
  const retryKey = randomUUID();
  const retryInput = { id: parkingId, expectedVersion: declined.version, method: 'UPI' } as const;
  await assert.rejects(call(guest, 'startPaymentAttempt', retryInput), /FORBIDDEN/);
  const retry = await call(limited, 'startPaymentAttempt', retryInput, retryKey);
  await coldRestart();
  assert.deepEqual(await call(limited, 'startPaymentAttempt', retryInput, retryKey), retry);
  evidenceForVisit.grant.kind = 'RETURN';
  await assert.rejects(call(limited, 'startPaymentAttempt', retryInput, retryKey), /FORBIDDEN/);
  await assert.rejects(call(limited, 'getFinanceOperation', { id: retryKey }), /FORBIDDEN/);
  evidenceForVisit.grant.kind = 'PARKING_PAYMENT';
  assert.deepEqual(await call(limited, 'getFinanceOperation', { id: retryKey }),
    { status: 'COMMITTED', resultId: retry.attempt.attemptId });
  const charge: Verification = {
    obligationId: parkingId, attemptId: retry.attempt.attemptId, accountId: item.accountId,
    providerRef: 'recovered-parking', currency: 'INR', amountPaise: 500, status: 'CAPTURED',
  };
  await run('verifyAttempt', s => s.verifyAttempt(area, charge));
  assert.equal((await call(limited, 'getPaymentIntent', { id: parkingId })).status, 'CONFIRMED');
  await assert.rejects(call(limited, 'startPaymentAttempt', retryInput, retryKey), /UNKNOWN_OUTCOME/);

  // An active guest Food grant cannot borrow a sibling order even if its payer, campus and outlet match.
  const customer = user('visitor', member.memberId, guest.principal);
  const pickup = { sourceType: 'FOOD' as const, sourceId: 'visitor-order' };
  const meal: Source = { ...item, ...pickup, visit: member, payerRole: 'visitor', payerId: customer.principal,
    resourceId: member.memberId, grossPaise: 7500 };
  sources.set(meal.sourceId, meal);
  evidenceForVisit = proof(customer, meal, now);
  const guestOp = randomUUID();
  const mealBill = await call(customer, 'createPaymentIntent', pickup, guestOp);
  const mealId = mealBill.obligationId;
  const sibling = { ...pickup, sourceId: 'other-order' };
  sources.set(sibling.sourceId, { ...meal, ...sibling });
  await assert.rejects(call(customer, 'createPaymentIntent', sibling), /FORBIDDEN/);
  await coldRestart();
  assert.deepEqual(await call(customer, 'createPaymentIntent', pickup, guestOp), mealBill);
  assert.deepEqual((await call(customer, 'getPaymentMethods', { id: mealId })).methods,
    [{ method: 'UPI', flow: 'REDIRECT' }]);
  const prepare = { id: mealId, expectedVersion: 1, method: 'UPI' } as const;
  const paymentKey = randomUUID();
  let reads = 0;
  const revoked = createPostgresService({ ...options, visitorPayment: () => ++reads === 1 ? evidenceForVisit : undefined },
    { pool, key, verify: () => true });
  await assert.rejects(call(customer, 'startPaymentAttempt', prepare, paymentKey, revoked), /FORBIDDEN/);
  assert.equal(reads, 2);
  await coldRestart();
  assert.equal((await call(customer, 'getPaymentIntent', { id: mealId })).status, 'OPEN');
  assert.equal((await run('pending', s => s.pending(area))).attempts.length, 0);
  const recovered = await call(customer, 'startPaymentAttempt', prepare, paymentKey);
  assert.equal(recovered.attempt.amountPaise, meal.grossPaise);
  evidenceForVisit.grant.kind = 'ORDER';
  await assert.rejects(call(customer, 'startPaymentAttempt', prepare, paymentKey), /FORBIDDEN/);
  await assert.rejects(call(customer, 'getPaymentIntent', { id: mealId }), /FORBIDDEN/);
  await assert.rejects(call(customer, 'getFinanceOperation', { id: paymentKey }), /FORBIDDEN/);
  await assert.rejects(call(limited, 'getPaymentIntent', { id: mealId }), /FORBIDDEN/);

  // Reuse the same provider evidence in a different, independently authorised scope.
  // The encrypted records are disjoint. The account-wide SQL fence rejects the second credit.
  const other = { tenant: 'elsewhere', campus: 'west' };
  const copy = { ...parking, sourceId: 'session-2' };
  const foreign = { ...parkingSource, ...other, ...copy, resourceId: copy.sourceId };
  sources.set(copy.sourceId, foreign);
  const otherPayer = { ...guest, ...other, resource: copy.sourceId };
  const otherBill = await call({ ...mobile, ...other, resource: copy.sourceId }, 'createPaymentIntent', copy);
  const otherId = otherBill.obligationId;
  await assert.rejects(call(otherPayer, 'getPaymentIntent', { id: otherId }), /FORBIDDEN/);
  evidenceForVisit = proof(otherPayer, foreign, now);
  const nowPending = await call(otherPayer, 'startPaymentAttempt', { id: otherId, method: 'UPI', expectedVersion: 1 });
  const permission = 'payments-and-finance.verifyAttempt';
  await assert.rejects(service.run({ ...worker, ...other, resource: other.campus, permissions: [permission] },
    permission, s => s.verifyAttempt(other, { ...charge, obligationId: otherId, attemptId: nowPending.attempt.attemptId })),
  /CONFLICT/);
  await coldRestart();
  assert.equal((await call(otherPayer, 'getPaymentIntent', { id: otherId })).status, 'PENDING');
  await withRecords(pool, { ...worker, ...other, resource: other.campus }, domain.name, key, async ({ client }) => {
    assert.equal((await client.query('SELECT * FROM finance_entries')).rowCount, 0);
    assert.equal((await client.query('SELECT * FROM outbox_events')).rowCount, 0);
  });

  // A restarted worker must still see the exact final meter and tariff.
  // A different reading at the same price cannot recover the pending rail.
  const ev = { sourceId: 'metered-ev', sourceType: 'EV' as const };
  const driver = user('employee', 'ev-bays', employee.principal);
  const meter = { meterId: 'meter', providerSessionId: 'charging-session', tariffId: 'rate',
    startWh: 600, latestWh: 2100, ratePaisePerKwh: 1200, asOf: new Date(now).toISOString() };
  const evSource: Source = { ...area, ...ev, payerId: driver.principal, payerRole: 'employee',
    resourceId: driver.resource, accountId: 'provider-account', methods: ['CARD'], grossPaise: 1800,
    obligationId: 'ev-obligation', evMeter: meter };
  sources.set(ev.sourceId, evSource);
  now += 86_400_000;
  const openedEv = await call(driver, 'createPaymentIntent', ev);
  const evInput = { id: openedEv.obligationId, method: 'CARD' as const, expectedVersion: openedEv.version };
  const evKey = randomUUID();
  const evAttempt = await call(driver, 'startPaymentAttempt', evInput, evKey);
  await coldRestart();
  const original = await run('paymentInstruction', s => s.paymentInstruction(area, openedEv.obligationId));
  assert.deepEqual(original.source.evMeter, meter);
  assert.equal(original.intent.latestAttempt?.amountPaise, 1800);
  evSource.evMeter = { ...meter, meterId: 'changed' };
  await assert.rejects(call(driver, 'startPaymentAttempt', evInput, evKey), /CONFLICT/);
  evSource.evMeter = meter;
  evSource.outstandingOnly = true;
  await assert.rejects(call(driver, 'startPaymentAttempt', evInput, evKey), /UNKNOWN_OUTCOME/);
  assert.equal((await call(driver, 'getPaymentIntent', { id: openedEv.obligationId })).status, 'PENDING');
  evSource.outstandingOnly = false;
  assert.deepEqual(await call(driver, 'startPaymentAttempt', evInput, evKey), evAttempt);
  const evCapture: Verification = { accountId: evSource.accountId, currency: 'INR', providerRef: 'meter-capture',
    obligationId: openedEv.obligationId, attemptId: evAttempt.attempt.attemptId, status: 'CAPTURED', amountPaise: 1800 };
  const evReceipt = await run('verifyAttempt', s => s.verifyAttempt(area, evCapture));
  assert.equal(evReceipt.status, 'CONFIRMED');
  assert.deepEqual(await run('verifyAttempt', s => s.verifyAttempt(area, evCapture)), evReceipt);
  const evTrace = await call(finance, 'getFinanceTrace', { id: openedEv.obligationId });
  assert.deepEqual(evTrace.entries.map(entry => entry.amountPaise), [1800]);
}
