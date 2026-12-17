import { randomUUID } from 'node:crypto';
import type { Authority, Input, Output } from '@rmz/contracts';
import { id, paise } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/payments-and-finance';
import { ServiceError, type Context } from '@rmz/service-runtime';
import type { Visit, VisitorPayment } from './visitor.ts';

export type Scope = Pick<Authority, 'tenant' | 'campus'>;
export type Intent = Output<'getPaymentIntent'>;
export type Attempt = NonNullable<Intent['latestAttempt']>;
export type SourceRef = Pick<Intent, 'sourceType' | 'sourceId'>;
export type Refund = Output<'getRefund'>;
export type Terms = Output<'getPartnerTerms'>;
export type Payout = Output<'getPartnerPayouts'>['items'][number];
export type Exception = Output<'getReconciliationExceptions'>['items'][number];
export type Report = Output<'getDailyReconciliation'>;
type Voucher = Output<'issueVoucher'>;
type LedgerEntry = Output<'getFinanceTrace'>['entries'][number];

// Injected by a trusted source owner. No price, beneficiary or provider fields come from checkout.
export interface Source extends SourceRef, Scope {
  // Mobility allocates the parking or EV obligation with its session, before collection.
  obligationId?: string;
  // The final Mobility reading stays with the private obligation. Live
  // estimates and the customer's choice of payment method cannot price it.
  evMeter?: {
    providerSessionId: string; meterId: string; tariffId: string; asOf: string;
    startWh: number; latestWh: number; ratePaisePerKwh: number;
  };
  payerId: string;
  payerRole: 'employee' | 'visitor';
  resourceId: string;
  accountId: string;
  grossPaise: number;
  methods: Attempt['method'][];
  partnerId?: string;
  feesPaise?: number;
  taxesPaise?: number;
  eventEndsAt?: string;
  expiresAt?: string;
  mealEligible?: boolean;
  paisePerPoint?: number;
  awardPoints?: number;
  requiresDelivery?: boolean;
  employmentId?: string;
  outstandingOnly?: boolean;
  visit?: Visit;
}

export type Verification = {
  obligationId: string; attemptId: string; accountId: string;
  status: 'PENDING' | 'DECLINED' | 'FAILED' | 'CAPTURED' | 'BILLED';
  providerRef: string; currency: 'INR'; amountPaise: number;
};
export interface Options {
  clock?: () => number;
  visitorPayment?: VisitorPayment;
  visitorSource?: (actor: Authority, reference: SourceRef) => Promise<Source | undefined>;
  // Employee checkout can use live, authenticated owner reads instead of a
  // synchronous projection. Only an active assignment may read past receipts.
  employeeCheckout?: {
    resolve(actor: Authority, reference: SourceRef): Promise<Source | undefined>;
    active(actor: Authority): boolean;
    paisePerPoint: number;
  };
  // These synchronous references are local, side-effect-free snapshots from server-only ports.
  source?: (scope: Scope, reference: SourceRef) => Source | undefined;
  approveVoucher?: (scope: Scope, request: Input<'issueVoucher'>) => 'DISCOUNT' | 'REIMBURSED' | undefined;
  onSchedule?: (scope: Scope, scheduleId: string, instant: string) => boolean;
  approveTerms?: (scope: Scope, request: Input<'setPartnerTerms'>) => boolean;
  refundDue?: (scope: Scope, request: Input<'createRefund'>) => number | undefined;
  verifySuccessor?: (scope: Scope, incoming: Authority, operation: Readonly<JournalRecord>) => boolean;
  verifyDay?: (scope: Scope, report: Report) => boolean;
  verifyEvidence?: (scope: Scope, evidenceId: string, subjectId: string) => boolean;
  checkoutHandle?: (scope: Scope, obligationId: string, attempt: Attempt) => string | undefined;
}

