// Server-only Razorpay Test mode. See README.md for provider contracts and store semantics.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const hash = data => createHash('sha256').update(data).digest('hex');
const valid = (s, re = /^[A-Za-z0-9_-]{1,128}$/) => typeof s === 'string' && re.test(s);
const account = /^acc_[A-Za-z0-9]+$/;
const payment = /^pay_[A-Za-z0-9]+$/;
const refundId = /^rfnd_[A-Za-z0-9]+$/;
const check = (ok, code) => { if (!ok) throw new Error(code); };

function verify(message, signature, secret) {
  check(valid(signature, /^[0-9a-fA-F]{64}$/) &&
    timingSafeEqual(createHmac('sha256', secret).update(message).digest(), Buffer.from(signature, 'hex')),
  'invalid_signature');
}

// Synthetic tests only. A shared store must commit a reservation before the outbound request.
export function createMemoryStore() {
  const records = new Map();
  const inbox = new Map();
  const bodies = new Set();
  return {
    get: key => structuredClone(records.get(key)),
    insert(key, value) {
      if (records.has(key)) return false;
      records.set(key, structuredClone(value));
      return true;
    },
    enqueue(scope, eventId, digest, event) {
      const key = scope + ':' + eventId;
      check(!inbox.has(key) || inbox.get(key).digest === digest, 'event_id_conflict');
      // The event ID is an unsigned HTTP header. A new ID cannot revive an old signed body.
      if (bodies.has(scope + ':' + digest)) return false;
      inbox.set(key, { digest, event: structuredClone(event) });
      bodies.add(scope + ':' + digest);
      return true;
    },
  };
}

