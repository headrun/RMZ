import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { z } from 'zod';
import { createPosAdapter } from '../../../services/partners/pos/index.mjs';
import { createMemoryStore, createRazorpayTestAdapter } from '../../../services/partners/razorpay/index.mjs';
import { inventoryIssues, inventoryRow, outletKey, payments, pos } from './contract.ts';

const at = '2026-12-16T06:00:00Z';
const scope = { tenantId: 'tenant-a', campusId: 'north', outletId: 'cafe-a' };
const key = { ...scope, vendor: 'demo-pos', interfaceVersion: 'v1', locationId: 'tower-a' };
const environment = 'SIMULATION';
const outlet = { ...key, accountId: 'terminal-a', environment };
const ticket = { route: outlet, orderId: 'meal-42', posReference: 'ticket-42' };
const policy = { lookup: 'ORIGINAL_REFERENCE', preventsDuplicates: true,
  cancellation: 'BEFORE_ACCEPTANCE', retryLimit: 1, reviewAfterMs: 60_000 };
const menu = pos.menu.output.parse({ route: outlet, asOf: at, version: 12,
  items: [{ sku: 'lunch', name: 'Lunch', pricePaise: 20_000, stock: 2 }] });
const order = pos.submit.input.parse({
  ...ticket, menuVersion: 12, obligationId: 'due-42', funding: 'CONFIRMED',
  grossPaise: 20_000, currency: 'INR', lines: [{ sku: 'lunch', quantity: 1, pricePaise: 20_000 }],
  channel: 'VISITOR_WEB', fulfilment: 'PICKUP',
});
const route = { tenantId: scope.tenantId, campusId: scope.campusId, environment,
  accountId: 'acc_Test', vendor: 'razorpay', interfaceVersion: 'v1' };
const attempt = { route, obligationId: order.obligationId, attemptId: 'attempt-42' };
const source = { sourceType: 'FOOD', sourceId: order.orderId, outletId: scope.outletId, mealEligible: true };
const checkout = { ...attempt, source, currency: 'INR', amountPaise: 16_000, method: 'UPI', channel: 'EMPLOYEE' };
const unknown = { status: 'UNKNOWN', retry: 'LOOKUP' };

test('Every normalized command and reply has a JSON Schema', () => {
  for (const { input, output } of [...Object.values(payments), ...Object.values(pos)]) {
    assert.ok(z.toJSONSchema(input).$schema);
    assert.ok(z.toJSONSchema(output).$schema);
  }
  for (const schema of [inventoryRow, outletKey]) assert.ok(z.toJSONSchema(schema).$schema);
});

test('W-23 · PRD-15 · one row per required interface, outlet and site even without credentials', () => {
  const row = inventoryRow.parse({
    ...key, commercialScope: 'PRE_SIGNOFF', scopeRecordId: 'signoff', accessAt: null, accountRef: null,
    policy, ownerId: 'owner', incidentContactRef: 'oncall', retestOwnerId: 'ops',
    sandbox: { status: 'UNTESTED' }, live: { status: 'UNTESTED' }, retest: { status: 'NOT_DUE' },
  });
  const passed = { status: 'PASSED', evidenceId: 'synthetic-sandbox', at };
  const covered = inventoryRow.parse({ ...row, accessAt: at, accountRef: 'test-account',
    sandbox: passed, live: { ...passed, evidenceId: 'synthetic-live' } });
  assert.deepEqual(inventoryIssues([key], [covered]), []);
  assert.match(inventoryIssues([key], [row])[0], /^UNVERIFIED/);
  assert.match(inventoryIssues([key], [{ ...covered, live: covered.sandbox }])[0], /^UNVERIFIED/);
  assert.match(inventoryIssues([key], [covered, covered])[0], /^DUPLICATE/);
  assert.match(inventoryIssues([key], [{ ...covered, commercialScope: 'CHANGE_PENDING' }])[0], /^SCOPE_REVIEW/);
  assert.match(inventoryIssues([key], [{ ...covered, retest: { status: 'UNTESTED' } }])[0], /^UNVERIFIED/);
  assert.deepEqual(inventoryIssues([], []), ['INVALID_ROSTER']);
  for (const field of Object.keys(key)) {
    assert.match(inventoryIssues([key, { ...key, [field]: 'other' }], [covered])[0], /^MISSING/);
  }
  assert.equal(pos.capabilities.output.safeParse({ ...policy, preventsDuplicates: false }).success, false);
  assert.equal(pos.capabilities.output.safeParse({ ...policy, lookup: 'UNAVAILABLE' }).success, false);
});

