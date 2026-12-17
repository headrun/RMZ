import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

function validId(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

// Reconcile synthetic payment observations only. No collection or refund is initiated.
export function createBilling({ campusId, tenantId, service, checkScope, paymentOwners }) {
  const bills = new Map();
  const orders = new Map();
  const seen = new Map();
  const get = (id) => structuredClone(bills.get(id) ?? null);

  function open(id, amountPaise, payer) {
    if (!Number.isSafeInteger(amountPaise) || amountPaise < 0) throw new Error('Invalid amount');
    if (bills.has(id)) throw new Error('Bill already exists');
    const digest = createHash('sha256').update(JSON.stringify([campusId, tenantId, service, id])).digest('hex');
    const orderId = 'mob_' + digest.slice(0, 32);
    const bill = { campusId, tenantId, orderId, amountPaise, payer, currency: 'INR',
      status: amountPaise === 0 ? 'no_fee' : 'pending' };
    bills.set(id, bill);
    orders.set(orderId, bill);
  }

  function bindOrder(id, razorpayOrderId) {
    const bill = bills.get(id);
    if (!bill || !bill.amountPaise || !validId(razorpayOrderId)) throw new Error('No payable bill');
    const key = 'order:' + razorpayOrderId;
    if ((bill.razorpayOrderId && bill.razorpayOrderId !== razorpayOrderId) ||
      (paymentOwners.has(key) && paymentOwners.get(key) !== bill)) throw new Error('Order conflict');
    paymentOwners.set(key, bill);
    bill.razorpayOrderId = razorpayOrderId;
    return get(id);
  }

  function reconcile(snapshot) {
    checkScope(snapshot);
    const { orderId, razorpayOrderId, eventId, paymentId, status, captured, amountPaise,
      currency, amountRefundedPaise: refunded } = snapshot;
    const bill = orders.get(orderId);
    if (!bill?.razorpayOrderId || bill.razorpayOrderId !== razorpayOrderId) throw new Error('Unmatched order');
    if (!validId(eventId) || !validId(paymentId)) throw new Error('Missing payment reference');
    if (seen.has(eventId)) {
      if (!isDeepStrictEqual(seen.get(eventId), snapshot)) throw new Error('Payment event conflict');
      return structuredClone(bill);
    }
    const key = 'payment:' + paymentId;
    if (paymentOwners.has(key) && paymentOwners.get(key) !== bill) throw new Error('Payment conflict');

    // A refund, inconsistent amount or second capture requires review. Neither late
    // failures nor a replay of a pre-refund capture can restore a paid state.
    const paid = status === 'captured' && captured === true;
    const unpaid = ['created', 'pending', 'authorized', 'failed'].includes(status) && captured === false;
    seen.set(eventId, structuredClone(snapshot));
    paymentOwners.set(key, bill);
    if (currency !== bill.currency || amountPaise !== bill.amountPaise || refunded !== 0 ||
      (!paid && !unpaid) || (paid && bill.paymentId && bill.paymentId !== paymentId)) {
      bill.status = 'review';
    } else if (bill.status !== 'review' && paid) {
      bill.status = 'paid';
      bill.paymentId = paymentId;
    } else if (bill.status === 'pending' && status === 'failed') {
      bill.status = 'failed';
    }
    return structuredClone(bill);
  }
  return { get, open, bindOrder, reconcile };
}
