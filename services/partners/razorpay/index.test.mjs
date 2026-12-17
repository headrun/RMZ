import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createMemoryStore, createRazorpayTestAdapter } from './index.mjs';

const scope = { campusId: 'north', tenantId: 'demo' };
const bill = { ...scope, outletId: 'cafe', orderId: 'lunch', amountPaise: 12000, currency: 'INR' };
const order = { id: 'order_ABC', entity: 'order', status: 'created', amount: 12000, currency: 'INR' };
const payment = { id: 'pay_DEF', entity: 'payment', order_id: order.id, status: 'captured',
  amount: 12000, currency: 'INR', captured: true, amount_refunded: 0, refund_status: null, email: 'hidden' };
const refund = { id: 'rfnd_123', entity: 'refund', payment_id: payment.id,
  amount: 12000, currency: 'INR', status: 'pending' };
const split = { id: 'trf_456', entity: 'transfer', source: payment.id, recipient: 'acc_Cafe',
  amount: 10000, currency: 'INR', status: 'processed', settlement_status: 'pending' };
const rejection = { ...bill, paymentId: payment.id, type: 'request_refund', policyApproved: true, reason: 'pos_rejected' };
const payout = { ...rejection, type: 'request_transfer', reason: 'pos_fulfilled', partnerPaise: 10000 };
const config = { ...scope, accountId: 'acc_Sample', keyId: 'rzp_test_Sample', keySecret: 'fixture-api',
  webhookSecret: 'fixture-hook', now: () => 1810000000000, routeAccounts: new Map([['outlet:cafe', 'acc_Cafe']]) };
const sign = (data, secret) => createHmac('sha256', secret).update(data).digest('hex');

function fixture(overrides = {}) {
  const calls = [];
  const responses = [];
  const store = createMemoryStore();
  function fetchImpl(url, options) {
    const call = { ...options, url, data: options.body && JSON.parse(options.body) };
    calls.push(call);
    const next = responses.shift();
    const result = typeof next === 'function' ? next(call) : next;
    return result instanceof Response ? result : Response.json(result);
  }
  const settings = { ...config, fetchImpl, store, ...overrides };
  const api = createRazorpayTestAdapter(settings);
  async function start(input = bill) {
    responses.push(({ data }) => ({ ...order, ...data }));
    return api.createOrder(input);
  }
  return { api, settings, calls, responses, start };
}

function delivery(mods = {}) {
  const rawBody = Buffer.from(JSON.stringify({ entity: 'event', event: 'payment.captured',
    account_id: config.accountId, created_at: config.now() / 1000, payload: { payment: { entity: payment } }, ...mods }, null, 2));
  return { rawBody, eventId: 'evt_1', signature: sign(rawBody, config.webhookSecret) };
}

test('test-only keys, explicit scope, integer paise and separate signing secrets', async () => {
  assert.throws(() => fixture({ keyId: 'rzp_live_Disallowed' }), /test_scope/);
  assert.throws(() => fixture({ webhookSecret: config.keySecret }), /separate_secrets/);
  assert.throws(() => fixture({ store: null }), /store_required/);
  const { api, calls } = fixture();
  for (const amountPaise of [99, -1, 100.5, '12000', Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(api.createOrder({ ...bill, amountPaise }), /invalid_amount/);
  }
  await assert.rejects(api.createOrder({ ...bill, currency: 'USD' }), /invalid_amount/);
  await assert.rejects(api.createOrder({ ...bill, tenantId: 'elsewhere' }), /scope_mismatch/);
  await assert.rejects(api.createOrder({ ...bill, mealCardEligible: true }), /meal_card_unavailable/);
  assert.equal(calls.length, 0);
});

test('Checkout configuration, receipt privacy, immutable price and scoped API authentication', async () => {
  const { api, calls, start, responses } = fixture({ checkoutConfigs: { standard: 'std', mealCard: 'food' } });
  const food = { ...bill, mealCardEligible: true };
  const result = await start(food);
  assert.equal(result.razorpayOrderId, order.id);
  assert.match(result.receipt, /^rmz_[0-9a-f]{36}$/);
  assert.equal(calls[0].url, 'https://api.razorpay.com/v1/orders');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].redirect, 'error');
  assert.equal(calls[0].headers.Authorization, 'Basic ' + Buffer.from('rzp_test_Sample:fixture-api').toString('base64'));
  assert.deepEqual(calls[0].data, { amount: 12000, currency: 'INR', receipt: result.receipt, checkout_config_id: 'food' });
  await assert.rejects(api.createOrder({ ...food, amountPaise: 13000 }), /operation_conflict/);
  await assert.rejects(api.createOrder({ ...food, outletId: undefined }), /meal_card_unavailable/);
  responses.push({ ...order, receipt: result.receipt, status: 'paid' });
  assert.equal((await api.createOrder(food)).status, 'paid');
  assert.equal(calls[1].method, 'GET');
  assert.ok(calls[1].url.endsWith('/orders/order_ABC'));
});

