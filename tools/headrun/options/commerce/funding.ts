import { isDeepStrictEqual } from 'node:util';
import { envelope, operations, type Input, type Output } from '@rmz/contracts';
import { withScope } from '../../../../packages/db-core/src/index.ts';
import { ServiceError } from '../../../../packages/service-runtime/src/index.ts';
import {
  createPostgresService as createPayments, type Source,
} from '../../../../services/payments-and-finance/src/index.ts';
import type { FixtureContext } from '../../runtime/types.ts';
import { call, employeeGrant, inSite, key, organiser, outlet, privateDb, requireThat, site, worker,
  type Databases, type Options } from './common.ts';
import { terms } from './catalogue.ts';
import { pilotOffers, tenantOffers, welcomeOffers } from './benefits.ts';
import { settlement, simulation } from './settlement.ts';

type Owner = Source['sourceType'];
const owners = { FOOD: 'food-ordering', BOOKING: 'bookings', EVENT: 'events', PARKING: 'mobility', EV: 'mobility' };
const accountId = 'synthetic-benefits-only';
const administrator = worker('tenant-admin', site.campus, ['payments-and-finance.issueVoucher']);
const finance = worker('finance', site.campus, ['payments-and-finance.setPartnerTerms']);
const campaigns = [...welcomeOffers, ...pilotOffers];

