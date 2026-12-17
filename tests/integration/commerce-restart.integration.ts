import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { envelope, type Authority } from '../../packages/contracts/index.ts';
import { withRecords, withScope } from '../../packages/db-core/src/index.ts';
import { createPostgresService as createFood } from '../../services/food-ordering/src/index.ts';
import { createPostgresService as createPayments, type Scope } from '../../services/payments-and-finance/src/index.ts';
import { createPostgresService as createRunner } from '../../services/runner-delivery/src/index.ts';
import { withDatabases } from '../postgres/harness.ts';
import { call, createCommerceFixture, outlet, valueOf } from './commerce-fixtures.ts';

const services = ['food-ordering', 'payments-and-finance', 'runner-delivery'] as const;
type Domain = typeof services[number];
type Databases = Parameters<Parameters<typeof withDatabases>[1]>[0];

// Only synthetic grants, configuration, keys and external simulator histories survive replacement.
// The three service factories get fresh pools. No service state or in-flight requests are transferred.
function connect(db: Databases, scope: Scope, keys: Record<Domain, Buffer>, now: number) {
  let payments: ReturnType<typeof createPayments>;
  let food: ReturnType<typeof createFood>;
  let runner: ReturnType<typeof createRunner>;
  const pending = () => payments.run(processor, 'payments-and-finance.pending', s => s.pending(scope));
  const fixture = createCommerceFixture(scope, () => now, {
    payments: () => payments, pending,
    lookup: (actor, id) => payments.run(actor, 'payments-and-finance.lookup', s => s.lookup(scope, 'FOOD', id)),
  });
  const { issue, current, worker, relay } = fixture;
  const processor = issue('payments-worker', scope.campus, [
    'payments-and-finance.pending', 'payments-and-finance.verifyAttempt', 'payments-and-finance.confirmRefund',
    'payments-and-finance.deliveryCompleted', 'payments-and-finance.runPayouts', 'payments-and-finance.settleTransfer',
  ]);
  const publisher = issue('outbox-publisher', scope.campus, ['payments-and-finance.publishFunding']);
  const verify = (actor: Authority, permission: string) => current(actor) && actor.permissions.includes(permission);
  const persistence = (name: Domain) => ({ pool: db[name].pool, verify, key: keys[name] });
  function build() {
    payments = createPayments(fixture.payments, persistence('payments-and-finance'));
    food = createFood({
      ...fixture.food, verifyDelivery: (ref, id, at) => runner.verifyDelivery(ref, id, at, worker),
    }, persistence('food-ordering'));
    runner = createRunner({
      ...fixture.runner, loadOrder: (ref, actor) => food.loadOrder(ref, actor),
    }, persistence('runner-delivery'));
  }
  build();
  async function restart() {
    for (const name of services) {
      const previous = db[name].pool;
      assert.notEqual(await db[name].restart(), previous);
      assert.equal(previous.ended, true);
    }
    build();
  }
  // Relay the committed CloudEvent verbatim. The scoped runtime login cannot bypass outbox RLS.
  async function outbox(name: Domain, topic: string) {
    const actor = name === 'payments-and-finance' ? publisher : relay;
    const permission = {
      'food-ordering': 'food-ordering.publishReadiness',
      'runner-delivery': 'runner-delivery.publishCompletions',
      'payments-and-finance': 'payments-and-finance.publishFunding',
    }[name];
    assert(verify(actor, permission));
    return withScope(db[name].pool, actor, async client => {
      const result = await client.query<{ envelope: unknown }>(
        'SELECT envelope FROM outbox_events WHERE event_type = $1', [topic]);
      return result.rows.map(row => {
        const event = envelope.parse(row.envelope);
        assert.equal(event.source, '/services/' + name);
        assert.equal(event.tenantid, scope.tenant);
        assert.equal(event.campusid, scope.campus);
        return event;
      });
    });
  }
  async function event(name: Domain, topic: string, subject: string) {
    const events = await outbox(name, topic);
    assert.equal(events.length, 1, 'Expected one committed ' + topic);
    assert.equal(events[0].subject, subject);
    return events[0];
  }
  async function checkLedger(id: string) {
    const { finance } = fixture;
    assert(verify(finance, 'payments-and-finance.getFinanceTrace'));
    const trace = await call(payments, finance, 'getFinanceTrace', { id });
    assert.equal(trace.nextCursor, undefined);
    // Check every public leg against the separate relational finance journal under the same grant.
    const rows = await withRecords(db['payments-and-finance'].pool, finance, 'payments-and-finance',
      keys['payments-and-finance'], async ({ client }) => (await client.query(`
        SELECT journal_id, leg_no, debit_account, credit_account, amount_paise, reference_id,
               reverses_journal_id, reverses_leg_no
          FROM finance_entries WHERE obligation_id = $1`, [id])).rows);
    assert.equal(rows.length, trace.entries.length);
    for (const entry of trace.entries) {
      const row = rows.find(r => r.journal_id === entry.journalId && r.leg_no === entry.legNo);
      assert(row);
      assert.equal(row.debit_account, entry.debitAccount);
      assert.equal(row.credit_account, entry.creditAccount);
      assert.equal(Number(row.amount_paise), entry.amountPaise);
      assert.equal(row.reference_id, entry.referenceId);
      assert.equal(row.reverses_journal_id, entry.reverses?.journalId ?? null);
      assert.equal(row.reverses_leg_no, entry.reverses?.legNo ?? null);
    }
    return trace.entries;
  }
  return {
    get payments() { return payments; }, get food() { return food; }, get runner() { return runner; },
    fixture, processor, pending, restart, event, outbox, checkLedger,
  };
}

