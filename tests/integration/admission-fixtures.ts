import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createPaymentSimulator } from '../../packages/connectors/commerce/src/index.ts';
import { envelope, type Authority, type Output } from '../../packages/contracts/index.ts';
import { withScope } from '../../packages/db-core/src/index.ts';
import {
  createPostgresService as createEvents, workerPermission, type FundingEvidence, type Options as EventOptions,
} from '../../services/events/src/index.ts';
import {
  createPostgresService as createPayments, type Scope, type Source,
} from '../../services/payments-and-finance/src/index.ts';
import type { withDatabases } from '../postgres/harness.ts';
import { call, valueOf } from './commerce-fixtures.ts';

type Databases = Parameters<Parameters<typeof withDatabases>[1]>[0];
type Topic = 'payment.captured' | 'funding.confirmed' | 'funding.reversed' | 'ticket.admitted';
export const site = { tenant: 'admission-test', campus: 'north' };
export const organiser = 'concerts';
const route = {
  tenantId: site.tenant, campusId: site.campus, environment: 'SIMULATION', vendor: 'razorpay',
  interfaceVersion: 'v1', accountId: 'synthetic-event-account',
} as const;
const keys = ['events', 'payments-and-finance'] as const;
const inSite = (s: Scope) => s.tenant === site.tenant && s.campus === site.campus;