test('W-05/W-07 · PRD-13/33/34 · same prepaid cart for zero or residual cash, no counter or wallet', () => {
  assert.equal(payments.startCheckout.input.parse(checkout).amountPaise, order.grossPaise * 0.8);
  for (const change of [{ amountPaise: 0 }, { amountPaise: 1.5 }, { currency: 'USD' }, { method: 'WALLET' },
    { method: 'MEAL_CARD', source: { ...source, mealEligible: false } },
    { method: 'MEAL_CARD', source: { sourceType: 'BOOKING', sourceId: 'court' } }]) {
    assert.equal(payments.startCheckout.input.safeParse({ ...checkout, ...change }).success, false);
  }
  for (const change of [{ funding: 'PENDING' }, { fulfilment: 'DESK' }, { paymentMethod: 'COUNTER' },
    { grossPaise: 16_000 }, { guestPhone: 'forbidden' }, { lines: [...order.lines, ...order.lines] }]) {
    assert.equal(pos.submit.input.safeParse({ ...order, ...change }).success, false);
  }
  pos.submit.input.parse({ ...order, channel: 'EMPLOYEE', fulfilment: 'DESK' });
  pos.lookup.input.parse(ticket);
  pos.lookup.output.parse(unknown);
  pos.cancel.input.parse({ ...ticket, cancellationId: 'cancel-42', approvalId: 'policy-2' });
  pos.cancel.output.parse({ ...ticket, status: 'CANCELLED', posOrderId: 't42', eventId: 'e42' });
  assert.equal(pos.lookup.output.safeParse({ ...unknown, retry: 'RESUBMIT' }).success, false);
});

test('W-05 · PRD-34 · gateway swap, added meal provider and rollback preserve the original lookup binding', () => {
  const original = payments.lookupPayment.input.parse(attempt);
  for (const [vendor, method, flow] of [
    ['razorpay', 'UPI', 'HOSTED'], ['replacement', 'CARD', 'REDIRECT'],
    ['meal', 'MEAL_CARD', 'HOSTED'], ['razorpay', 'CARD', 'HOSTED'],
  ]) {
    const binding = payments.capabilities.input.parse({ ...route, vendor });
    const capabilities = payments.capabilities.output.parse({
      methods: [{ method, flow, minimumPaise: 100 }], partialRefund: false, refundAfterPayout: false,
      transferReversal: false, disputes: 'UNPROVEN',
    });
    const current = { route: binding, obligationId: 'due-' + method, attemptId: 'try-' + vendor + method };
    const request = payments.startCheckout.input.parse({ ...checkout, ...current, method });
    const offered = capabilities.methods.find(m => m.method === request.method);
    assert.ok(offered && offered.minimumPaise <= request.amountPaise);
    const launch = payments.startCheckout.output.parse({
      ...current, providerOrderId: 'ord-1', flow, checkoutHandle: 'opaque-1', expiresAt: '2026-12-16T06:03:00Z',
    });
    assert.ok('checkoutHandle' in launch && offered.flow === launch.flow);
    payments.lookupPayment.output.parse({ ...current, providerOrderId: 'ord-1', status: 'DECLINED' });
    assert.deepEqual(payments.lookupPayment.input.parse(original), attempt);
  }
  payments.startCheckout.output.parse(unknown);
  payments.lookupPayment.output.parse(unknown);
  assert.equal(payments.startCheckout.output.safeParse({ ...attempt, providerOrderId: 'ord-1', flow: 'NATIVE_SDK',
    checkoutHandle: 'opaque-1', expiresAt: at }).success, false);
});

