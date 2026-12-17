import { isDeepStrictEqual } from 'node:util';
import type { Authority } from '@rmz/contracts';
import { authority, id, instant, revision } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/payments-and-finance';
import { ServiceError, type GatewayCall } from '@rmz/service-runtime';
import type { Funding } from './funding.ts';
import { actorKey, payer, ref, requireState, type Bill, type Options, type Scope, type Source } from './model.ts';

type Member = { visitId: string; memberId: string; entitlementId: string };
export type Visit = Member & { towerId: string };
type Site = Member & Scope & { resource: string };
type Ticket = Site & { guestId: string; resourceId: string };
type Stamp = { version: number; expiresAt: string };

export type VisitorPaymentRequest = Ticket & { purpose: 'STATUS' | 'PAYMENT' } & (
  | { sourceType: 'FOOD'; obligationId?: string }
  | { sourceType: 'PARKING'; obligationId: string }
);

// Private writer projections only. The public checkout supplies no grant, amount or ownership data.
export interface VisitorPaymentEvidence {
  grant: Visit & {
    authority: Authority; kind: string; invitationId: string; version: number;
    grantActive: boolean; sessionActive: boolean; grantStartsAtMs: number; grantEndsAtMs?: number;
    sessionExpiresAtMs: number; services?: readonly string[]; outletIds?: readonly string[];
    resourceId?: string; parentGrantId?: string; eligibilityVersion?: number; eligibilityExpiresAtMs?: number;
    parkingVersion?: number; obligationId?: string;
  };
  entitlement: Stamp & (
    | Site & { kind: 'VISITOR'; holder: string; startsAt: string }
    | Ticket & { kind: 'PARKING_PAYMENT' | 'RETURN' | 'ORDER' | 'CLAIM'; openedAt: string; checkedOutAt: string }
  );
  owner: Stamp & (
    | Scope & Visit & { guestId: string; outletId: string; orderId: string; grossPaise: number;
        status: string; obligationId?: string }
    | Ticket & { payer: 'VISITOR'; state: 'UNPAID' | 'REQUESTED' | 'ESCALATED' | 'PENDING';
        obligationId: string; openedAt: string; feePaise: number; benefitPaise: number; cashPaise: number }
  );
}
type Evidence = VisitorPaymentEvidence | undefined;
export type VisitorPayment = (actor: Authority, request: VisitorPaymentRequest) => Evidence | Promise<Evidence>;

function ensure(ok: unknown): asserts ok {
  requireState(ok, 'FORBIDDEN');
}
function validVersion(v: unknown) {
  return revision.safeParse(v).success && v !== 0;
}
function time(s: string) {
  ensure(instant.safeParse(s).success);
  return Date.parse(s);
}
function sameMember(a: Member, b: Member) {
  return a.visitId === b.visitId && a.memberId === b.memberId && a.entitlementId === b.entitlementId;
}
function sameSite(a: Scope, b: Scope) {
  return a.tenant === b.tenant && a.campus === b.campus;
}

const operations = domain.operations;
function paymentRecord(e: Funding, a: Authority, operationId: string) {
  const records = e.s.operations.get(actorKey(a, operationId));
  ensure(records?.length === 1);
  const [record] = records;
  ensure(record.obligationId && record.originalActor === a.principal && record.resource === a.resource &&
    record.operationId === operationId && a.permissions.includes(record.permission));
  const b = e.read(a, record.obligationId);
  ensure((record.permission === operations.createPaymentIntent.permission && record.resultId === b.intent.obligationId) ||
    (record.permission === operations.startPaymentAttempt.permission && b.attempts.some(t => t.attemptId === record.resultId)));
  return b;
}

export function visitorTarget(e: Funding, call: GatewayCall) {
  const parsed = authority.safeParse(call.authority);
  ensure(parsed.success);
  const a = parsed.data;
  const op = call.operation;
  ensure(a.role === 'visitor' && !a.shiftId && call.domain === domain.name && sameSite(call, a) &&
    (op === 'createPaymentIntent' || op === 'getPaymentIntent' || op === 'getPaymentMethods' ||
     op === 'getFinanceOperation' || op === 'startPaymentAttempt') && a.permissions.includes(operations[op].permission));
  const input = operations[op].input.safeParse(call.input);
  requireState(input.success, 'INVALID_INPUT');
  let bill: Bill | undefined;
  let source: Source;
  if ('sourceType' in input.data) {
    ensure(input.data.sourceType === 'FOOD' && !input.data.pointsToSpend && !input.data.voucherId);
    source = e.source(input.data);
    const existing = e.s.refs.get(ref(source));
    if (existing) bill = e.read(a, existing);
  } else {
    if ('method' in input.data) ensure(input.data.method === 'CARD' || input.data.method === 'UPI');
    bill = op === 'getFinanceOperation' ? paymentRecord(e, a, input.data.id) : e.read(a, input.data.id);
    source = e.source(bill.source);
  }
  const { visit, sourceType, sourceId } = source;
  ensure(payer(a, source) && visit && [visit.towerId, visit.memberId, visit.visitId, visit.entitlementId]
    .every(value => id.safeParse(value).success) && visit.towerId !== visit.memberId);
  if (bill) {
    const saved = bill.source;
    ensure(isDeepStrictEqual(saved.visit, visit) && saved.accountId === source.accountId &&
      saved.partnerId === source.partnerId && saved.grossPaise === source.grossPaise &&
      bill.intent.grossPaise === source.grossPaise && bill.intent.cashDuePaise === source.grossPaise);
  }
  const purpose = op === 'getFinanceOperation' || op === 'getPaymentIntent' ||
    (op === 'getPaymentMethods' && bill?.intent.status !== 'OPEN') ? 'STATUS' as const : 'PAYMENT' as const;
  const { tenant, campus, principal: guestId } = a;
  const { towerId: resource, visitId, memberId, entitlementId } = visit;
  const binding = { tenant, campus, resource, guestId, visitId, memberId, entitlementId, resourceId: sourceId, purpose };
  let request: VisitorPaymentRequest;
  if (sourceType === 'FOOD') {
    ensure(a.resource === memberId && !source.outstandingOnly && !source.requiresDelivery && source.partnerId);
    request = { ...binding, sourceType, obligationId: bill?.intent.obligationId };
  } else {
    ensure(sourceType === 'PARKING' && a.resource === sourceId && sourceId !== memberId && bill &&
      source.obligationId === bill.intent.obligationId && e.s.refs.get(ref(source)) === source.obligationId);
    request = { ...binding, sourceType, obligationId: bill.intent.obligationId };
  }
  return { a, request, source, openedAt: bill?.openedAt, releasedForPayment: !!bill?.released && bill.paymentRequested, op };
}