export interface Bill {
  source: Source; intent: Intent; terms?: Terms; voucherId?: string; openedAt: string;
  points: number; earned: number; reserved: boolean; committed: boolean;
  attempts: Attempt[]; ledger: LedgerEntry[]; decisions: Map<string, string>;
  released: boolean; paymentRequested: boolean; delivered: boolean;
  payout?: Payout;
}
export interface Transfer {
  payoutId: string; instructionId: string; amountPaise: number; accountId: string;
  bankRef?: string; settlementId?: string; providerRef?: string; settledAt?: string;
}
export interface JournalRecord {
  obligationId?: string;
  operationId: string;
  originalActor: string;
  resource: string;
  permission: string;
  resultId: string;
}
export interface State {
  bills: Map<string, Bill>;
  refs: Map<string, string>;
  terms: Map<string, Terms>;
  approvals: Map<string, string>;
  vouchers: Map<string, { value: Voucher; remaining: number; reimbursed: boolean }>;
  issued: Map<string, string>;
  points: Map<string, number>;
  captures: Map<string, string>;
  verifiedAttempts: Map<string, Verification>;
  refundReferences: Map<string, string>;
  resolutions: Map<string, string>;
  extraReversals: Map<string, string>;
  endedEmployments: Set<string>;
  refunds: Map<string, Refund>;
  disputes: Map<string, Output<'openPayoutDispute'>>;
  claims: Map<string, string>;
  transfers: Map<string, Transfer>;
  cases: Map<string, Exception>;
  days: Map<string, Report>;
  operations: Map<string, JournalRecord[]>;
  events: { type: keyof typeof domain.emits; version: number; data: unknown }[];
  recovery: { obligationId: string; action: 'LOOKUP' | 'REQUEST_PAYMENT' | 'FINANCE_REVIEW' }[];
}
export function emptyState(): State {
  return {
    bills: new Map(), refs: new Map(), terms: new Map(), approvals: new Map(),
    vouchers: new Map(), issued: new Map(), points: new Map(), captures: new Map(),
    verifiedAttempts: new Map(), refundReferences: new Map(), resolutions: new Map(),
    extraReversals: new Map(), endedEmployments: new Set(), refunds: new Map(), disputes: new Map(), claims: new Map(), transfers: new Map(),
    cases: new Map(), days: new Map(), operations: new Map(), events: [], recovery: [],
  };
}

export function requireState(test: unknown, code: ServiceError['code'] = 'CONFLICT'): asserts test {
  if (!test) throw new ServiceError(code);
}
export function find<T>(value: T | undefined): T {
  requireState(value !== undefined, 'NOT_FOUND');
  return value;
}
export function expectVersion(value: { version: number }, expected: number) {
  requireState(value.version === expected, 'VERSION_CONFLICT');
}
export function amount(n: number) {
  requireState(paise.safeParse(n).success, 'INVALID_INPUT');
  return n;
}
export function validId(value: string) {
  requireState(id.safeParse(value).success, 'INVALID_INPUT');
  return value;
}
export const uid = () => randomUUID() as string;
export const key = (...fields: (string | number | undefined)[]) => JSON.stringify(fields);
export const ref = (source: SourceRef) => key(source.sourceType, source.sourceId);
export const dayOf = (ms: number) => new Date(ms + 19_800_000).toISOString().slice(0, 10);
export const share = (base: number, bps: number) =>
  Math.floor(base / 10000) * bps + Math.floor((base % 10000) * bps / 10000);
export const owner = {
  FOOD: 'food-ordering', PARKING: 'mobility', EV: 'mobility', BOOKING: 'bookings', EVENT: 'events',
};
export function actorKey(a: Authority, operationId: string) {
  return key(a.principal, a.role, a.grantId, a.resource, a.shiftId, operationId);
}
export function requireCampus(ctx: Context, role = 'finance') {
  requireState(ctx.authority.role === role && ctx.authority.resource === ctx.campus, 'FORBIDDEN');
}
export function sourceOwner(a: Authority, source: SourceRef) {
  return a.role === owner[source.sourceType] && a.resource === source.sourceId;
}
export function payer(a: Authority, s: Source) {
  return a.principal === s.payerId && a.resource === s.resourceId && a.role === s.payerRole;
}
export function verifyPartner(ctx: Context, id: string, kind: Terms['partnerKind']) {
  const a = ctx.authority;
  if (a.role === 'finance') return requireCampus(ctx);
  requireState(a.role === kind.toLowerCase() && a.resource === id, 'FORBIDDEN');
}
export function page<T>(items: T[], input: { cursor?: string; limit?: number }) {
  const start = Number(input.cursor ?? 0);
  requireState(Number.isSafeInteger(start) && start >= 0 && String(start) === (input.cursor ?? '0'), 'INVALID_INPUT');
  const end = start + (input.limit ?? 50);
  return { items: items.slice(start, end), ...(end < items.length && { nextCursor: String(end) }) };
}
