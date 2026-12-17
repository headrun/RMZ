import { createHmac, timingSafeEqual } from 'node:crypto';
import { id } from '@rmz/contracts/core';
import { z } from 'zod';
import type { PaymentTransport } from './payment.ts';
import { requireThat } from './boundary.ts';

export function matchSignature(secret: string, message: string | Uint8Array, signature: string) {
  return /^[a-f0-9]{64}$/i.test(signature) && timingSafeEqual(
    createHmac('sha256', secret).update(message).digest(), Buffer.from(signature, 'hex'),
  );
}
const checkout = z.strictObject({
  razorpay_order_id: id, razorpay_payment_id: id, razorpay_signature: z.string(),
});
const notification = z.object({
  entity: z.literal('event'), account_id: id, created_at: z.int().positive().max(253402300799),
  event: z.enum(['payment.captured', 'payment.authorized', 'payment.failed',
    'refund.created', 'refund.failed', 'refund.processed']),
  payload: z.object({ payment: z.object({ entity: z.object({
    entity: z.literal('payment'), id, order_id: id, currency: z.literal('INR'),
  }) }) }),
});

// Synthetic single-transfer batches only. A signed settlement ID schedules
// reconciliation of an existing order. No amount or bank proof is taken from
// a webhook, and real transports have no synthetic statement resolver.
const settlement = z.strictObject({
  entity: z.literal('event'), account_id: id, created_at: z.int().positive().max(253402300799),
  event: z.literal('settlement.processed'),
  payload: z.strictObject({ settlement: z.strictObject({ entity: z.strictObject({
    entity: z.literal('settlement'), id, status: z.literal('processed'),
  }) }) }),
});

export function simulationSettlement(secret: string, locate: (settlementId: string) => string | undefined):
  PaymentTransport['authenticate'] {
  return async ({ rawBody, signature }) => {
    if (!matchSignature(secret, rawBody, signature)) return null;
    try {
      const event = settlement.parse(JSON.parse(Buffer.from(rawBody).toString('utf8')));
      const providerRef = locate(event.payload.settlement.entity.id);
      return providerRef ? { providerRef, accountId: event.account_id,
        occurredAt: new Date(event.created_at * 1000).toISOString() } : null;
    } catch { return null; }
  };
}

// The only effect of a webhook is a lookup of the original order. Never accept amounts,
// local references, payment outcomes or caller authority from a callback.
export function razorpaySignatures(checkoutSecret: string, webhookSecret: string):
  Pick<PaymentTransport, 'authenticate' | 'authenticateReturn'> {
  requireThat(checkoutSecret?.trim() && webhookSecret?.trim() && checkoutSecret !== webhookSecret, 'INVALID_INPUT');
  return {
    async authenticate({ rawBody, signature }) {
      if (!matchSignature(webhookSecret, rawBody, signature)) return null;
      try {
        const event = notification.parse(JSON.parse(Buffer.from(rawBody).toString('utf8')));
        return {
          accountId: event.account_id, providerRef: event.payload.payment.entity.order_id,
          occurredAt: new Date(event.created_at * 1000).toISOString(),
        };
      } catch { return null; }
    },
    async authenticateReturn(orderId, body) {
      try {
        const result = checkout.parse(JSON.parse(Buffer.from(body).toString('utf8')));
        if (result.razorpay_order_id !== orderId || !matchSignature(checkoutSecret,
          orderId + '|' + result.razorpay_payment_id, result.razorpay_signature)) return null;
        return result.razorpay_payment_id;
      } catch { return null; }
    },
  };
}