test('uncertain create can only recover the exact original receipt across restarts', async () => {
  const { api, settings, calls, responses } = fixture();
  responses.push(() => { throw new Error('private network error'); });
  await assert.rejects(api.createOrder(bill), /write_uncertain_reconcile/);
  const restarted = createRazorpayTestAdapter(settings);
  responses.push({ items: [] }, { items: [{ ...order, receipt: 'different' }] },
    { items: [{ ...order, receipt: calls[0].data.receipt }] });
  await assert.rejects(restarted.createOrder(bill), /order_unresolved/);
  await assert.rejects(restarted.getOrder(bill.orderId), /order_mismatch/);
  assert.equal((await restarted.getOrder(bill.orderId)).razorpayOrderId, order.id);
  assert.equal(calls.filter(c => c.method === 'POST').length, 1);
  assert.ok(calls[1].url.endsWith('/orders?receipt=' + calls[0].data.receipt + '&count=2'));
});

test('Checkout verifies the server order, then looks up an exact scoped payment without exposing card or contact data', async () => {
  const { api, settings, calls, responses, start } = fixture();
  await start();
  const checkout = { razorpay_order_id: order.id, razorpay_payment_id: payment.id,
    razorpay_signature: sign('order_ABC|pay_DEF', config.keySecret) };
  await assert.rejects(api.verifyCheckout('lunch', { ...checkout, razorpay_order_id: 'order_X' }), /checkout_mismatch/);
  await assert.rejects(api.verifyCheckout('lunch', { ...checkout, razorpay_signature: 'a'.repeat(64) }), /invalid_signature/);
  await assert.rejects(api.getPayment('lunch', 'pay_DEF/other'), /invalid_payment_id/);
  const other = createRazorpayTestAdapter({ ...settings, tenantId: 'other' });
  await assert.rejects(other.verifyCheckout('lunch', checkout), /unknown_order/);
  assert.equal(calls.length, 1);
  responses.push({ ...payment, status: 'authorized', captured: false }, { ...payment, amount: 101 },
    { ...payment, order_id: 'order_X' }, payment);
  assert.equal((await api.verifyCheckout('lunch', checkout)).status, 'authorized');
  await assert.rejects(api.verifyCheckout('lunch', checkout), /payment_mismatch/);
  await assert.rejects(api.getPayment('lunch', payment.id), /payment_mismatch/);
  const paid = await api.verifyCheckout('lunch', checkout);
  assert.equal(paid.captured, true);
  assert.equal(paid.amountRefundedPaise, 0);
  assert.equal(paid.email, undefined);
  assert.ok(calls.at(-1).url.endsWith('/payments/pay_DEF'));
});

test('missing callback recovers one captured attempt and rejects ambiguous collections', async () => {
  const { api, responses, start } = fixture();
  await start();
  const failed = { ...payment, id: 'pay_FAIL', captured: false, status: 'failed' };
  responses.push({ items: [failed] }, { items: [payment, payment] }, { items: [failed, payment] }, payment);
  await assert.rejects(api.getPayment('lunch'), /payment_unresolved/);
  await assert.rejects(api.getPayment('lunch'), /payment_unresolved/);
  assert.equal((await api.getPayment('lunch')).paymentId, payment.id);
});

