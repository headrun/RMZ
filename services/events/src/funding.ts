import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { instant, type Input, type Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/events';
import { domain as finance } from '@rmz/contracts/payments-and-finance';
import type { DurableContext } from '@rmz/service-runtime';
import type { createProjection } from './projection.ts';
import {
  live, partner, requireThat, siteKey, type EventRecord, type Options, type Partner,
  type Registration, type Site, type Ticket,
} from './model.ts';

const receiptSchema = domain.operations.getOrganiserEventSales.output.shape.items.element.shape.receipt;
const paymentStates = new Set(['CONFIRMED', 'COMMITTED']);
type Decision = Input<'recordFundingDecision'>;

export function createFunding(deps: Options, now: () => number, state?: DurableContext,
  project?: ReturnType<typeof createProjection>) {
  const obligations = state?.map<string, string>('obligations') ?? new Map<string, string>();
  const instructions = state?.map<string, Decision>('fundingDecisions') ?? new Map<string, Decision>();

  function terms(scope: Partner, at: number, retain = false): Output<'getOrganiserTerms'> {
    const parsed = finance.operations.getPartnerTerms.output.safeParse(deps.termsAt?.(scope, at));
    requireThat(parsed.success, 'UNAVAILABLE');
    const { partnerId, partnerKind, rulesId: _rulesId, ...agreement } = parsed.data;
    requireThat(partnerKind === 'ORGANISER' && partnerId === scope.organiserId &&
      Date.parse(agreement.effectiveAt) <= at, 'FORBIDDEN');
    if (retain) project?.terms(scope, parsed.data);
    return agreement;
  }

  function decide(t: Ticket, decision: Decision['decision']) {
    if (!t.obligationId || t.paymentVersion === undefined) return;
    const key = siteKey(t.owner, t.view.id, decision);
    if (!instructions.has(key)) {
      instructions.set(key, {
        id: t.obligationId, expectedVersion: t.paymentVersion, decisionId: randomUUID(), decision,
      });
    }
  }

  function close(t: Ticket, state: 'EXPIRED' | 'CANCELLED') {
    if (!live(t) || t.view.state === 'ADMITTED') return;
    t.view = { ...t.view, state, version: t.view.version + 1,
      funding: t.obligationId ? 'REVERSAL_PENDING' : 'RELEASED' };
    project?.ticket(t);
    decide(t, state);
  }

  function expire(t: Ticket) {
    if (t.view.state === 'HELD' && now() >= Date.parse(t.view.holdUntil)) close(t, 'EXPIRED');
  }

  // Verify the current Finance snapshot even if messages arrive out of order.
  function sync(e: EventRecord, t: Ticket, obligationId: string, minVersion = 0, expectReversal = false) {
    const key = siteKey(e, obligationId);
    requireThat((t.obligationId ?? obligationId) === obligationId &&
      (obligations.get(key) ?? t.view.id) === t.view.id, 'CONFLICT');
    const evidence = deps.funding?.(partner(e, e.organiserId), t.view.id, obligationId);
    const payment = finance.operations.getPaymentIntent.output.safeParse(evidence?.intent);
    const statement = receiptSchema.safeParse(evidence?.receipt);
    requireThat(evidence && payment.success && statement.success && statement.data &&
      instant.safeParse(evidence.saleAt).success, 'UNAVAILABLE');
    const p = payment.data;
    const receipt = statement.data;
    const saleTime = Date.parse(evidence.saleAt);
    requireThat(p.sourceType === 'EVENT' && p.sourceId === t.view.id &&
      p.obligationId === obligationId && receipt.obligationId === obligationId &&
      p.grossPaise === t.view.pricePaise && p.cashDuePaise === receipt.cashPaise &&
      p.benefitPaise === receipt.benefitPaise && p.discountPaise === receipt.discountPaise &&
      p.cashDuePaise + p.benefitPaise + p.discountPaise === p.grossPaise &&
      receipt.refundedCashPaise <= receipt.cashPaise && (!receipt.settledAt || receipt.payoutId) &&
      saleTime >= Date.parse(t.bookedAt) && saleTime <= now(), 'CONFLICT');
    requireThat(p.version >= Math.max(minVersion, t.paymentVersion ?? 0), 'UNAVAILABLE');

    const reversed = p.status === 'REVERSED' || p.status === 'PARTIALLY_REVERSED' || p.status === 'REVERSING';
    requireThat(reversed || (!expectReversal && paymentStates.has(p.status) && p.receiptId &&
      receipt.refundedCashPaise === 0 && (!p.latestAttempt || (p.cashDuePaise > 0 &&
        p.latestAttempt.amountPaise === p.cashDuePaise && ['CAPTURED', 'BILLED'].includes(p.latestAttempt.status)))),
      'UNAVAILABLE');
    const prior = t.receipt;
    const snapshot = prior?.terms ?? terms(partner(e, e.organiserId), saleTime, true);
    requireThat(isDeepStrictEqual(snapshot, receipt.terms), 'CONFLICT');
    requireThat(!prior || (prior.cashPaise === receipt.cashPaise && prior.benefitPaise === receipt.benefitPaise &&
      prior.discountPaise === receipt.discountPaise && prior.refundedCashPaise <= receipt.refundedCashPaise &&
      (!prior.payoutId || prior.payoutId === receipt.payoutId) &&
      (!prior.settledAt || prior.settledAt === receipt.settledAt)), 'CONFLICT');

    let funding: Registration['funding'] = 'CONFIRMED';
    if (reversed) {
      funding = p.status === 'REVERSED' ? 'REVERSED' :
        p.status === 'PARTIALLY_REVERSED' ? 'PARTIAL' : 'REVERSAL_PENDING';
    }
    requireThat(t.view.funding !== 'REVERSED' || funding === 'REVERSED', 'CONFLICT');
    requireThat(t.view.funding !== 'PARTIAL' || funding === 'PARTIAL' || funding === 'REVERSED', 'CONFLICT');

    expire(t);
    const before = t.view;
    let state = before.state;
    if (reversed) {
      if (state !== 'ADMITTED' && state !== 'EXPIRED') state = 'CANCELLED';
    } else if (state === 'HELD') {
      const eligible = deps.isCurrent?.(t.owner) === true && deps.eligibility?.(t.owner, e.listing.id);
      state = eligible && eligible.employmentId === t.employmentId &&
        e.listing.state === 'PUBLISHED' ? 'CONFIRMED' : 'CANCELLED';
      if (now() >= Date.parse(t.view.holdUntil)) state = 'EXPIRED';
    }
    if (!reversed && (state === 'EXPIRED' || state === 'CANCELLED')) funding = 'REVERSAL_PENDING';

    obligations.set(key, t.view.id);
    t.obligationId = obligationId;
    t.paymentVersion = p.version;
    if (prior || state === 'CONFIRMED') t.receipt = receipt;
    if (state !== before.state || funding !== before.funding) {
      t.view = { ...before, state, funding, version: before.version + 1 };
      project?.ticket(t);
    }
    if (reversed) return;
    if (state === 'CANCELLED' || state === 'EXPIRED') decide(t, state);
    else if (before.state === 'HELD') decide(t, 'COMMITTED');
  }

  function decisions(s: Site, registrationId: string) {
    return structuredClone(['COMMITTED', 'EXPIRED', 'CANCELLED'].flatMap(kind => {
      const item = instructions.get(siteKey(s, registrationId, kind));
      return item ? [item] : [];
    }));
  }
  return { terms, expire, close, sync, decisions };
}
