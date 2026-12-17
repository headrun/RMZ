// Internal, server-only adapter boundary. Public APIs and events belong to S06 and S08.
import { failure, id, instant, paise, revision } from '@rmz/contracts/core';
import type { Authority } from '@rmz/contracts/core';
import { z } from 'zod';

const route = z.strictObject({
  tenantId: id, campusId: id, vendor: id, interfaceVersion: id, accountId: id,
  environment: z.enum(['SIMULATION', 'SANDBOX', 'LIVE']),
});
const amount = paise.positive();
const currency = z.literal('INR');
const unknownOutcome = z.strictObject({ status: z.literal('UNKNOWN'), retry: z.literal('LOOKUP') });
const method = z.enum(['UPI', 'CARD', 'MEAL_CARD']);
const flow = z.enum(['HOSTED', 'REDIRECT']);
const source = z.discriminatedUnion('sourceType', [
  z.strictObject({ sourceType: z.literal('FOOD'), sourceId: id, outletId: id, mealEligible: z.boolean() }),
  z.strictObject({ sourceType: z.literal('EVENT'), sourceId: id, organiserId: id }),
  z.strictObject({ sourceType: z.enum(['PARKING', 'EV', 'BOOKING']), sourceId: id }),
]);
const attempt = z.strictObject({ route, obligationId: id, attemptId: id });
const charge = attempt.extend({
  source, method, amountPaise: amount, currency, channel: z.enum(['EMPLOYEE', 'VISITOR_WEB']),
}).refine(c => c.method !== 'MEAL_CARD' || (c.source.sourceType === 'FOOD' && c.source.mealEligible));
const payment = z.union([
  unknownOutcome,
  attempt.extend({ status: z.enum(['PENDING', 'AUTHORISED', 'DECLINED']), providerOrderId: id }),
  attempt.extend({
    status: z.literal('CAPTURED'), providerOrderId: id, providerPaymentId: id,
    amountPaise: amount, currency, refundedPaise: paise,
  }).refine(p => p.refundedPaise <= p.amountPaise),
]);

// Opaque, stable IDs survive an unknown acknowledgement, before any provider ID is available.
const instruction = attempt.extend({ instructionId: id, captureId: id });
const debit = instruction.extend({ amountPaise: amount, currency, approvalId: id });
const payee = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('OUTLET'), outletId: id }),
  z.strictObject({ kind: z.literal('ORGANISER'), organiserId: id }),
]);
const transfer = debit.extend({ payee, payoutId: id, termsId: id, termsVersion: revision, dueAt: instant });
const adjustment = z.discriminatedUnion('kind', [
  debit.extend({
    kind: z.literal('REFUND'), reversalId: id,
    reason: z.enum(['POS_REJECTED', 'CANCELLED', 'EXPIRED', 'CORRECTION']),
  }),
  transfer.extend({ kind: z.literal('PAYOUT') }),
  transfer.extend({ kind: z.literal('HOLD'), disputeId: id, transferInstructionId: id.optional() }),
  debit.extend({ kind: z.literal('RELEASE'), holdInstructionId: id, disputeId: id }),
  debit.extend({ kind: z.literal('REVERSE_TRANSFER'), transferInstructionId: id, reversalId: id }),
]);
const adjustmentStatus = z.union([
  unknownOutcome,
  instruction.extend({
    providerRef: id, amountPaise: amount, currency,
    status: z.enum(['PENDING', 'FAILED', 'PROCESSED', 'ON_HOLD', 'REVERSED']),
  }),
]);
const statementRow = z.strictObject({
  providerOrderId: id, providerPaymentId: id, providerRef: id, rowId: id,
  kind: z.enum(['CAPTURE', 'REFUND', 'PAYOUT', 'REVERSAL', 'ADJUSTMENT']),
  currency, amountPaise: amount, creditPaise: paise, debitPaise: paise, feesPaise: paise, taxPaise: paise,
  settlement: z.discriminatedUnion('status', [
    z.strictObject({ status: z.enum(['PENDING', 'ON_HOLD', 'FAILED']) }),
    z.strictObject({ status: z.literal('SETTLED'), settlementId: id, settledAt: instant, bankRef: id }),
  ]),
});

// Both transports must validate the same request and normalized response.
function operation<I extends z.ZodType, O extends z.ZodType>(input: I, output: O) {
  return { input, output };
}
type Context = Readonly<{ authority: Authority; correlationId: string; operationId: string }>;
type Reply<T> = Promise<{ ok: true; value: T } | { ok: false; error: z.infer<typeof failure> }>;
type Port<T extends Record<string, { input: z.ZodType; output: z.ZodType }>> = {
  readonly [K in keyof T]: (context: Context, request: z.infer<T[K]['input']>) => Reply<z.infer<T[K]['output']>>;
};