// The isolated browser stack can install matching bank and Finance evidence.
// No HTTP operation can write these approvals and no hosted campus has them.
type Evidence = { subjects: Map<string, string>; days: Map<string, Output<'getDailyReconciliation'>> };
const approvals = new WeakMap<object, Evidence>();
export function testEvidence(db: Databases['payments-and-finance']) {
  const evidence = approvals.get(db.pool);
  requireThat(process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1' && evidence, 'FORBIDDEN');
  return evidence;
}

// Owner adapters are installed per host. None of the callback results or
// approvals can be provided in a customer request.
export function paymentOptions(context?: FixtureContext): Options['payments-and-finance'] {
  return { source: () => undefined, visitorPayment: () => undefined,
    approveVoucher(scope, request) {
      const { beneficiaryId, resourceId } = request;
      if (!context || !inSite(scope) || !employeeGrant(context, beneficiaryId) ||
          !employeeGrant(context, beneficiaryId, resourceId, operations.getPaymentBenefits.permission) ||
          !tenantOffers(beneficiaryId).some(v => isDeepStrictEqual(v, request))) return;
      return request.benefit.kind === 'FREE_USE' ? 'REIMBURSED' : 'DISCOUNT';
    },
    onSchedule: (scope, id) => inSite(scope) && campaigns.some(v => v.scheduleId === id),
    approveTerms: () => false, refundDue: () => undefined,
    verifySuccessor: () => false,
    verifyDay: (scope, report) => inSite(scope) && !!context &&
      isDeepStrictEqual(approvals.get(context)?.days.get(report.businessDay), report),
    verifyEvidence: (scope, evidenceId, subject) => inSite(scope) && !!context &&
      approvals.get(context)?.subjects.get(subject) === evidenceId,
    checkoutHandle: (scope, id, attempt) => inSite(scope) ? key('test-only', id, attempt.attemptId) : undefined };
}

export function funding(db: Databases['payments-and-finance'], context?: FixtureContext) {
  if (context?.testScenarios && process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1') {
    const evidence: Evidence = { subjects: new Map(), days: new Map() };
    approvals.set(context, evidence);
    approvals.set(db.pool, evidence);
  }
  const payments = settlement(db, paymentOptions(), context);

  async function welcome() {
    const service = createPayments({ ...paymentOptions(), approveVoucher: (scope, request) =>
      inSite(scope) && welcomeOffers.some(v => isDeepStrictEqual(v, request))
        ? request.benefit.kind === 'FREE_USE' ? 'REIMBURSED' : 'DISCOUNT' : undefined,
    }, privateDb(db, administrator));
    for (const offer of welcomeOffers) await call(service, administrator, 'issueVoucher', offer, key('welcome', offer.issuanceId));
  }

  async function approve(id: typeof outlet | typeof organiser) {
    const approved = terms(id);
    const service = createPayments({ ...paymentOptions(), approveTerms: (scope, input) =>
      inSite(scope) && isDeepStrictEqual(input, approved) }, privateDb(db, finance));
    return call(service, finance, 'setPartnerTerms', approved, key('terms', id));
  }

  function sourceOwner(type: Owner, id: string) {
    const owner = worker(owners[type], id, ['payments-and-finance.lookup', 'payments-and-finance.recordFundingDecision',
      ...(type === 'EVENT' ? ['payments-and-finance.eventEvidence'] : [])]);
    const service = createPayments(paymentOptions(), privateDb(db, owner));
    return {
      lookup: () => service.run(owner, 'payments-and-finance.lookup', s => s.lookup(site, type, id)),
      evidence: () => service.run(owner, 'payments-and-finance.eventEvidence', s => s.eventEvidence(site, id)),
      decide: async (decision: Input<'recordFundingDecision'>) =>
        payments.refund(await call(service, owner, 'recordFundingDecision', decision,
          key('decision', type, id, decision.decisionId))),
    };
  }

  // The caller has re-read the committed resource under its verified customer.
  // A single, non-transferable pilot benefit covers the full server price.
  async function cover(input: Omit<Source, 'methods' | 'accountId' | 'sourceType'> & { sourceType: 'FOOD' | 'BOOKING' | 'EVENT' },
    stillEligible: () => boolean) {
    const { sourceType, sourceId, payerId, resourceId, grossPaise } = input;
    requireThat(inSite(input) && stillEligible() && input.payerRole === 'employee' &&
      (sourceType !== 'EVENT' || grossPaise === 0), 'FORBIDDEN');
    // A submitted interactive payment always wins. Never replace a pending
    // obligation, or issue a second benefit alongside a paid receipt.
    let prior: Output<'getPaymentIntent'> | undefined;
    try { prior = await sourceOwner(sourceType, sourceId).lookup(); }
    catch (error) { if (!(error instanceof ServiceError) || error.code !== 'NOT_FOUND') throw error; }
    if (prior) {
      const { source, intent } = await payments.inspect(prior.obligationId);
      requireThat(stillEligible() && source.payerId === payerId && source.resourceId === resourceId &&
        source.payerRole === input.payerRole && source.employmentId === input.employmentId && source.grossPaise === grossPaise &&
        source.sourceType === sourceType && source.sourceId === sourceId && intent.receiptId &&
        (source.accountId === accountId || source.accountId === simulation) &&
        (intent.status === 'CONFIRMED' || intent.status === 'COMMITTED'));
      return intent;
    }
    const source: Source = { ...input, accountId, methods: [], ...(sourceType === 'FOOD' && { awardPoints: 5 }) };
    const scheduleId = key('benefit', sourceType, sourceId);
    const grant: Input<'issueVoucher'> | undefined = grossPaise > 0 && sourceType !== 'EVENT' ? {
      useFor: sourceType, beneficiaryId: payerId, resourceId, issuanceId: scheduleId, scheduleId,
      validFrom: '2025-01-01T00:00:00.000Z', expiresAt: '2030-01-01T00:00:00.000Z', maxUses: 1,
      benefit: { kind: 'FREE_USE' },
    } : undefined;
    const payer = worker('employee', resourceId, ['payments-and-finance.createPaymentIntent'], payerId);
    const permissions = privateDb(db, administrator, payer);
    const service = createPayments({
      ...paymentOptions(),
      source: (scope, ref) => inSite(scope) && ref.sourceId === sourceId && ref.sourceType === sourceType &&
        stillEligible() ? source : undefined,
      approveVoucher: (scope, request) => inSite(scope) && isDeepStrictEqual(grant, request) &&
        stillEligible() ? 'REIMBURSED' : undefined,
      onSchedule: (scope, id) => inSite(scope) && id === scheduleId && stillEligible(),
    }, { ...permissions, verify: (actor, permission) => stillEligible() && permissions.verify(actor, permission) });
    const voucher = grant && await call(service, administrator, 'issueVoucher', grant, scheduleId);
    await call(service, payer, 'createPaymentIntent', { sourceType, sourceId,
      ...(voucher && { voucherId: voucher.voucherId }) }, key('obligation', sourceType, sourceId));
    const intent = await sourceOwner(sourceType, sourceId).lookup();
    requireThat(intent.cashDuePaise === 0 && !intent.latestAttempt && intent.receiptId &&
      intent.grossPaise === grossPaise && intent.benefitPaise === grossPaise);
    return intent;
  }

  // Relay a real, committed event under the private publisher grant. A browser
  // cannot submit an event, amount, provider response or proof of payment.
  async function notice(intent: Output<'getPaymentIntent'>, payerResource: string) {
    const type = intent.status === 'REVERSED' ? 'funding.reversed' : 'funding.confirmed';
    // Cash movements are confirmed by the scoped verifier. Zero-cash receipts
    // are emitted by the payer and their reversals by the source owner.
    const resource = intent.cashDuePaise ? site.campus :
      type === 'funding.reversed' ? intent.sourceId : payerResource;
    const publisher = worker('outbox-publisher', resource, ['payments-and-finance.publishFunding']);
    const { rows } = await withScope(db.pool, publisher, client => client.query<{ envelope: unknown }>(
      "SELECT envelope FROM outbox_events WHERE source='/services/payments-and-finance' AND event_type=$1 AND envelope->>'subject'=$2",
      [type, intent.obligationId]));
    requireThat(rows.length === 1);
    const event = envelope.parse(rows[0].envelope);
    requireThat(event.tenantid === site.tenant && event.campusid === site.campus &&
      event.subject === intent.obligationId && event.type === type && event.source === '/services/payments-and-finance');
    return event;
  }

  return { approve, cover, sourceOwner, notice, welcome, ...payments };
}

export type Funding = ReturnType<typeof funding>;