test('W-22/W-23 · PRD-32/36 · distinct verified payout, dispute, release and linked post-payout corrections', () => {
  const paid = { route, obligationId: 'due-2', attemptId: 'attempt-2', captureId: 'cap-2' };
  const base = { ...paid, currency: 'INR', approvalId: 'finance-approval' };
  const partner = { ...base, dueAt: at, payoutId: 'payout-2', termsId: 'terms-2', termsVersion: 2,
    payee: { kind: 'OUTLET', outletId: scope.outletId } };
  const payout = payments.submitInstruction.input.parse({
    ...partner, kind: 'PAYOUT', instructionId: 'verified', amountPaise: 3_470_000,
  });
  const hold = payments.submitInstruction.input.parse({
    ...partner, kind: 'HOLD', instructionId: 'held', disputeId: 'case-1', amountPaise: 50_000,
  });
  assert.equal(payout.amountPaise + hold.amountPaise, 3_520_000);
  assert.notEqual(payout.instructionId, hold.instructionId);
  payments.submitInstruction.input.parse({ ...base, kind: 'RELEASE', instructionId: 'release',
    disputeId: 'case-1', holdInstructionId: hold.instructionId, amountPaise: hold.amountPaise });
  const reversal = { ...base, reversalId: 'correction-1', amountPaise: 10_000 };
  payments.submitInstruction.input.parse({ ...reversal, kind: 'REVERSE_TRANSFER', instructionId: 'adjust',
    transferInstructionId: payout.instructionId });
  const refund = { ...reversal, kind: 'REFUND', instructionId: 'refund', reason: 'CORRECTION' };
  payments.submitInstruction.input.parse(refund);
  assert.equal(payments.submitInstruction.input.safeParse({ ...refund, reason: 'TIMEOUT' }).success, false);
  assert.equal(payments.submitInstruction.input.safeParse({ ...payout, recipient: 'another-account' }).success, false);
  const lookup = payments.lookupInstruction.input.parse({ ...paid, instructionId: 'verified' });
  payments.submitInstruction.output.parse(unknown);
  payments.lookupInstruction.output.parse({ ...lookup, providerRef: 'payout-1', amountPaise: payout.amountPaise,
    currency: 'INR', status: 'FAILED' });
  payments.statement.input.parse({ route, from: at, until: '2026-12-17T06:00:00Z' });
  const row = { providerOrderId: 'ord-2', providerPaymentId: 'pay-2', providerRef: 'payout-1', rowId: 'line-1',
    kind: 'PAYOUT', amountPaise: payout.amountPaise, creditPaise: 0, debitPaise: payout.amountPaise,
    feesPaise: 0, taxPaise: 0, currency: 'INR' };
  const statement = (settlement: unknown) => ({ route, rows: [{ ...row, settlement }], nextCursor: null });
  payments.statement.output.parse(statement({ status: 'PENDING' }));
  assert.equal(payments.statement.output.safeParse(statement({ status: 'SETTLED' })).success, false);
  payments.statement.output.parse(statement({ status: 'SETTLED', bankRef: 'bank-1', settledAt: at, settlementId: 'setl-1' }));
});

