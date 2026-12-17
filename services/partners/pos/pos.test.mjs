import test from 'node:test';
import assert from 'node:assert/strict';
import { createPosAdapter } from './index.mjs';

const scope = { campusId: 'campus-a', tenantId: 'tenant-a', outletId: 'cafe' };
const policy = { reviewAfterMs: 50, refundReviewAfterMs: 100, refundOnRejection: true };
const item = { sku: 'tea', name: 'Tea', pricePaise: 1250, stock: 3 };
const menu = { ...scope, revision: 1, items: [item] };
const reference = { ...scope, orderId: 'lunch' };
const checkout = { ...reference, razorpayOrderId: 'checkout', revision: 1, lines: [{ sku: 'tea', quantity: 2 }] };
const amount = { ...reference, razorpayOrderId: 'checkout', paymentId: 'charge', amountPaise: 2500, currency: 'INR' };
const paid = { ...amount, eventId: 'paid', status: 'captured', captured: true, amountRefundedPaise: 0 };
const rejected = { ...reference, eventId: 'no', status: 'rejected' };
const pending = { ...amount, eventId: 'pending', refundId: 'refund', status: 'pending' };
const refunded = { ...pending, eventId: 'processed', status: 'processed' };
const reply = (status, eventId = status) => ({ ...reference, eventId, status, posOrderId: 'ticket' });
const checkAt = eventId => ({ ...reference, eventId });
const types = result => result.commands.map(command => command.type);

function setup(flags = {}, intent = {}) {
  let time = 1000;
  const pos = createPosAdapter({ scope, policy: { ...policy, ...flags }, now: () => time });
  pos.syncMenu(menu);
  pos.startOrder({ ...checkout, ...intent });
  return { pos, advance: ms => { time += ms; } };
}

test('Menu revisions update price and availability atomically. Replays retain the original quote.', () => {
  const { pos } = setup();
  const newer = { ...menu, revision: 2, items: [{ ...item, pricePaise: 1500, stock: 1 }] };
  pos.syncMenu(newer);
  pos.syncMenu(newer).items[0].pricePaise = 1;
  assert.deepEqual(pos.menu(scope), newer);
  assert.throws(() => pos.syncMenu(menu), /Stale/);
  assert.throws(() => pos.syncMenu({ ...menu, revision: 2 }), /conflicting/);
  assert.throws(() => pos.syncMenu({ ...menu, revision: 3, items: [item, item] }), /Duplicate/);
  assert.throws(() => pos.syncMenu({ ...menu, revision: 3, items: [{ ...item, stock: -1 }] }), /stock/);
  assert.equal(pos.startOrder(checkout).amountPaise, 2500);
  assert.throws(() => pos.startOrder({ ...checkout, revision: 2 }), /Conflicting/);
  const next = { ...checkout, orderId: 'snack', razorpayOrderId: 'new-checkout' };
  assert.throws(() => pos.startOrder(next), /Refresh/);
  assert.throws(() => pos.startOrder({ ...next, revision: 2 }), /unavailable/);
  const one = { ...next, revision: 2, lines: [{ sku: 'tea', quantity: 1 }] };
  assert.throws(() => pos.startOrder({ ...one, lines: [one.lines[0], one.lines[0]] }), /Duplicate/);
  assert.equal(pos.quote({ ...one, lines: [{ ...one.lines[0], pricePaise: 1 }] }).amountPaise, 1500);
  assert.equal(pos.startOrder(one).amountPaise, 1500);
  pos.syncMenu({ ...menu, revision: 3, items: [] });
  assert.equal(pos.menu(scope).items.length, 0);
});