export function createRazorpayTestAdapter({
  campusId, tenantId, accountId, keyId, keySecret, webhookSecret,
  store, fetchImpl, now = Date.now, routeAccounts = new Map(), checkoutConfigs,
}) {
  check(valid(campusId) && valid(tenantId) && valid(accountId, account) &&
    valid(keyId, /^rzp_test_[A-Za-z0-9]+$/), 'invalid_test_scope');
  check([keySecret, webhookSecret].every(s => typeof s === 'string' && s.trim()) &&
    keySecret !== webhookSecret, 'separate_secrets_required');
  check(typeof fetchImpl === 'function' && ['get', 'insert', 'enqueue'].every(k =>
    typeof store?.[k] === 'function'), 'transport_and_store_required');
  if (checkoutConfigs) {
    check(valid(checkoutConfigs.standard) && valid(checkoutConfigs.mealCard) &&
      checkoutConfigs.standard !== checkoutConfigs.mealCard, 'invalid_checkout_configs');
  }

  const auth = 'Basic ' + Buffer.from(keyId + ':' + keySecret).toString('base64');
  const merchant = 'razorpay:test:' + accountId;
  const scope = [merchant, campusId, tenantId].join(':');
  const key = (orderId, kind) => {
    check(valid(orderId), 'invalid_order_id');
    return [scope, orderId, kind].join(':');
  };

  async function request(path, body, headers = {}) {
    let response;
    try {
      response = await fetchImpl('https://api.razorpay.com/v1/' + path, {
        method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { Authorization: auth, 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      if (response.ok) return await response.json();
    } catch {
      throw new Error(body ? 'write_uncertain_reconcile' : 'lookup_failed');
    }
    throw new Error('razorpay_http_' + response.status);
  }

  async function reserve(k, value) {
    const inserted = await store.insert(k, value);
    if (inserted === true) return true;
    check(inserted === false && isDeepStrictEqual(await store.get(k), value), 'operation_conflict');
    return false;
  }

  async function read(orderId, kind) {
    const record = await store.get(key(orderId, kind));
    check(record, 'unknown_' + kind);
    return record;
  }

  function localOrder(input) {
    const { orderId, outletId, organiserId, amountPaise, currency } = input;
    check(input.campusId === campusId && input.tenantId === tenantId && valid(orderId), 'scope_mismatch');
    check(currency === 'INR' && Number.isSafeInteger(amountPaise) && amountPaise >= 100, 'invalid_amount');
    check(!(outletId !== undefined && organiserId !== undefined), 'multiple_partners');
    const order = { campusId, tenantId, orderId, amountPaise, currency };
    if (outletId !== undefined) {
      check(valid(outletId), 'invalid_outlet');
      order.outletId = outletId;
    }
    if (organiserId !== undefined) {
      check(valid(organiserId), 'invalid_organiser');
      order.organiserId = organiserId;
    }
    return order;
  }

  async function createOrder(input) {
    const order = localOrder(input);
    const { orderId, currency, amountPaise: amount } = order;
    const receipt = 'rmz_' + hash(key(orderId, 'order')).slice(0, 36);
    const meal = input.mealCardEligible ?? false;
    check(typeof meal === 'boolean' && (!meal || (order.outletId && checkoutConfigs)), 'meal_card_unavailable');
    const checkout_config_id = meal ? checkoutConfigs.mealCard : checkoutConfigs?.standard;
    const fresh = await reserve(key(orderId, 'intent'), { order: { ...order, receipt }, config: checkout_config_id ?? null });
    if (!fresh) return getOrder(orderId);
    const raw = await request('orders', { amount, currency, receipt, checkout_config_id });
    return bindOrder({ ...order, receipt }, raw);
  }

  async function bindOrder(order, raw) {
    check(raw?.entity === 'order' && valid(raw.id, /^order_[A-Za-z0-9]+$/) &&
      raw.receipt === order.receipt && raw.currency === order.currency && raw.amount === order.amountPaise &&
      ['created', 'attempted', 'paid'].includes(raw.status), 'order_mismatch');
    const bound = { ...order, razorpayOrderId: raw.id };
    await reserve(merchant + ':' + raw.id, key(order.orderId, 'order'));
    await reserve(key(order.orderId, 'order'), bound);
    return { ...bound, status: raw.status };
  }

  async function getOrder(orderId) {
    const { order } = await read(orderId, 'intent');
    const bound = await store.get(key(orderId, 'order'));
    if (bound) {
      const raw = await request('orders/' + bound.razorpayOrderId);
      check(raw?.id === bound.razorpayOrderId, 'order_mismatch');
      return bindOrder(order, raw);
    }
    const matches = await request('orders?receipt=' + order.receipt + '&count=2');
    check(matches?.items?.length === 1, 'order_unresolved');
    return bindOrder(order, matches.items[0]);
  }

  function paymentSnapshot(order, raw) {
    check(raw?.entity === 'payment' && valid(raw.id, payment) && raw.order_id === order.razorpayOrderId &&
      raw.amount === order.amountPaise && raw.currency === order.currency &&
      ['created', 'authorized', 'captured', 'refunded', 'failed'].includes(raw.status) &&
      typeof raw.captured === 'boolean' && Number.isSafeInteger(raw.amount_refunded) &&
      raw.amount_refunded >= 0 && raw.amount_refunded <= raw.amount, 'payment_mismatch');
    check(raw.status !== 'captured' || (raw.captured && (raw.amount_refunded > 0 || raw.refund_status === null)),
      'inconsistent_capture');
    return {
      ...order, paymentId: raw.id, status: raw.status, captured: raw.captured,
      amountRefundedPaise: raw.amount_refunded,
      eventId: [raw.id, raw.status, raw.amount_refunded].join('_'),
    };
  }

  async function getPayment(orderId, paymentId) {
    const order = await read(orderId, 'order');
    if (paymentId === undefined) {
      const attempts = await request('orders/' + order.razorpayOrderId + '/payments');
      check(Array.isArray(attempts?.items), 'invalid_attempts');
      const paid = attempts.items.map(raw => paymentSnapshot(order, raw))
        .filter(p => ['captured', 'refunded'].includes(p.status));
      check(paid.length === 1, 'payment_unresolved');
      paymentId = paid[0].paymentId;
    }
    check(valid(paymentId, payment), 'invalid_payment_id');
    const raw = await request('payments/' + paymentId);
    check(raw?.id === paymentId, 'payment_mismatch');
    const result = paymentSnapshot(order, raw);
    if (result.status === 'captured' || result.status === 'refunded') {
      await reserve(merchant + ':' + paymentId, key(orderId, 'order'));
      await reserve(key(orderId, 'paid'), paymentId);
      if (result.status === 'refunded' || result.amountRefundedPaise > 0) {
        await reserve(key(orderId, 'refundSeen'), true);
      } else {
        check(!await store.get(key(orderId, 'refundSeen')) &&
          (await store.get(key(orderId, 'action')))?.kind !== 'refund', 'check_refund');
      }
    }
    return result;
  }

  async function verifyCheckout(orderId, { razorpay_order_id, razorpay_payment_id, razorpay_signature }) {
    const order = await read(orderId, 'order');
    check(razorpay_order_id === order.razorpayOrderId && valid(razorpay_payment_id, payment), 'checkout_mismatch');
    verify(order.razorpayOrderId + '|' + razorpay_payment_id, razorpay_signature, keySecret);
    return getPayment(orderId, razorpay_payment_id);
  }

  // A signed event queues reconciliation. It cannot authorize dispatch, a refund or a transfer.
  async function acceptWebhook(orderId, { rawBody, eventId, signature }) {
    check(Buffer.isBuffer(rawBody) && valid(eventId), 'invalid_delivery');
    verify(rawBody, signature, webhookSecret);
    const digest = hash(rawBody);
    let body;
    try { body = JSON.parse(rawBody.toString('utf8')); } catch { throw new Error('invalid_event'); }
    const age = Math.floor(now() / 1000) - body?.created_at;
    check(body?.entity === 'event' && body.account_id === accountId && Number.isSafeInteger(body.created_at) &&
      age >= -300 && age <= 7 * 86400, 'invalid_event');
    const order = await read(orderId, 'order');
    const { paymentId, status } = paymentSnapshot(order, body.payload?.payment?.entity);
    const event = { ...order, paymentId, eventId, type: body.event, createdAt: body.created_at };
    if (['refund.created', 'refund.processed', 'refund.failed'].includes(body.event)) {
      const r = body.payload?.refund?.entity;
      check(r?.entity === 'refund' && valid(r.id, refundId) && r.payment_id === paymentId &&
        r.currency === order.currency && Number.isSafeInteger(r.amount) && r.amount > 0 &&
        r.amount <= order.amountPaise && (body.event === 'refund.created' || body.event === 'refund.' + r.status),
      'refund_mismatch');
      event.refundId = r.id;
    } else {
      check(['authorized', 'captured', 'failed'].includes(status) && body.event === 'payment.' + status,
        'unsupported_event');
    }
    const accepted = await store.enqueue(merchant, eventId, digest, event);
    check(typeof accepted === 'boolean', 'inbox_failed');
    return accepted ? { duplicate: false, event } : { duplicate: true };
  }

  // Reserve a single post-payment action. Route after fulfilment, or refund before Route.
  async function prepare(input, action) {
    const order = await read(input.orderId, 'order');
    const { orderId } = order;
    check(input.policyApproved === true && valid(action.paymentId, payment) &&
      (input.razorpayOrderId === undefined || input.razorpayOrderId === order.razorpayOrderId) &&
      isDeepStrictEqual(localOrder(input), localOrder(order)), 'action_mismatch');
    if (!await store.get(key(orderId, 'action'))) {
      const p = await getPayment(orderId, action.paymentId);
      check(p.status === 'captured' && p.captured && p.amountRefundedPaise === 0, 'payment_unavailable');
    }
    return reserve(key(orderId, 'action'), action);
  }

  async function refund({ ...input }) {
    const { orderId, paymentId } = input;
    check(input.type === 'request_refund' &&
      input.reason === (input.outletId ? 'pos_rejected' : 'service_cancelled'), 'refund_not_approved');
    const fresh = await prepare(input, { kind: 'refund', paymentId });
    if (!fresh) return getRefund(orderId);
    const receipt = 'rf_' + hash(key(orderId, 'refund')).slice(0, 32);
    const raw = await request('payments/' + paymentId + '/refund',
      { amount: input.amountPaise, speed: 'normal', receipt }, { 'X-Refund-Idempotency': receipt });
    return bindRefund(orderId, paymentId, raw, receipt);
  }

  async function bindRefund(orderId, paymentId, raw, receipt) {
    const order = await read(orderId, 'order');
    check(raw?.entity === 'refund' && valid(raw.id, refundId) && raw.payment_id === paymentId &&
      raw.receipt === receipt && raw.amount === order.amountPaise && raw.currency === order.currency &&
      ['pending', 'processed', 'failed'].includes(raw.status), 'refund_mismatch');
    await reserve(key(orderId, 'refund'), raw.id);
    return { ...order, paymentId, refundId: raw.id, status: raw.status, eventId: raw.id + '_' + raw.status };
  }

  async function getRefund(orderId) {
    const { kind, paymentId } = await read(orderId, 'action');
    check(kind === 'refund', 'no_refund');
    const receipt = 'rf_' + hash(key(orderId, 'refund')).slice(0, 32);
    const id = await store.get(key(orderId, 'refund'));
    if (id) return bindRefund(orderId, paymentId, await request('refunds/' + id), receipt);
    const matches = await request('payments/' + paymentId + '/refunds');
    check(matches?.items?.length === 1, 'refund_unresolved');
    return bindRefund(orderId, paymentId, matches.items[0], receipt);
  }

  async function transfer({ ...input }) {
    const { orderId, paymentId, outletId, organiserId, partnerPaise } = input;
    const partner = outletId ? 'outlet:' + outletId : 'organiser:' + organiserId;
    const recipient = routeAccounts.get(partner);
    check((outletId || organiserId) && input.type === 'request_transfer' &&
      input.reason === (outletId ? 'pos_fulfilled' : 'event_fulfilled') &&
      valid(recipient, account) && recipient !== accountId && Number.isSafeInteger(partnerPaise) &&
      partnerPaise >= 100 && partnerPaise <= input.amountPaise, 'transfer_not_approved');
    const fresh = await prepare(input, { kind: 'transfer', paymentId, recipient, partnerPaise });
    if (!fresh) return getTransfer(orderId);
    const result = await request('payments/' + paymentId + '/transfers', {
      transfers: [{ account: recipient, amount: partnerPaise, currency: 'INR' }],
    });
    return getTransfer(orderId, result);
  }

  async function getTransfer(orderId, result) {
    const order = await read(orderId, 'order');
    const { kind, paymentId, recipient, partnerPaise } = await read(orderId, 'action');
    check(kind === 'transfer', 'no_transfer');
    const list = result ?? await request('payments/' + paymentId + '/transfers');
    check(list?.items?.length === 1, 'transfer_unresolved');
    const raw = list.items[0];
    check(raw?.entity === 'transfer' && valid(raw.id, /^trf_[A-Za-z0-9]+$/) && raw.source === paymentId &&
      raw.recipient === recipient && raw.amount === partnerPaise && raw.currency === order.currency &&
      [null, undefined, 'pending', 'on_hold', 'settled'].includes(raw.settlement_status) &&
      ['created', 'pending', 'processed', 'failed', 'reversed', 'partially_reversed'].includes(raw.status),
    'transfer_mismatch');
    await reserve(key(orderId, 'transfer'), raw.id);
    return { ...order, paymentId, partnerPaise, retainedPaise: order.amountPaise - partnerPaise,
      transferId: raw.id, status: raw.status, settlementStatus: raw.settlement_status ?? null };
  }

  // Compare one order with a complete server-side combined settlement feed. Never return other rows.
  async function reconcile(orderId, rows) {
    const order = await read(orderId, 'order');
    const paymentId = await read(orderId, 'paid');
    const action = await store.get(key(orderId, 'action'));
    if (action?.kind !== 'refund' && await store.get(key(orderId, 'refundSeen'))) {
      return { status: 'review', reason: 'unexpected_refund' };
    }
    const expected = new Map([[paymentId, ['payment', order.amountPaise]]]);
    if (action) {
      const id = await store.get(key(orderId, action.kind));
      if (!id) return { status: 'review', reason: 'unresolved_action' };
      expected.set(id, [action.kind, action.partnerPaise ?? order.amountPaise]);
    }
    const relevant = rows.filter(row => row.order_id === order.razorpayOrderId ||
      row.payment_id === paymentId || expected.has(row.entity_id));
    let netPaise = 0;
    let pending = false;
    for (const row of relevant) {
      const [type, amount] = expected.get(row.entity_id) ?? [];
      if (!type || type !== row.type || amount !== row.amount || row.currency !== order.currency ||
        (row.order_id != null && row.order_id !== order.razorpayOrderId) ||
        (row.order_receipt != null && row.order_receipt !== order.receipt) ||
        (row.payment_id != null && row.payment_id !== paymentId) ||
        ![row.credit, row.debit, row.fee].every(n => Number.isSafeInteger(n) && n >= 0) ||
        (type === 'payment' ? row.credit + row.fee !== amount || row.debit !== 0
          : row.debit !== amount + row.fee || row.credit !== 0)) {
        return { status: 'review', reason: 'unexpected_entry' };
      }
      expected.delete(row.entity_id);
      pending ||= row.settled !== true || row.on_hold !== false || !valid(row.settlement_id, /^setl_[A-Za-z0-9]+$/);
      netPaise += row.credit - row.debit;
    }
    if (expected.size) return { status: 'review', reason: 'missing_entry' };
    return pending ? { status: 'pending' } : { status: 'matched', netPaise };
  }

  return { createOrder, getOrder, getPayment, verifyCheckout, acceptWebhook, refund, getRefund, reconcile,
    transfer, getTransfer: orderId => getTransfer(orderId) };
}