// Cross the existing Test-mode prototypes with an in-process transport. No fetch or external account.
for (const outcome of ['READY', 'REJECTED'] as const) {
  test(`W-07/W-22 · PRD-13/15/32/36 · signed capture race, lost POS response, ${outcome} after lookup`, async () => {
    let time = Date.parse(at);
    const now = () => time;
    const local = { ...scope, orderId: order.orderId };
    const bill = { ...local, currency: order.currency, amountPaise: order.grossPaise };
    const capture = { entity: 'payment', id: 'pay_Sample', order_id: 'order_Sample', currency: 'INR',
      amount: bill.amountPaise, captured: true, status: 'captured', amount_refunded: 0, refund_status: null };
    const writes: string[] = [];
    let refundReceipt: string | undefined;
    function fetchImpl(url: string, options: { method: string; body?: string }) {
      const path = new URL(url).pathname;
      if (options.method === 'POST') writes.push(path);
      if (path === '/v1/orders') return Response.json({ ...JSON.parse(options.body!), entity: 'order',
        id: capture.order_id, status: 'created' });
      if (path === '/v1/payments/pay_Sample') return Response.json(capture);
      if (path === '/v1/payments/pay_Sample/refund') {
        refundReceipt = JSON.parse(options.body!).receipt;
        throw new Error('simulated lost response after commit');
      }
      if (path === '/v1/payments/pay_Sample/refunds' && refundReceipt) return Response.json({ items: [{
        entity: 'refund', id: 'rfnd_Sample', payment_id: capture.id, receipt: refundReceipt,
        status: 'processed', amount: capture.amount, currency: capture.currency,
      }] });
      throw new Error('unplanned request');
    }
    const settings = { ...route, keyId: 'rzp_test_Fixture', keySecret: 'fixture-only',
      webhookSecret: 'synthetic-only', checkoutConfigs: { standard: 'standard', mealCard: 'meal' },
      store: createMemoryStore(), now, fetchImpl };
    const api = createRazorpayTestAdapter(settings);
    const terminal = createPosAdapter({ scope, now, policy: {
      ...policy, supportsLookup: true, refundOnRejection: true, refundReviewAfterMs: 120_000,
    } });
    terminal.syncMenu({ ...scope, revision: menu.version, items: menu.items });
    const cart = { ...local, revision: menu.version, channel: 'visitor_web', lines: order.lines };
    assert.equal(terminal.quote(cart).amountPaise, terminal.quote({ ...cart, channel: 'app' }).amountPaise);
    assert.throws(() => terminal.quote({ ...cart, revision: 11 }), /Refresh/);
    assert.throws(() => terminal.quote({ ...cart, lines: [{ sku: 'lunch', quantity: 3 }] }), /unavailable/);
    for (const field of Object.keys(scope)) {
      assert.throws(() => terminal.quote({ ...cart, [field]: 'other' }), /scope/);
    }
    const { razorpayOrderId } = await api.createOrder(bill);
    terminal.startOrder({ ...cart, razorpayOrderId });
    const rawBody = Buffer.from(JSON.stringify({ entity: 'event', account_id: route.accountId,
      event: 'payment.captured', created_at: time / 1000, payload: { payment: { entity: capture } } }));
    const callback = { eventId: 'evt1', rawBody,
      signature: createHmac('sha256', settings.webhookSecret).update(rawBody).digest('hex') };
    await assert.rejects(api.acceptWebhook(local.orderId, { ...callback, signature: 'wrong' }), /invalid_signature/);
    const receive = () => api.acceptWebhook(local.orderId, callback);
    const deliveries = await Promise.all([receive(), receive()]);
    assert.equal(deliveries.filter(d => !d.duplicate).length, 1);
    assert.equal((await api.acceptWebhook(local.orderId, { ...callback, eventId: 'evt2' })).duplicate, true);
    assert.equal(terminal.getOrder(local).status, 'awaiting_payment');
    const paid = await api.getPayment(local.orderId, capture.id);
    payments.lookupPayment.output.parse({ ...attempt, providerOrderId: paid.razorpayOrderId,
      providerPaymentId: paid.paymentId, status: 'CAPTURED', amountPaise: paid.amountPaise,
      refundedPaise: paid.amountRefundedPaise, currency: paid.currency });
    const dispatch = terminal.payment(paid).commands;
    assert.equal(dispatch.length, 1);
    assert.equal(dispatch[0].type, 'dispatch_order');
    assert.deepEqual(terminal.payment(paid).commands, []);
    time += 5_000;
    const recovery = terminal.recover({ ...local, eventId: 'check1' });
    assert.equal(recovery.commands.length, 1);
    assert.equal(recovery.commands[0].type, 'lookup_order');
    assert.equal(recovery.order.pickupEligible, false);
    assert.equal(recovery.order.refund, null);
    const result = pos.lookup.output.parse({ ...ticket, status: outcome, eventId: 'pos1', posOrderId: 't42',
      ...(outcome === 'REJECTED' && { reasonCode: 'SOLD_OUT' }) });
    const answer = { ...local, status: result.status.toLowerCase(), posOrderId: 't42', eventId: 'pos1' };
    const resolved = terminal.orderStatus(answer);
    assert.deepEqual(terminal.orderStatus({ ...answer, eventId: 'pos2' }).commands, []);
    assert.equal(resolved.commands.length, 1);
    if (outcome === 'READY') {
      assert.equal(resolved.commands[0].type, 'issue_pickup_code');
      assert.equal(resolved.order.pickupEligible, true);
      assert.deepEqual(writes, ['/v1/orders']);
    } else {
      assert.equal(resolved.commands[0].type, 'request_refund');
      await assert.rejects(api.refund(resolved.commands[0]), /write_uncertain_reconcile/);
      const restarted = createRazorpayTestAdapter(settings);
      const refunded = terminal.refundStatus(await restarted.getRefund(local.orderId));
      assert.equal(refunded.order.refund, 'processed');
      const late = terminal.orderStatus({ ...answer, eventId: 'pos3', status: 'ready' });
      assert.equal(late.order.status, 'rejected');
      assert.equal(late.order.pickupEligible, false);
      assert.equal(late.order.payoutEligible, false);
      assert.equal(late.commands[0].type, 'manual_review');
      assert.deepEqual(writes, ['/v1/orders', '/v1/payments/pay_Sample/refund']);
    }
  });
}