test('Independent outlet snapshots and orders reject mismatched campus, tenant and outlet', () => {
  const { pos } = setup();
  for (const key of Object.keys(scope)) {
    const other = { ...scope, [key]: 'other' };
    const second = createPosAdapter({ scope: other, policy });
    second.syncMenu({ ...menu, ...other, items: [{ ...item, pricePaise: 800 }] });
    assert.equal(second.startOrder({ ...checkout, ...other }).amountPaise, 1600);
    for (const action of ['menu', 'syncMenu', 'quote', 'startOrder', 'getOrder', 'recover', 'payment',
      'orderStatus', 'refundStatus', 'recordDecision']) {
      assert.throws(() => pos[action]({ ...paid, ...other }), /scope/, action);
    }
    assert.equal(pos.getOrder(reference).amountPaise, 2500);
    assert.equal(pos.getOrder(reference).attempts, 0);
  }
});

test('Unconfirmed payments trigger lookup only. Fresh full capture dispatches a prepaid visitor order once.', () => {
  const { pos } = setup({}, { channel: 'visitor_web' });
  const authorized = { ...paid, captured: false, status: 'authorized', eventId: 'authorized' };
  assert.deepEqual(types(pos.payment(authorized)), []);
  assert.equal(pos.recover(checkAt('first')).commands[0].razorpayOrderId, checkout.razorpayOrderId);
  assert.throws(() => pos.orderStatus(reply('ready')), /not been dispatched/);
  for (const invalid of [{ captured: false }, { amountPaise: 100 }, { currency: 'USD' }, { razorpayOrderId: 'other' }]) {
    assert.throws(() => pos.payment({ ...paid, ...invalid }));
  }
  const sent = pos.payment(paid);
  assert.deepEqual(types(sent), ['dispatch_order']);
  assert.equal(sent.commands[0].channel, 'visitor_web');
  assert.equal(sent.commands[0].amountPaise, 2500);
  assert.equal(sent.order.status, 'pending');
  assert.equal(sent.order.pickupEligible, false);
  assert.deepEqual(types(pos.payment(paid)), []);
  assert.deepEqual(types(pos.payment({ ...paid, eventId: 'paid-again' })), []);
  assert.equal(pos.getOrder(reference).attempts, 1);
});

test('A lost acknowledgement resolves through lookup and late status. Reordered replies cannot move backwards.', () => {
  const { pos } = setup({ supportsLookup: true });
  pos.payment(paid);
  assert.deepEqual(types(pos.recover(checkAt('poll'))), ['lookup_order']);
  assert.equal(pos.orderStatus(reply('accepted')).order.status, 'accepted');
  assert.equal(pos.orderStatus(reply('preparing')).order.status, 'preparing');
  assert.deepEqual(types(pos.orderStatus(reply('ready'))), ['issue_pickup_code']);
  assert.deepEqual(types(pos.orderStatus(reply('ready'))), []);
  assert.deepEqual(types(pos.orderStatus(reply('ready', 'ready-again'))), []);
  assert.equal(pos.orderStatus(reply('accepted', 'late')).order.status, 'ready');
  const done = pos.orderStatus(reply('picked_up')).order;
  assert.equal(done.payoutEligible, true);
  assert.equal(done.pickupEligible, false);
  assert.equal(done.attempts, 1);
});

test('Only lookup with duplicate protection permits a bounded retry using the exact same order', () => {
  const { pos } = setup({ supportsLookup: true, preventsDuplicates: true, retryLimit: 1 });
  const first = pos.payment(paid);
  const unknown = { ...reference, status: 'unknown', lookupAttempt: 1, eventId: 'miss' };
  assert.throws(() => pos.orderStatus(unknown), /lookup/);
  pos.recover(checkAt('look'));
  const retry = pos.orderStatus(unknown);
  assert.deepEqual(retry.commands, first.commands);
  assert.deepEqual(types(pos.orderStatus(unknown)), []);
  assert.deepEqual(types(pos.orderStatus({ ...unknown, eventId: 'stale' })), []);
  assert.equal(pos.recover(checkAt('look2')).commands[0].lookupAttempt, 2);
  const stop = pos.orderStatus({ ...unknown, eventId: 'miss2', lookupAttempt: 2 });
  assert.deepEqual(types(stop), ['manual_review']);
  assert.equal(stop.order.attempts, 2);
  assert.equal(stop.order.refund, null);
  assert.equal(stop.order.pickupEligible, false);
});