test('raw-body verification, scope, freshness, concurrent duplicates and changed-header replay', async () => {
  const { api, start } = fixture();
  await start();
  const msg = delivery();
  await assert.rejects(api.acceptWebhook('lunch', { ...msg, rawBody: Buffer.concat([msg.rawBody, Buffer.from(' ')]) }), /invalid_signature/);
  await assert.rejects(api.acceptWebhook('lunch', { ...msg, signature: 'zz' }), /invalid_signature/);
  await assert.rejects(api.acceptWebhook('lunch', delivery({ created_at: 1 })), /invalid_event/);
  await assert.rejects(api.acceptWebhook('lunch', delivery({ account_id: 'acc_X' })), /invalid_event/);
  await assert.rejects(api.acceptWebhook('lunch', delivery({ payload: { payment: { entity: { ...payment, order_id: 'order_Wrong' } } } })), /payment_mismatch/);
  const results = await Promise.all([api.acceptWebhook('lunch', msg), api.acceptWebhook('lunch', msg)]);
  assert.equal(results.filter(r => !r.duplicate).length, 1);
  assert.equal(results.find(r => !r.duplicate).event.type, 'payment.captured');
  assert.ok(!JSON.stringify(results).includes('hidden'));
  assert.deepEqual(await api.acceptWebhook('lunch', { ...msg, eventId: 'evt_2' }), { duplicate: true });
  await assert.rejects(api.acceptWebhook('lunch', delivery({ created_at: 1809999999 })), /event_id_conflict/);
});

test('refund events are queued only after validation and inbox persistence', async () => {
  const { api, settings, start } = fixture();
  await start();
  const event = { event: 'refund.processed', payload: { payment: { entity: payment },
    refund: { entity: { ...refund, status: 'processed' } } } };
  const enqueue = settings.store.enqueue;
  settings.store.enqueue = () => { throw new Error('store_unavailable'); };
  await assert.rejects(api.acceptWebhook('lunch', delivery(event)), /store_unavailable/);
  settings.store.enqueue = enqueue;
  assert.equal((await api.acceptWebhook('lunch', delivery(event))).event.refundId, refund.id);
});

test('POS timeout, missing policy, wrong outlet, non-captured and partial refund never issue a write', async () => {
  const { api, calls, responses, start } = fixture();
  await start();
  await assert.rejects(api.refund({ ...rejection, reason: 'timeout' }), /refund_not_approved/);
  await assert.rejects(api.refund({ ...rejection, policyApproved: false }), /action_mismatch/);
  await assert.rejects(api.refund({ ...rejection, outletId: 'other' }), /action_mismatch/);
  responses.push({ ...payment, status: 'authorized', captured: false },
    { ...payment, amount_refunded: 100, refund_status: 'partial' });
  await assert.rejects(api.refund(rejection), /payment_unavailable/);
  await assert.rejects(api.refund(rejection), /payment_unavailable/);
  assert.equal(calls.filter(c => c.method === 'POST').length, 1);
});

test('one full refund with provider idempotency, read-only recovery, and no subsequent transfer', async () => {
  const { api, calls, responses, start } = fixture();
  await start();
  responses.push(payment, new Response('do not echo', { status: 503 }));
  await assert.rejects(api.refund(rejection), /^Error: razorpay_http_503$/);
  const post = calls.at(-1);
  const receipt = post.headers['X-Refund-Idempotency'];
  assert.match(receipt, /^rf_[a-f0-9]{32}$/);
  assert.ok(post.url.endsWith('/payments/pay_DEF/refund'));
  assert.deepEqual(post.data, { amount: bill.amountPaise, speed: 'normal', receipt });
  responses.push({ items: [] }, { items: [{ ...refund, receipt }] }, { ...refund, receipt, status: 'processed' });
  await assert.rejects(api.refund(rejection), /refund_unresolved/);
  assert.equal((await api.refund(rejection)).status, 'pending');
  assert.equal((await api.getRefund('lunch')).status, 'processed');
  assert.ok(calls.at(-1).url.endsWith('/refunds/rfnd_123'));
  await assert.rejects(api.transfer(payout), /operation_conflict/);
  assert.equal(calls.filter(c => c.method === 'POST').length, 2);
});