async function exercise(db: Databases, keys: Record<Domain, Buffer>, reject: boolean) {
  // Identical local outlet, employee and runner names in two campuses of the same tenant.
  const scope = { tenant: 'tenant-a', campus: reject ? 'south' : 'north' };
  const now = Date.now() - 2_000;
  const h = connect(db, scope, keys, now);
  const { fixture, processor, pending, restart, event } = h;
  const { buyer, kitchen, courier, other, worker, relay, finance, pos } = fixture;
  const payouts = () => h.payments.run(processor, 'payments-and-finance.runPayouts', s => s.runPayouts(scope));
  const queue = () => call(h.runner, courier, 'listDeliveryJobs', {});
  const { terms, voucher, input, operationId, placed } = await fixture.place(h.food);
  const { orderId } = placed;
  const order = () => call(h.food, buyer, 'getFoodOrder', { id: orderId });
  const drain = () => h.food.drain(kitchen, orderId);
  const reconcile = async () => call(h.food, kitchen, 'reconcileFoodOrder', {
    id: orderId, expectedVersion: (await order()).version,
  });
  await restart();
  assert.deepEqual(await call(h.food, buyer, 'placeFoodOrder', input, operationId), placed);
  await assert.rejects(call(h.food, buyer, 'placeFoodOrder', {
    ...input, fulfilment: { mode: 'PICKUP' },
  }, operationId), /IDEMPOTENCY_CONFLICT/);
  const authoritative = await order();
  assert.equal(authoritative.status, 'AWAITING_FUNDING');
  assert.equal(authoritative.grossPaise, 20_000);
  const ref = fixture.projectOrder(authoritative);
  const intent = await call(h.payments, buyer, 'createPaymentIntent', { ...ref, voucherId: voucher.voucherId });
  const id = intent.obligationId;
  assert.equal(intent.discountPaise, 4_000);
  assert.equal(intent.cashDuePaise, 16_000);
  const payment = () => call(h.payments, buyer, 'getPaymentIntent', { id });
  const started = await call(h.payments, buyer, 'startPaymentAttempt', {
    id, method: 'MEAL_CARD', expectedVersion: intent.version,
  });
  const { key, gateway, context, checkout } = await fixture.openCheckout(terms, intent, started);
  assert('flow' in checkout);
  assert.equal(checkout.flow, 'HOSTED');
  await restart();
  assert.equal((await payment()).status, 'PENDING');
  assert.equal((await pending()).attempts[0].attempt.attemptId, key.attemptId);
  for (const area of [{ ...scope, tenant: 'other' }, { ...scope, campus: reject ? 'north' : 'south' }]) {
    const visitor = fixture.issue('employee', outlet, buyer.permissions, buyer.principal, area);
    await assert.rejects(call(h.food, visitor, 'getFoodOrder', { id: orderId }), /FORBIDDEN|NOT_FOUND/);
    await assert.rejects(call(h.payments, visitor, 'getPaymentIntent', { id }), /FORBIDDEN|NOT_FOUND/);
  }

  gateway.admin.observe(key.attemptId, 'CAPTURED');
  const proof = valueOf(await gateway.verifyReturn(context(), key, gateway.admin.checkoutReturn(key.attemptId)));
  assert.equal(proof.status, 'CAPTURED');
  const captureId = proof.providerPaymentId;
  const verification = {
    obligationId: id, attemptId: key.attemptId, accountId: proof.route.accountId,
    providerRef: captureId, amountPaise: proof.amountPaise, currency: proof.currency, status: proof.status,
  };
  const capture = () => h.payments.run(processor, 'payments-and-finance.verifyAttempt',
    s => s.verifyAttempt(scope, verification));
  const receipt = await capture();
  assert.equal(receipt.status, 'CONFIRMED');
  await restart();
  assert.deepEqual(await capture(), receipt);
  assert.equal((await pending()).attempts.length, 0);
  await event('payments-and-finance', 'payment.captured', id);
  const confirmed = await event('payments-and-finance', 'funding.confirmed', id);
  await h.food.consume(confirmed, kitchen);
  assert.equal(pos.admin.calls('submit'), 0);
  await restart();
  assert.deepEqual((await h.food.pending(kitchen)).map(x => [x.orderId, x.action]), [[orderId, 'DRAIN']]);
  await h.food.consume(confirmed, kitchen);
  pos.admin.failNext('submit', 'AFTER_COMMIT');
  await drain();
  await restart();
  assert.equal((await order()).status, 'POS_PENDING');
  assert.equal((await h.food.pending(kitchen))[0].action, 'LOOKUP');
  await drain();
  assert.equal(pos.admin.calls('submit'), 1);
  assert.equal((await payment()).status, 'CONFIRMED');
  assert.equal((await pending()).refunds.length, 0);
  assert.deepEqual(await payouts(), []);
  if (reject) pos.admin.observe(orderId, 'REJECTED');
  assert.equal((await reconcile()).status, reject ? 'REJECTED' : 'ACCEPTED');
  assert.equal(pos.admin.calls('lookup'), 1);
  // Lose the worker between deciding the outcome and dispatching it to Finance.
  await restart();
  assert.equal((await h.food.pending(kitchen))[0].action, 'DRAIN');
  await drain();
  await restart();
  assert.equal((await order()).reviewOpen, false);
  const businessDay = new Date(now + 19_800_000).toISOString().slice(0, 10);
  const day = () => call(h.payments, finance, 'getDailyReconciliation', { businessDay });

  if (reject) {
    assert.equal((await payment()).status, 'REVERSING');
    const { refunds } = await pending();
    assert.equal(refunds.length, 1);
    const [refund] = refunds;
    assert.equal(refund.cashPaise, 16_000);
    gateway.admin.failNext('submitInstruction', 'AFTER_COMMIT');
    const unknown = valueOf(await gateway.submitInstruction(context(), {
      ...key, captureId, instructionId: refund.refundId, amountPaise: refund.cashPaise, currency: 'INR',
      kind: 'REFUND', reversalId: refund.refundId, reason: 'POS_REJECTED', approvalId: refund.adjustmentId,
    }));
    assert.deepEqual(unknown, { status: 'UNKNOWN', retry: 'LOOKUP' });
    await restart();
    assert.deepEqual((await pending()).refunds, [refund]);
    const reply = valueOf(await gateway.lookupInstruction(context(), { ...key, captureId, instructionId: refund.refundId }));
    assert.equal(reply.status, 'PROCESSED');
    const confirm = () => h.payments.run(processor, 'payments-and-finance.confirmRefund',
      s => s.confirmRefund(scope, refund.refundId, reply.amountPaise, reply.providerRef));
    const reversed = await confirm();
    await restart();
    assert.deepEqual(await confirm(), reversed);
    await assert.rejects(h.payments.run(processor, 'payments-and-finance.confirmRefund', s =>
      s.confirmRefund(scope, refund.refundId, reply.amountPaise + 1, reply.providerRef)), /CONFLICT/);
    await assert.rejects(h.payments.run(processor, 'payments-and-finance.confirmRefund', s =>
      s.confirmRefund(scope, refund.refundId, reply.amountPaise, 'other-refund')), /CONFLICT/);
    const reversal = await event('payments-and-finance', 'funding.reversed', id);
    await h.food.consume(reversal, kitchen);
    await restart();
    await h.food.consume(reversal, kitchen);
    await h.food.consume({ ...confirmed, id: randomUUID() }, kitchen);
    assert.equal((await order()).status, 'REJECTED');
    assert.equal((await payment()).status, 'REVERSED');
    assert.equal((await pending()).refunds.length, 0);
    const benefits = await call(h.payments, buyer, 'getPaymentBenefits', ref);
    assert.deepEqual(benefits.vouchers.map(v => [v.voucherId, v.remainingUses]), [[voucher.voucherId, 1]]);
    assert.deepEqual(await payouts(), []);
    assert.deepEqual(await h.outbox('food-ordering', 'order.ready'), []);
    assert.deepEqual((await queue()).items, []);
    const entries = await h.checkLedger(id);
    const debits = entries.filter(e => e.debitAccount === 'gateway');
    const credits = entries.filter(e => e.creditAccount === 'gateway');
    assert.deepEqual(debits.map(e => [e.referenceId, e.amountPaise]), [[captureId, 16_000]]);
    assert.deepEqual(credits.map(e => [e.referenceId, e.amountPaise]), [[refund.refundId, 16_000]]);
    assert.deepEqual(credits[0].reverses, { journalId: debits[0].journalId, legNo: debits[0].legNo });
    const report = await day();
    assert.deepEqual([report.collectedPaise, report.refundedPaise, report.payoutPaise], [16_000, 16_000, 0]);
  } else {
    assert.equal((await payment()).status, 'COMMITTED');
    pos.admin.observe(orderId, 'READY');
    assert.equal((await reconcile()).status, 'READY');
    await restart();
    const ready = await event('food-ordering', 'order.ready', orderId);
    assert.deepEqual(await h.food.outbox(relay), [ready]);
    const deliveryId = await h.runner.consume(ready, worker);
    assert(deliveryId);
    await restart();
    assert.equal(await h.runner.consume(ready, worker), deliveryId);
    assert.equal(await h.runner.consume({ ...ready, id: randomUUID() }, worker), deliveryId);
    const jobs = (await queue()).items;
    assert.deepEqual(jobs.map(j => j.id), [deliveryId]);
    const claim = await call(h.runner, courier, 'claimDelivery', { id: deliveryId, expectedVersion: jobs[0].version });
    await restart();
    await assert.rejects(call(h.runner, other, 'getDeliveryDestination', { id: deliveryId }), /FORBIDDEN/);
    assert.equal((await call(h.runner, courier, 'getDeliveryDestination', { id: deliveryId })).orderId, orderId);
    const pickup = await call(h.runner, courier, 'pickUpDelivery', { id: deliveryId, expectedVersion: claim.version });
    assert.deepEqual(await payouts(), []);
    const completion = randomUUID();
    const finish = () => call(h.runner, courier, 'completeDelivery', {
      id: deliveryId, expectedVersion: pickup.version,
    }, completion);
    await restart();
    const delivered = await finish();
    await restart();
    assert.deepEqual(await finish(), delivered);
    const done = await event('runner-delivery', 'delivery.completed', deliveryId);
    assert.deepEqual(await h.runner.outbox(relay), [done]);
    assert.deepEqual(done.data, { orderId, deliveryId, completedAt: delivered.completedAt });
    const notify = async () => {
      await h.food.consume(done, kitchen);
      assert.equal((await order()).status, 'DELIVERED');
      await h.payments.run(processor, 'payments-and-finance.deliveryCompleted', s => s.deliveryCompleted(scope, orderId));
    };
    await notify();
    await restart();
    await notify();
    assert.deepEqual((await queue()).items, []);
    const transfers = await payouts();
    assert.equal(transfers.length, 1);
    const [transfer] = transfers;
    assert.equal(transfer.amountPaise, 11_600);
    await restart();
    assert.deepEqual(await payouts(), []);
    assert.deepEqual((await pending()).transfers, transfers);
    const [payout] = (await call(h.payments, finance, 'getPartnerPayouts', { id: outlet })).items;
    gateway.admin.failNext('submitInstruction', 'AFTER_COMMIT');
    const unknown = valueOf(await gateway.submitInstruction(context(), {
      ...key, kind: 'PAYOUT', captureId, instructionId: transfer.instructionId, amountPaise: transfer.amountPaise,
      currency: 'INR', approvalId: 'approved-terms', payee: { kind: 'OUTLET', outletId: outlet },
      payoutId: payout.payoutId, termsId: payout.termsId, termsVersion: terms.version, dueAt: payout.dueAt,
    }));
    assert.deepEqual(unknown, { status: 'UNKNOWN', retry: 'LOOKUP' });
    await restart();
    assert.deepEqual((await pending()).transfers, [transfer]);
    const reply = valueOf(await gateway.lookupInstruction(context(), {
      ...key, captureId, instructionId: transfer.instructionId,
    }));
    assert.equal(reply.status, 'PROCESSED');
    // A separate synthetic statement binds the simulated transfer to a settlement.
    gateway.admin.statement([{
      rowId: 'statement-a', kind: 'PAYOUT', currency: 'INR', amountPaise: 11_600, debitPaise: 11_600,
      creditPaise: 0, feesPaise: 0, taxPaise: 0, providerOrderId: proof.providerOrderId,
      providerPaymentId: captureId, providerRef: reply.providerRef,
      settlement: { status: 'SETTLED', settledAt: fixture.clock(), bankRef: 'bank-a', settlementId: 'settlement-a' },
    }]);
    const { rows } = valueOf(await gateway.statement(context(), {
      route: key.route, from: new Date(now - 1_000).toISOString(), until: new Date(now + 1).toISOString(),
    }));
    assert.equal(rows.length, 1);
    const [{ settlement, providerRef, amountPaise }] = rows;
    assert.equal(settlement.status, 'SETTLED');
    const settle = () => h.payments.run(processor, 'payments-and-finance.settleTransfer', s =>
      s.settleTransfer(scope, reply.instructionId, amountPaise, settlement.bankRef, settlement.settlementId, providerRef));
    const settled = await settle();
    assert.equal(settled.settledPaise, 11_600);
    await restart();
    assert.deepEqual(await settle(), settled);
    assert.equal((await pending()).transfers.length, 0);
    const entries = await h.checkLedger(id);
    assert.deepEqual(entries.filter(e => e.debitAccount === 'gateway').map(e => e.amountPaise), [16_000]);
    assert.deepEqual(entries.filter(e => e.creditAccount === 'bank').map(e => e.amountPaise), [11_600]);
    const report = await day();
    assert.deepEqual([report.collectedPaise, report.refundedPaise, report.payoutPaise, report.retainedPaise,
      report.feesPaise, report.taxesPaise, report.unexplainedCount], [16_000, 0, 11_600, 2_900, 500, 1_000, 0]);
  }
  assert.equal(pos.admin.calls('submit'), 1);
  assert.equal(gateway.admin.calls('startCheckout'), 1);
  assert.equal(gateway.admin.calls('submitInstruction'), 1);
  assert.equal(gateway.admin.calls('lookupInstruction'), 1);
}

void withDatabases([...services], async db => {
  const keys = { 'food-ordering': randomBytes(32), 'runner-delivery': randomBytes(32), 'payments-and-finance': randomBytes(32) };
  await exercise(db, keys, false);
  await exercise(db, keys, true);
  console.log('PASS private PostgreSQL 16 · commerce restart · one delivery and split, one rejected order and reversal');
});