// Ephemeral bytes at trusted ingress only. A verified callback commits a lookup hint, never a sale.
type Delivery = Readonly<{ rawBody: Uint8Array; signature: string; eventId: string }>;
type Receipt = 'QUEUED' | 'DUPLICATE' | 'DENIED' | 'RETRY';
export const payments = {
  capabilities: operation(route, z.strictObject({
    methods: z.array(z.strictObject({ method, flow, minimumPaise: amount })).nonempty(),
    partialRefund: z.boolean(), refundAfterPayout: z.boolean(), transferReversal: z.boolean(),
    disputes: z.enum(['UNPROVEN', 'SEPARATE_INSTRUCTIONS', 'PARTIAL_HOLD']),
  })),
  startCheckout: operation(charge, z.union([
    unknownOutcome,
    attempt.extend({ providerOrderId: id, flow, checkoutHandle: id, expiresAt: instant }),
  ])),
  lookupPayment: operation(attempt, payment),
  submitInstruction: operation(adjustment, adjustmentStatus),
  lookupInstruction: operation(instruction, adjustmentStatus),
  statement: operation(
    z.strictObject({ route, from: instant, until: instant, cursor: id.optional() }),
    z.strictObject({ route, rows: z.array(statementRow), nextCursor: id.nullable() }),
  ),
};
export type PaymentProvider = Port<typeof payments> & {
  verifyReturn(context: Context, key: z.infer<typeof attempt>, body: Uint8Array): Reply<z.infer<typeof payment>>;
  receiveCallback(delivery: Delivery): Promise<Receipt>;
};

const outlet = route.extend({ outletId: id, locationId: id });
const ticket = z.strictObject({ route: outlet, orderId: id, posReference: id });
const item = z.strictObject({ sku: id, name: z.string().min(1).max(160), pricePaise: paise, stock: revision });
const line = z.strictObject({ sku: id, quantity: z.int().positive().max(99), pricePaise: paise });
const prepaid = ticket.extend({
  obligationId: id, menuVersion: revision, grossPaise: paise, currency,
  lines: z.array(line).nonempty().max(50), funding: z.literal('CONFIRMED'),
  channel: z.enum(['EMPLOYEE', 'VISITOR_WEB']), fulfilment: z.enum(['PICKUP', 'DESK']),
}).refine(o => o.channel !== 'VISITOR_WEB' || o.fulfilment === 'PICKUP')
  .refine(o => new Set(o.lines.map(l => l.sku)).size === o.lines.length)
  .refine(o => o.lines.reduce((sum, l) => sum + l.quantity * l.pricePaise, 0) === o.grossPaise);
const orderStatus = z.union([
  unknownOutcome,
  ticket.extend({ status: z.literal('REJECTED'), eventId: id, reasonCode: id, posOrderId: id.optional() }),
  ticket.extend({
    status: z.enum(['ACCEPTED', 'PREPARING', 'READY', 'PICKED_UP', 'CANCELLED']),
    eventId: id, posOrderId: id,
  }),
]);
const posPolicy = z.strictObject({
  lookup: z.enum(['ORIGINAL_REFERENCE', 'UNAVAILABLE']),
  preventsDuplicates: z.boolean(), cancellation: z.enum(['BEFORE_ACCEPTANCE', 'UNTIL_READY', 'STAFF_ONLY']),
  retryLimit: revision, reviewAfterMs: z.int().positive(),
}).refine(p => !p.retryLimit || (p.lookup === 'ORIGINAL_REFERENCE' && p.preventsDuplicates));

export const pos = {
  capabilities: operation(outlet, posPolicy),
  menu: operation(outlet, z.strictObject({
    route: outlet, version: revision, asOf: instant, items: z.array(item),
  }).refine(m => new Set(m.items.map(i => i.sku)).size === m.items.length)),
  submit: operation(prepaid, orderStatus),
  lookup: operation(ticket, orderStatus),
  cancel: operation(ticket.extend({ cancellationId: id, approvalId: id }), orderStatus),
};
export type OutletPosProvider = Port<typeof pos> & {
  receiveCallback(delivery: Delivery): Promise<Receipt>;
};

// Reconcile against a separate, complete RMZ roster. A vendor list alone cannot prove coverage.
const result = z.union([
  z.strictObject({ status: z.literal('UNTESTED') }),
  z.strictObject({ status: z.enum(['PASSED', 'FAILED']), evidenceId: id, at: instant }),
]);
export const outletKey = outlet.pick({
  tenantId: true, campusId: true, outletId: true, vendor: true, interfaceVersion: true, locationId: true,
});
export const inventoryRow = outletKey.extend({
  commercialScope: z.enum(['PRE_SIGNOFF', 'EXISTING_INTERFACE', 'CHANGE_PENDING', 'CHANGE_APPROVED']),
  scopeRecordId: id, accessAt: instant.nullable(), accountRef: id.nullable(), policy: posPolicy,
  ownerId: id, incidentContactRef: id, retestOwnerId: id,
  sandbox: result, live: result, retest: z.union([result, z.strictObject({ status: z.literal('NOT_DUE') })]),
});

export function inventoryIssues(roster: z.infer<typeof outletKey>[], rows: z.infer<typeof inventoryRow>[]) {
  const key = (r: z.infer<typeof outletKey>) =>
    JSON.stringify([r.tenantId, r.campusId, r.outletId, r.locationId, r.vendor, r.interfaceVersion]);
  const missing = new Set(roster.map(key));
  const issues: string[] = [];
  if (!missing.size || missing.size !== roster.length) issues.push('INVALID_ROSTER');
  for (const row of rows) {
    const k = key(row);
    if (!missing.delete(k)) issues.push('DUPLICATE_OR_UNLISTED ' + k);
    if (row.commercialScope === 'CHANGE_PENDING') issues.push('SCOPE_REVIEW ' + k);
    if (!row.accessAt || !row.accountRef || row.sandbox.status !== 'PASSED' || row.live.status !== 'PASSED'
        || row.sandbox.evidenceId === row.live.evidenceId
        || !['PASSED', 'NOT_DUE'].includes(row.retest.status)) issues.push('UNVERIFIED ' + k);
  }
  return issues.concat([...missing].map(k => 'MISSING ' + k));
}