test('Route uses the scoped linked account once and reconciles gross, fees, transfer and net', async () => {
  const { api, responses, calls, start } = fixture();
  await start();
  await assert.rejects(api.transfer({ ...payout, partnerPaise: 12001 }), /transfer_not_approved/);
  await assert.rejects(api.transfer({ ...payout, reason: 'pos_pending' }), /transfer_not_approved/);
  responses.push(payment, { items: [split] }, { items: [{ ...split, settlement_status: 'settled' }] });
  const sent = await api.transfer(payout);
  assert.equal(sent.retainedPaise, 2000);
  assert.deepEqual(calls.at(-1).data, { transfers: [{ account: 'acc_Cafe', amount: 10000, currency: 'INR' }] });
  assert.equal((await api.transfer(payout)).settlementStatus, 'settled');
  await assert.rejects(api.refund(rejection), /operation_conflict/);
  const credit = { entity_id: payment.id, type: 'payment', amount: 12000, credit: 11800, debit: 0,
    fee: 200, order_id: order.id, currency: 'INR', settled: true, on_hold: false, settlement_id: 'setl_X' };
  const debit = { ...credit, entity_id: split.id, type: 'transfer', amount: 10000, credit: 0, debit: 10050,
    fee: 50, order_id: null, payment_id: payment.id };
  assert.deepEqual(await api.reconcile('lunch', [credit, debit]), { status: 'matched', netPaise: 1750 });
  assert.equal((await api.reconcile('lunch', [credit])).reason, 'missing_entry');
  assert.equal((await api.reconcile('lunch', [credit, debit, debit])).reason, 'unexpected_entry');
  assert.equal((await api.reconcile('lunch', [credit, { ...debit, on_hold: true }])).status, 'pending');
});

test('competing actions can reserve only one write across adapter instances', async () => {
  const { api, settings, responses, calls, start } = fixture();
  const other = createRazorpayTestAdapter(settings);
  await start();
  responses.push(payment, payment, ({ data }) =>
    data.transfers ? { items: [split] } : { ...refund, receipt: data.receipt });
  const results = await Promise.allSettled([api.refund(rejection), other.transfer(payout)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(results.find(r => r.status === 'rejected').reason.message, /operation_conflict|check_refund/);
  assert.equal(calls.filter(c => c.method === 'POST').length, 2);
});

test('unexpected refund blocks a stale capture and sends settlement for review', async () => {
  const { api, responses, calls, start } = fixture();
  await start();
  responses.push({ ...payment, status: 'refunded', refund_status: 'full', amount_refunded: 12000 }, payment);
  assert.equal((await api.getPayment('lunch', payment.id)).status, 'refunded');
  await assert.rejects(api.transfer(payout), /check_refund/);
  assert.equal((await api.reconcile('lunch', [])).reason, 'unexpected_refund');
  assert.equal(calls.filter(c => c.method === 'POST').length, 1);
});

test('organiser split cannot be redirected by changing the recipient or order reference', async () => {
  const { api, responses, calls, start } = fixture({ routeAccounts: new Map([['organiser:arts', 'acc_Arts']]) });
  const booking = { ...bill, outletId: undefined, organiserId: 'arts' };
  await start(booking);
  const action = { ...payout, ...booking, reason: 'event_fulfilled' };
  await assert.rejects(api.transfer({ ...action, razorpayOrderId: 'order_other' }), /action_mismatch/);
  responses.push(payment, { items: [split] }, { items: [{ ...split, recipient: 'acc_Arts' }] });
  await assert.rejects(api.transfer(action), /transfer_mismatch/);
  assert.equal(calls.at(-1).data.transfers[0].account, 'acc_Arts');
  assert.equal((await api.getTransfer('lunch')).organiserId, booking.organiserId);
  assert.ok(calls.at(-1).url.endsWith('/payments/pay_DEF/transfers'));
});