export function admissionFixture(db: Databases) {
  // Only the synthetic identity registry, test keys and independent simulator
  // survive restarts. Each service invocation gets a new instance and fresh reads.
  const secrets = { events: randomBytes(32), 'payments-and-finance': randomBytes(32) };
  const grants = new Map<string, Authority>();
  const presentations = new Map<string, { eventId: string; personId: string; doorId: string }>();
  function issue(role: string, resource: string, permissions: string[], principal = role, area = site): Authority {
    const grant: Authority = {
      ...area, role, resource, principal, permissions, grantId: randomUUID(), grantVersion: 1,
      sessionId: randomUUID(), ...(role === 'organiser' && { shiftId: randomUUID() }),
    };
    grants.set(grant.grantId, structuredClone(grant));
    return grant;
  }
  const verify = (a: Authority, permission: string) => isDeepStrictEqual(a, grants.get(a.grantId)) &&
    a.permissions.includes(permission);
  const isCurrent: NonNullable<EventOptions['isCurrent']> = duty => {
    const granted = grants.get(duty.grantId);
    return !!granted && granted.role === duty.role && granted.principal === duty.principal &&
      granted.tenant === duty.tenant && granted.campus === duty.campus && granted.resource === duty.resource &&
      granted.shiftId === duty.shiftId && granted.grantVersion === duty.grantVersion;
  };
  const persistence = (name: typeof keys[number]) => ({ pool: db[name].pool, key: secrets[name], verify });
  async function restart() {
    presentations.clear();
    for (const name of keys) {
      const old = db[name].pool;
      assert.notEqual(await db[name].restart(), old);
      assert(old.ended);
    }
  }

  const employeeRights = ['events.registerForEvent', 'events.getEventRegistration',
    'payments-and-finance.createPaymentIntent', 'payments-and-finance.startPaymentAttempt',
    'payments-and-finance.getPaymentIntent', 'payments-and-finance.getRefund'];
  const buyer = issue('employee', 'job-a', employeeRights, 'employee-a');
  const guest = issue('employee', 'job-b', employeeRights, 'employee-b');
  const organiserRights = ['events.createCampusEvent', 'events.validateEventTicket', 'events.getEventOperation',
    'events.getOrganiserEventSales', 'payments-and-finance.getPartnerPayouts'];
  const owner = issue('organiser', organiser, organiserRights, 'operator-a');
  const colleague = issue('organiser', organiser, organiserRights, 'operator-b');
  const worker = issue('events-worker', organiser, [workerPermission]);
  const finance = issue('finance', site.campus, [
    'payments-and-finance.setPartnerTerms', 'payments-and-finance.getFinanceTrace',
  ]);
  const termsReader = issue('events', organiser, ['payments-and-finance.getPartnerTerms']);
  const processor = issue('payments-worker', site.campus, [
    'payments-and-finance.verifyAttempt', 'payments-and-finance.confirmRefund', 'payments-and-finance.pending',
  ]);
  const connector = issue('payments-and-finance', route.accountId, [
    'payments-and-finance.startCheckout', 'payments-and-finance.verifyReturn', 'payments-and-finance.lookupPayment',
    'payments-and-finance.submitInstruction', 'payments-and-finance.lookupInstruction',
  ]);
  const publishers = {
    events: issue('outbox-publisher', organiser, ['events.publishAdmission']),
    'payments-and-finance': issue('outbox-publisher', site.campus, ['payments-and-finance.publishFunding']),
  };

  function payments(source?: Source) {
    return createPayments({
      source: (scope, ref) => inSite(scope) && ref.sourceType === 'EVENT' && source?.sourceId === ref.sourceId ?
        source : undefined,
      approveTerms: (scope, input) => inSite(scope) && input.id === organiser &&
        (input.approvalId === 'approved' && input.partnerShareBps === 8000 ||
          input.approvalId === 'renewal' && input.partnerShareBps === 7500),
      checkoutHandle: (_scope, _id, attempt) => 'demo-' + attempt.attemptId,
    }, persistence('payments-and-finance'));
  }
  const pending = () => payments().run(processor, 'payments-and-finance.pending', s => s.pending(site));
  const terms = (termsId?: string) => call(payments(), termsReader, 'getPartnerTerms', { id: organiser, termsId });

  function present(eventId: string, doorId: string, personId: string) {
    const presentationRef = randomUUID();
    presentations.set(presentationRef, { eventId, doorId, personId });
    return { eventId, doorId, presentationRef, expectedVersion: 1 };
  }
  function events(holdMs = 120000, approved?: Output<'getPartnerTerms'>, evidence?: FundingEvidence) {
    return createEvents({
      isCurrent, approveEvent: (scope, input) =>
        inSite(scope) && scope.organiserId === organiser && input.venueId === 'hall',
      eligibility: a => inSite(a) && isCurrent(a) ? { employmentId: a.resource, holdMs } : undefined,
      termsAt: (scope, at) => approved && inSite(scope) && scope.organiserId === approved.partnerId &&
        at >= Date.parse(approved.effectiveAt) ? approved : undefined,
      funding: (scope, registration, obligation) => inSite(scope) && scope.organiserId === organiser &&
        evidence?.intent.sourceId === registration && evidence.intent.obligationId === obligation ? evidence : undefined,
      verifyPass: async (a, scan, scanId) => {
        const pass = presentations.get(scan.presentationRef);
        if (!pass || !inSite(a) || pass.eventId !== scan.eventId || pass.doorId !== scan.doorId) return;
        presentations.delete(scan.presentationRef);
        return { ...site, ...pass, validation: { validationId: scanId, purpose: 'EVENT', kind: 'EMPLOYEE',
          expiresAt: new Date(Date.now() + 30000).toISOString(), version: 1 } };
      },
    }, persistence('events'));
  }
  async function sourceFor(id: string) {
    const source = await events().run(worker, workerPermission, s => s.paymentSource(site, id));
    return payments({ ...source, accountId: route.accountId, methods: ['UPI'] });
  }
  async function outbox(topic: Topic, subject?: string) {
    const name = topic === 'ticket.admitted' ? 'events' : 'payments-and-finance';
    const actor = publishers[name];
    assert(verify(actor, actor.permissions[0]));
    return withScope(db[name].pool, actor, async client => {
      const result = await client.query<{ envelope: unknown }>(
        'SELECT envelope FROM outbox_events WHERE event_type=$1 AND ($2::text IS NULL OR envelope->>\'subject\'=$2)',
        [topic, subject],
      );
      return result.rows.map(row => {
        const message = envelope.parse(row.envelope);
        assert.equal(message.tenantid, site.tenant);
        assert.equal(message.campusid, site.campus);
        assert.equal(message.source, '/services/' + name);
        assert.equal(message.type, topic);
        return message;
      });
    });
  }

  async function checkout(listing: Output<'createCampusEvent'>, actor: Authority, holdMs?: number) {
    const ticket = await call(events(holdMs), actor, 'registerForEvent', {
      eventId: listing.id, expectedVersion: listing.version,
    });
    const agent = issue('events', ticket.id, [
      'payments-and-finance.eventEvidence', 'payments-and-finance.recordFundingDecision',
    ]);
    const ref = { sourceType: 'EVENT' as const, sourceId: ticket.id };
    const intent = await call(await sourceFor(ticket.id), actor, 'createPaymentIntent', ref);
    assert.equal(intent.cashDuePaise, ticket.pricePaise);
    const { obligationId } = intent;
    const started = await call(await sourceFor(ticket.id), actor, 'startPaymentAttempt', {
      id: obligationId, expectedVersion: intent.version, method: 'UPI',
    });
    const attempt = { route, obligationId, attemptId: started.attempt.attemptId };
    const gateway = createPaymentSimulator({
      route, seed: 'test-admission', now: Date.now,
      policy: { methods: [{ method: 'UPI', flow: 'REDIRECT', minimumPaise: 100 }],
        partialRefund: false, refundAfterPayout: false, transferReversal: false, disputes: 'SEPARATE_INSTRUCTIONS' },
      authorize: async ({ authority }, request) => {
        if (!verify(authority, 'payments-and-finance.' + request.operation) ||
          !('attemptId' in request.input) || request.input.attemptId !== attempt.attemptId ||
          request.input.obligationId !== obligationId) return false;
        if (request.operation === 'startCheckout') {
          const { source, amountPaise, method } = request.input;
          return source.sourceType === 'EVENT' && source.sourceId === ticket.id && source.organiserId === organiser &&
            amountPaise === intent.cashDuePaise && method === started.attempt.method;
        }
        if (request.operation === 'lookupPayment') return true;
        const { refunds } = await pending();
        const input = request.input;
        return refunds.some(r => r.obligationId === obligationId && r.refundId === input.instructionId &&
          (!('kind' in input) || (input.kind === 'REFUND' && input.approvalId === r.adjustmentId &&
            input.reversalId === r.refundId && input.amountPaise === r.cashPaise)));
      },
    });
    const context = () => ({ authority: connector, operationId: randomUUID(), correlationId: randomUUID() });
    const launch = valueOf(await gateway.startCheckout(context(), {
      ...attempt, source: { ...ref, organiserId: organiser }, method: 'UPI',
      channel: 'EMPLOYEE', currency: 'INR', amountPaise: started.attempt.amountPaise,
    }));
    assert('flow' in launch && launch.flow === 'REDIRECT');
    async function capture() {
      gateway.admin.observe(attempt.attemptId, 'CAPTURED');
      const proof = valueOf(await gateway.verifyReturn(context(), attempt, gateway.admin.checkoutReturn(attempt.attemptId)));
      assert(proof.status === 'CAPTURED');
      const verifyAttempt = () => payments().run(processor, 'payments-and-finance.verifyAttempt', s =>
        s.verifyAttempt(site, { obligationId, attemptId: proof.attemptId, accountId: proof.route.accountId,
          providerRef: proof.providerPaymentId, amountPaise: proof.amountPaise, currency: proof.currency, status: proof.status }));
      const payment = await verifyAttempt();
      assert.deepEqual(await verifyAttempt(), payment);
      return { captureId: proof.providerPaymentId, payment };
    }
    const currentTicket = () => call(events(), actor, 'getEventRegistration', { id: ticket.id });
    const evidence = (reader = agent) => payments().run(reader, 'payments-and-finance.eventEvidence',
      s => s.eventEvidence(site, ticket.id));
    const hydrated = async () => {
      const sale = await evidence();
      return events(undefined, await terms(sale.receipt.terms.termsId), sale);
    };
    const decisions = () => events().run(worker, workerPermission, s => s.fundingDecisions(site, ticket.id));
    async function deliver(topic: 'funding.confirmed' | 'funding.reversed') {
      const messages = await outbox(topic, obligationId);
      assert.equal(messages.length, 1);
      const [event] = messages;
      await (await hydrated()).run(worker, workerPermission, s => s.receive(event));
      return event;
    }
    return {
      ticket, actor, obligationId, agent, attempt, gateway, context, capture, currentTicket,
      decisions, hydrated, evidence, deliver,
    };
  }

  return {
    issue, buyer, guest, owner, colleague, finance, processor, worker, events, payments, pending,
    restart, checkout, sourceFor, present, terms, outbox,
  };
}
