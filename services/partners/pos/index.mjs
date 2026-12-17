import { isDeepStrictEqual } from 'node:util';
import { cart, check, count, createCatalog, id } from './catalog.mjs';

const progression = ['pending', 'accepted', 'preparing', 'ready', 'picked_up'];
const paymentKeys = ['razorpayOrderId', 'paymentId', 'amountPaise', 'currency', 'status'];
const select = (input, fields) => Object.fromEntries(fields.map(key => [key, input[key]]));

// Commands describe work for other services. This local adapter performs no I/O.
export function createPosAdapter({ scope, policy, now = Date.now }) {
  const boundary = select(scope, ['campusId', 'tenantId', 'outletId']);
  for (const [key, value] of Object.entries(boundary)) id(value, key);
  const {
    reviewAfterMs, refundReviewAfterMs, supportsLookup = false, preventsDuplicates = false,
    retryLimit = 0, refundOnRejection = false,
  } = policy;
  count(reviewAfterMs, 'reviewAfterMs', 1);
  count(refundReviewAfterMs, 'refundReviewAfterMs', 1);
  count(retryLimit, 'retryLimit');
  check([supportsLookup, preventsDuplicates, refundOnRejection].every(value => typeof value === 'boolean'),
    'Expected boolean POS policy flags');

  const catalog = createCatalog();
  const orders = new Map();
  const events = new Map();

  function authorize(input) {
    check(Object.keys(boundary).every(key => input[key] === boundary[key]), 'Wrong POS scope');
  }

  function locate(input) {
    authorize(input);
    const order = orders.get(id(input.orderId, 'orderId'));
    check(order, 'Unknown order');
    return order;
  }

  function assertUnique(orderId, key, value) {
    id(value, key);
    for (const order of orders.values()) {
      check(order.orderId === orderId || order[key] !== value, `${key} already assigned`);
    }
  }

  function view(order) {
    const eligible = order.payment === 'captured' && !order.review && !order.refund;
    const { intent, ...snapshot } = order;
    return structuredClone({
      ...snapshot,
      pickupEligible: eligible && order.fulfilment === 'pickup' && order.status === 'ready',
      payoutEligible: eligible && order.status === 'picked_up',
    });
  }

  function menu(input) {
    authorize(input);
    return { ...boundary, ...catalog.read() };
  }

  function syncMenu(input) {
    authorize(input);
    catalog.sync(input);
    return menu(input);
  }

  function quote(input) {
    authorize(input);
    const selected = cart(input);
    return { ...boundary, ...selected, ...catalog.quote(selected) };
  }

  function startOrder(input) {
    authorize(input);
    const intent = {
      orderId: id(input.orderId, 'orderId'), razorpayOrderId: id(input.razorpayOrderId, 'razorpayOrderId'),
      ...cart(input),
    };
    const previous = orders.get(intent.orderId);
    if (previous) {
      check(isDeepStrictEqual(previous.intent, intent), 'Conflicting order replay');
      return view(previous);
    }
    assertUnique(intent.orderId, 'razorpayOrderId', intent.razorpayOrderId);
    const order = {
      ...boundary, ...intent, ...catalog.quote(intent), intent,
      status: 'awaiting_payment', payment: 'pending', attempts: 0, review: null, refund: null,
      history: [{ at: now(), type: 'order_registered' }],
    };
    orders.set(order.orderId, order);
    return view(order);
  }

  // Commit a callback and its commands together in memory. Never replay an emitted command.
  function apply(source, input, fields, transition) {
    const current = locate(input);
    const eventId = id(input.eventId, 'eventId');
    const key = JSON.stringify([source, eventId]);
    const evidence = select(input, ['orderId', ...fields]);
    const previous = events.get(key);
    if (previous && isDeepStrictEqual(previous, evidence)) {
      return { order: view(current), commands: [] };
    }
    check(!previous || previous.orderId === current.orderId, 'Event assigned to another order');
    const order = structuredClone(current);
    const commands = [];
    const at = count(now(), 'time');
    order.history.push({ at, type: source, eventId, ...structuredClone(evidence) });
    function emit(type, detail) {
      order.history.push({ at, type });
      commands.push({ type, ...boundary, orderId: order.orderId, ...detail });
    }
    function review(reason) {
      if (order.review === reason) return;
      order.review = reason;
      order.history.push({ at, reason });
      emit('manual_review', { reason, history: structuredClone(order.history) });
    }
    function dispatch() {
      order.status = 'pending';
      order.attempts++;
      order.lookupAttempt = null;
      emit('dispatch_order', select(order, ['channel', 'fulfilment', 'lines', 'amountPaise', 'currency']));
    }
    function signalReady() {
      if (order.status !== 'ready' || order.review || order.readySignalled) return;
      emit(order.fulfilment === 'desk' ? 'runner_ready' : 'issue_pickup_code', { posOrderId: order.posOrderId });
      order.readySignalled = true;
    }
    if (previous) {
      review('conflicting_event');
    } else {
      transition({ order, at, emit, review, dispatch, signalReady });
      events.set(key, structuredClone(evidence));
    }
    orders.set(order.orderId, order);
    return { order: view(order), commands: structuredClone(commands) };
  }

  function reconcileAmount(order, input) {
    check(input.razorpayOrderId === order.razorpayOrderId && input.currency === order.currency &&
      input.amountPaise === order.amountPaise, 'Payment reference or amount mismatch');
  }

  function payment(input) {
    return apply('payment', input, [...paymentKeys, 'captured', 'amountRefundedPaise'],
      ({ order, at, review, dispatch }) => {
        reconcileAmount(order, input);
        assertUnique(order.orderId, 'paymentId', input.paymentId);
        check(['created', 'authorized', 'captured', 'failed', 'refunded'].includes(input.status),
          'Unknown payment status');
        if (input.status === 'refunded' || input.amountRefundedPaise > 0) {
          if (!order.refund || order.paymentId !== input.paymentId) review('unexpected_refund');
          return;
        }
        if (input.status !== 'captured') {
          if (order.payment !== 'captured') {
            order.paymentAttemptId = input.paymentId;
            order.payment = input.status === 'failed' ? 'failed' : 'pending';
          }
          return;
        }
        check(input.captured === true && input.amountRefundedPaise === 0, 'Unverified capture');
        if (order.paymentId) {
          if (order.paymentId !== input.paymentId) review('multiple_captures');
          return;
        }
        if (order.review === 'unconfirmed_payment') order.review = null;
        if (order.review) return;
        order.paymentId = input.paymentId;
        order.payment = 'captured';
        order.reviewAt = at + reviewAfterMs;
        dispatch();
      });
  }

  function orderStatus(input) {
    return apply('order_status', input, ['status', 'posOrderId', 'lookupAttempt'],
      ({ order, at, emit, review, dispatch, signalReady }) => {
        check(order.attempts > 0, 'Order has not been dispatched');
        const { status, posOrderId } = input;
        if (status === 'unknown') {
          count(input.lookupAttempt, 'lookupAttempt', 1);
          if (order.status !== 'pending' || order.review || input.lookupAttempt < order.attempts) return;
          check(order.lookupAttempt === order.attempts && input.lookupAttempt === order.attempts,
            'Missing order lookup');
          order.lookupAttempt = null;
          if (at >= order.reviewAt || !preventsDuplicates || order.attempts > retryLimit) {
            return review('unconfirmed_order');
          }
          return dispatch();
        }
        check(status === 'rejected' || progression.indexOf(status) > 0, 'Unknown POS status');
        if (order.status === 'rejected') {
          if (status !== 'rejected' || (posOrderId && posOrderId !== order.posOrderId)) {
            review('conflict_after_rejection');
          }
          return;
        }
        if (order.posOrderId && posOrderId !== order.posOrderId) return review('conflicting_pos_id');
        if (posOrderId !== undefined) {
          assertUnique(order.orderId, 'posOrderId', posOrderId);
          order.posOrderId = posOrderId;
        }
        if (status === 'rejected') {
          if (order.status === 'picked_up') return review('rejection_after_pickup');
          order.status = 'rejected';
          if (!refundOnRejection || (order.review && order.review !== 'unconfirmed_order')) {
            return review('refund_needs_approval');
          }
          order.refund = 'pending';
          order.refundReviewAt = at + refundReviewAfterMs;
          emit('request_refund', {
            paymentId: order.paymentId, amountPaise: order.amountPaise, currency: order.currency,
            reason: 'pos_rejected', policyApproved: true,
          });
          return;
        }
        id(posOrderId, 'posOrderId');
        if (progression.indexOf(status) <= progression.indexOf(order.status)) return;
        order.status = status;
        signalReady();
      });
  }

  function refundStatus(input) {
    return apply('refund_status', input, [...paymentKeys, 'refundId'], ({ order, at, review }) => {
      reconcileAmount(order, input);
      check(order.status === 'rejected' && input.paymentId === order.paymentId, 'Unexpected refund');
      assertUnique(order.orderId, 'refundId', input.refundId);
      check(['pending', 'processed', 'failed'].includes(input.status), 'Unknown refund status');
      if (order.refundId && order.refundId !== input.refundId) return review('conflicting_refund_id');
      order.refundId = input.refundId;
      // Finance may have resolved a rejection manually when automatic refunds were disabled.
      order.refund ??= 'pending';
      order.refundReviewAt ??= at + refundReviewAfterMs;
      if (order.refund === 'processed') {
        if (input.status === 'failed') review('conflict_after_refund');
        return;
      }
      if (input.status !== 'pending') order.refund = input.status;
      if (input.status === 'failed') review('refund_failed');
    });
  }

  // The caller drives lookups using a distinct event ID for each scheduled check.
  function recover(input) {
    return apply('recovery', input, [], ({ order, at, emit, review }) => {
      if (order.refund === 'pending') {
        if (at >= order.refundReviewAt) return review('unconfirmed_refund');
        emit('lookup_refund', select(order, ['paymentId', 'refundId', 'razorpayOrderId']));
      } else if (order.review) {
        return;
      } else if (order.status === 'awaiting_payment') {
        if (order.payment === 'failed') return;
        order.paymentReviewAt ??= at + reviewAfterMs;
        if (at >= order.paymentReviewAt) return review('unconfirmed_payment');
        emit('lookup_payment', { razorpayOrderId: order.razorpayOrderId, paymentId: order.paymentAttemptId });
      } else if (order.status === 'pending') {
        if (!supportsLookup || at >= order.reviewAt) return review('unconfirmed_order');
        order.lookupAttempt = order.attempts;
        emit('lookup_order', { lookupAttempt: order.lookupAttempt });
      }
    });
  }

  function recordDecision(input) {
    return apply('review_decision', input, ['reviewerId', 'evidenceId', 'decision'], ({ order, emit, signalReady }) => {
      check(order.review, 'No open review');
      id(input.reviewerId, 'reviewerId');
      id(input.evidenceId, 'evidenceId');
      const confirmed = progression.indexOf(order.status) > 0 && input.decision === 'order_confirmed';
      const refunded = order.refund === 'processed' && input.decision === 'refund_confirmed';
      check(confirmed || refunded, 'Decision requires a verified outcome');
      order.review = null;
      signalReady();
      emit('notify_resolution', { decision: input.decision });
    });
  }

  return { menu, syncMenu, quote, startOrder, getOrder: input => view(locate(input)),
    payment, orderStatus, refundStatus, recover, recordDecision };
}
