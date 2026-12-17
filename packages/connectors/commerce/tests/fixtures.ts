import type { z } from 'zod';
import { payments, pos } from '../src/index.ts';
import type { PaymentProvider, PaymentRoute, PosRoute, Repository } from '../src/index.ts';

export const time = Date.parse('2026-12-16T06:00:00Z');
export const instant = new Date(time).toISOString();
export const route: PaymentRoute = { tenantId: 'tenant', campusId: 'north', accountId: 'acc_meal',
  environment: 'SIMULATION', vendor: 'razorpay', interfaceVersion: 'v1' };
export const outlet: PosRoute = { ...route, accountId: 'pos_a', vendor: 'test-pos', outletId: 'coffee', locationId: 'tower-a' };
export function context(action: string, operation = action, mode: 'POS' | 'PAYMENT' = 'PAYMENT'):
  Parameters<PaymentProvider['lookupPayment']>[0] {
  const role = mode === 'POS' ? 'food-ordering' : 'payments-and-finance';
  const permissions = [role + '.' + action];
  if (action === 'verifyReturn') permissions.push(role + '.lookupPayment');
  return { authority: { principal: 'worker', role, permissions, tenant: route.tenantId, campus: route.campusId,
    resource: mode === 'POS' ? outlet.outletId : route.accountId, sessionId: 'session', grantId: 'grant', grantVersion: 1 },
    correlationId: 'trace', operationId: 'opaque-operation-id-test-' + operation };
}
export const posContext = (action: string, operation?: string) => context(action, operation, 'POS');
export const attempt = { route, attemptId: 'attempt_1', obligationId: 'due_1' };
export const charge: z.infer<typeof payments.startCheckout.input> = {
  ...attempt, source: { sourceType: 'FOOD', sourceId: 'lunch', mealEligible: true, outletId: outlet.outletId },
  channel: 'VISITOR_WEB', amountPaise: 16_000, currency: 'INR', method: 'UPI',
};
export const paymentOptions = () => ({
  seed: 'fixture', route, now: () => time, authorize: async () => true,
  policy: payments.capabilities.output.parse({
    methods: [{ method: 'UPI', flow: 'REDIRECT', minimumPaise: 100 }, { method: 'MEAL_CARD', flow: 'HOSTED', minimumPaise: 100 }],
    partialRefund: true, transferReversal: true, refundAfterPayout: true, disputes: 'SEPARATE_INSTRUCTIONS',
  }),
});
export const menu = { route: outlet, asOf: instant, version: 1,
  items: [{ sku: 'coffee', name: 'Coffee', pricePaise: 20_000, stock: 1 }] };
export const ticket = { route: outlet, orderId: 'lunch', posReference: 'ref_1' };
export const order: z.infer<typeof pos.submit.input> = {
  ...ticket, obligationId: 'due_1', menuVersion: 1, grossPaise: 20_000, currency: 'INR',
  lines: [{ sku: 'coffee', pricePaise: 20_000, quantity: 1 }], funding: 'CONFIRMED',
  channel: 'VISITOR_WEB', fulfilment: 'PICKUP',
};
export const posOptions = () => ({
  route: outlet, seed: 'fixture', now: () => time, authorize: async () => true, menu, maxMenuAgeMs: 30_000,
  policy: pos.capabilities.output.parse({ lookup: 'ORIGINAL_REFERENCE', preventsDuplicates: true,
    retryLimit: 1, reviewAfterMs: 60_000, cancellation: 'UNTIL_READY' }),
});

export function store<T>(initial: T): Repository<T> {
  let saved = initial;
  return { async atomic(change) {
    const next = structuredClone(saved);
    const answer = change(next);
    saved = next;
    return structuredClone(answer);
  } };
}
export function value<T>(response: { ok: true; value: T } | { ok: false; error: { code: string } }) {
  if (!response.ok) throw new Error(response.error.code);
  return response.value;
}