test('No lookup, unsafe retry, or expired deadline holds the paid order without refund or pickup', () => {
  for (const mode of ['no_lookup', 'no_dedup', 'deadline']) {
    const { pos, advance } = setup({ supportsLookup: mode !== 'no_lookup', retryLimit: 2,
      preventsDuplicates: mode !== 'no_dedup' });
    pos.payment(paid);
    if (mode === 'deadline') advance(50);
    let result = pos.recover(checkAt('check'));
    if (mode === 'no_dedup') {
      result = pos.orderStatus({ ...reference, status: 'unknown', lookupAttempt: 1, eventId: 'miss' });
    }
    assert.deepEqual(types(result), ['manual_review']);
    assert.equal(result.order.status, 'pending');
    assert.equal(result.order.payoutEligible || result.order.pickupEligible, false);
    assert.equal(result.order.refund, null);
    assert.deepEqual(types(pos.recover(checkAt('again'))), []);
  }
});

test('Definitive rejection issues a single approved refund. Conflicts after refund never reopen the order.', () => {
  const { pos } = setup();
  pos.payment(paid);
  const denied = pos.orderStatus(rejected);
  assert.deepEqual(denied.commands, [{
    type: 'request_refund', ...reference, paymentId: 'charge', amountPaise: 2500, currency: 'INR',
    reason: 'pos_rejected', policyApproved: true,
  }]);
  assert.deepEqual(types(pos.orderStatus({ ...rejected, eventId: 'no2' })), []);
  assert.equal(pos.refundStatus(refunded).order.refund, 'processed');
  assert.deepEqual(types(pos.refundStatus(refunded)), []);
  const conflict = pos.orderStatus(reply('ready'));
  assert.deepEqual(types(conflict), ['manual_review']);
  assert.equal(conflict.order.status, 'rejected');
  assert.equal(conflict.order.refund, 'processed');
  assert.equal(conflict.order.pickupEligible || conflict.order.payoutEligible, false);
  assert.deepEqual(types(pos.payment({ ...paid, eventId: 'late' })), []);
  assert.deepEqual(types(pos.recover(checkAt('later'))), []);
});

test('Unconfirmed refund rechecks the same transaction, escalates with history and records the verified resolution', () => {
  const { pos, advance } = setup();
  pos.payment(paid);
  pos.orderStatus(rejected);
  assert.equal(pos.recover(checkAt('refund-query')).commands[0].paymentId, 'charge');
  pos.refundStatus(pending);
  assert.equal(pos.recover(checkAt('refund-recheck')).commands[0].refundId, 'refund');
  advance(100);
  const escalation = pos.recover(checkAt('deadline'));
  assert.deepEqual(types(escalation), ['manual_review']);
  assert.equal(escalation.commands[0].history.some(row => row.type === 'request_refund'), true);
  assert.deepEqual(types(pos.recover(checkAt('overdue'))), []);
  const decision = { ...checkAt('decision'), reviewerId: 'finance', evidenceId: 'receipt', decision: 'refund_confirmed' };
  assert.throws(() => pos.recordDecision(decision), /verified outcome/);
  pos.refundStatus(refunded);
  const resolved = pos.recordDecision(decision);
  assert.deepEqual(types(resolved), ['notify_resolution']);
  assert.equal(resolved.order.review, null);
  assert.equal(resolved.order.history.some(row => row.reviewerId === 'finance'), true);
  assert.deepEqual(types(pos.recordDecision(decision)), []);
});

test('Approval, charge, refund and conflicting receipt safeguards route to review', () => {
  const { pos } = setup({ refundOnRejection: false });
  pos.payment(paid);
  assert.deepEqual(types(pos.orderStatus(rejected)), ['manual_review']);
  const { pos: guarded } = setup();
  guarded.payment(paid);
  guarded.orderStatus(rejected);
  assert.throws(() => guarded.refundStatus({ ...pending, paymentId: 'other' }), /Unexpected refund/);
  guarded.refundStatus(pending);
  assert.deepEqual(types(guarded.refundStatus({ ...refunded, refundId: 'other' })), ['manual_review']);
  const { pos: charged } = setup();
  charged.payment(paid);
  assert.deepEqual(types(charged.payment({ ...paid, paymentId: 'another', eventId: 'double' })), ['manual_review']);
});