type Target = ReturnType<typeof visitorTarget>;
function check(target: Target, evidence: VisitorPaymentEvidence, now: number) {
  const { request: q, a, source, releasedForPayment } = target;
  const { grant: g, entitlement: v, owner: o } = evidence;
  ensure(g && v && o && isDeepStrictEqual(g.authority, a) && g.grantActive === true && g.sessionActive === true &&
    id.safeParse(g.invitationId).success && [g.grantStartsAtMs, g.grantEndsAtMs, g.sessionExpiresAtMs].every(Number.isSafeInteger) &&
    g.grantStartsAtMs <= now && g.grantEndsAtMs !== undefined && g.grantEndsAtMs > now && g.sessionExpiresAtMs > now &&
    sameMember(q, g) && g.towerId === q.resource && g.version === v.version &&
    sameMember(q, v) && sameSite(q, v) && v.resource === q.resource && validVersion(v.version) && time(v.expiresAt) > now &&
    sameMember(q, o) && sameSite(q, o) && o.guestId === q.guestId && validVersion(o.version));
  if (v.kind === 'VISITOR') {
    ensure(v.holder === q.guestId && time(v.startsAt) <= now &&
      validVersion(g.eligibilityVersion) && g.eligibilityExpiresAtMs !== undefined &&
      Number.isSafeInteger(g.eligibilityExpiresAtMs) && g.eligibilityExpiresAtMs > now && Array.isArray(g.services));
    if (q.sourceType === 'FOOD') {
      ensure(g.kind === 'VISIT' && !g.resourceId && g.services.includes('FOOD') && g.services.includes('FOOD_PAYMENT') &&
        'orderId' in o && o.orderId === q.resourceId && o.towerId === q.resource && o.outletId === source.partnerId &&
        Array.isArray(g.outletIds) && g.outletIds.includes(o.outletId) && o.grossPaise === source.grossPaise &&
        (o.obligationId === undefined || o.obligationId === q.obligationId));
      const expiry = time(o.expiresAt);
      ensure(q.purpose === 'STATUS' || (o.status === 'AWAITING_FUNDING' && !o.obligationId && now < expiry));
      return true;
    }
    ensure(g.kind === 'VISIT_PARKING_PAYMENT' && g.services.includes('PARKING_PAYMENT') &&
      id.safeParse(g.parentGrantId).success && g.parentGrantId !== a.grantId && g.resourceId === q.resourceId &&
      g.obligationId === q.obligationId && g.parkingVersion === o.version && a.grantVersion === o.version);
  } else {
    ensure(q.sourceType === 'PARKING' && v.kind === 'PARKING_PAYMENT' && g.kind === 'PARKING_PAYMENT' &&
      g.resourceId === q.resourceId && v.resourceId === q.resourceId && v.guestId === q.guestId &&
      'openedAt' in o && v.openedAt === o.openedAt && v.expiresAt === o.expiresAt && v.version === o.version &&
      time(v.openedAt) <= time(v.checkedOutAt) && time(v.checkedOutAt) <= now &&
      target.openedAt && time(target.openedAt) <= time(v.checkedOutAt));
  }
  ensure('payer' in o && o.payer === 'VISITOR' && o.resource === q.resource && o.resourceId === q.resourceId &&
    o.obligationId === q.obligationId && time(o.openedAt) <= now && now < time(o.expiresAt) &&
    o.feePaise === source.grossPaise && o.benefitPaise === 0 && o.cashPaise === source.grossPaise && o.cashPaise > 0 &&
    ['UNPAID', 'REQUESTED', 'PENDING', 'ESCALATED'].includes(o.state));
  return (o.state === 'UNPAID' || o.state === 'REQUESTED') && (v.kind === 'VISITOR' || releasedForPayment);
}

export async function verifyVisitor(target: Target, options: Options) {
  ensure(options.visitorPayment);
  let evidence: Evidence;
  try {
    evidence = await options.visitorPayment(structuredClone(target.a), structuredClone(target.request));
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw new ServiceError('UNAVAILABLE');
  }
  ensure(evidence);
  const payable = check(target, evidence, options.clock?.() ?? Date.now());
  ensure(payable || target.op !== 'startPaymentAttempt');
  return payable ? target.source : { ...target.source, methods: [] };
}