test('Desk-ready command is emitted once after resolution. It grants no pickup code or proof of delivery.', () => {
  const { pos } = setup({}, { fulfilment: 'desk' });
  pos.payment(paid);
  pos.recover(checkAt('missing'));
  assert.deepEqual(types(pos.orderStatus(reply('ready'))), []);
  const resolved = pos.recordDecision({ ...checkAt('decision'), reviewerId: 'staff', evidenceId: 'ticket',
    decision: 'order_confirmed' });
  assert.deepEqual(types(resolved), ['runner_ready', 'notify_resolution']);
  assert.equal(resolved.order.pickupEligible, false);
  assert.deepEqual(types(pos.orderStatus(reply('ready', 'repeat'))), []);
});

test('Overdue payment lookups never charge. Late capture sends the original order once.', () => {
  const { pos, advance } = setup();
  pos.payment({ ...paid, status: 'authorized', captured: false, eventId: 'hold' });
  const lookup = pos.recover(checkAt('check'));
  assert.deepEqual(types(lookup), ['lookup_payment']);
  assert.equal(lookup.commands[0].paymentId, paid.paymentId);
  advance(50);
  assert.deepEqual(types(pos.recover(checkAt('overdue'))), ['manual_review']);
  assert.deepEqual(types(pos.payment(paid)), ['dispatch_order']);
  assert.deepEqual(types(pos.payment(paid)), []);
  assert.equal(pos.getOrder(reference).attempts, 1);
});

test('A reused event ID with conflicting evidence escalates without changing the closed outcome', () => {
  const { pos } = setup();
  pos.payment(paid);
  pos.orderStatus(rejected);
  pos.refundStatus(refunded);
  const conflict = pos.orderStatus(reply('accepted', rejected.eventId));
  assert.deepEqual(types(conflict), ['manual_review']);
  assert.equal(conflict.order.status, 'rejected');
  assert.equal(conflict.order.refund, 'processed');
  assert.deepEqual(types(pos.orderStatus(reply('accepted', rejected.eventId))), []);
  assert.equal(pos.getOrder(reference).payoutEligible, false);
});

test('Failed or already refunded payments cannot dispatch. Failed refunds stay closed awaiting review.', () => {
  const { pos } = setup();
  assert.deepEqual(types(pos.payment({ ...paid, status: 'failed', captured: false, eventId: 'failed' })), []);
  assert.equal(pos.getOrder(reference).attempts, 0);
  assert.deepEqual(types(pos.payment({ ...paid, amountRefundedPaise: 100, eventId: 'partial' })), ['manual_review']);
  assert.equal(pos.getOrder(reference).attempts, 0);
  const { pos: other } = setup();
  other.payment(paid);
  other.orderStatus(rejected);
  assert.deepEqual(types(other.refundStatus({ ...pending, status: 'failed', eventId: 'failed' })), ['manual_review']);
  assert.deepEqual(types(other.orderStatus({ ...rejected, eventId: 'repeat' })), []);
  assert.equal(other.getOrder(reference).refund, 'failed');
});

test('A new ticket on an existing order cannot activate a code. A different order cannot reuse a payment.', () => {
  const { pos } = setup();
  pos.payment(paid);
  pos.orderStatus(reply('accepted'));
  assert.deepEqual(types(pos.orderStatus({ ...reply('ready'), posOrderId: 'another' })), ['manual_review']);
  assert.equal(pos.getOrder(reference).pickupEligible, false);
  const second = { orderId: 'snack', razorpayOrderId: 'new-checkout' };
  pos.startOrder({ ...checkout, ...second });
  assert.throws(() => pos.payment({ ...paid, ...second, eventId: 'new-capture' }), /already assigned/);
});
