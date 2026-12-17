import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Authority, Input } from '@rmz/contracts';
import { createPostgresService as createEvents, workerPermission, type FundingEvidence } from '../../../services/events/src/index.ts';
import { createPostgresService as createPayments } from '../../../services/payments-and-finance/src/index.ts';
import { call, day, inSite, iso, organiser, privateDb, site, worker,
  type Databases } from '../../../tools/headrun/options/commerce/common.ts';
import { funding, paymentOptions } from '../../../tools/headrun/options/commerce/funding.ts';
import { simulation } from '../../../tools/headrun/options/commerce/settlement.ts';

type Duty = Omit<Authority, 'permissions' | 'sessionId'>;
function assigned(current: Duty, expected: Authority) {
  return inSite(current) && current.principal === expected.principal && current.role === expected.role &&
    current.resource === expected.resource && current.shiftId === expected.shiftId &&
    current.grantId === expected.grantId && current.grantVersion === expected.grantVersion;
}

// Private, single-use fixture in the isolated campus. Only the two service
// writers persist data, including the S08 payment and S10 booking receipt.
export async function seedOrganiser(db: Pick<Databases, 'events' | 'payments-and-finance'>) {
  assert(process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1');
  const id = 'organiser-b';
  const publisher = { ...worker('organiser', id, [
    'events.createCampusEvent', 'events.listCampusEvents', 'events.getOrganiserEventSales',
    'payments-and-finance.getPartnerPayouts',
  ], 'garden-programmes'), shiftId: randomUUID() };
  const member = worker('employee', 'employment-garden', ['events.registerForEvent', 'events.listCampusEvents',
    'payments-and-finance.createPaymentIntent', 'payments-and-finance.startPaymentAttempt'], 'garden-attendee');
  const admin = worker('finance', site.campus, ['payments-and-finance.setPartnerTerms']);
  const receiver = worker('events-worker', id, [workerPermission]);
  const finance = db['payments-and-finance'];
  const approved: Input<'setPartnerTerms'> = { id, expectedVersion: 0, approvalId: randomUUID(),
    partnerKind: 'ORGANISER', partnerShareBps: 6500, dueBasis: 'POST_EVENT', delayDays: 7,
    effectiveAt: iso(Date.now() - day), rulesId: 'garden-weekly' };
  const accounts = createPayments({ ...paymentOptions(),
    approveTerms: (scope, input) => inSite(scope) && isDeepStrictEqual(input, approved),
  }, privateDb(finance, admin, publisher));
  const agreement = await call(accounts, admin, 'setPartnerTerms', approved, randomUUID());
  const now = Date.now();
  const proposal: Input<'createCampusEvent'> = {
    eventRef: randomUUID(), title: 'Garden printmaking workshop', venueId: 'courtyard',
    doorIds: ['door-b'], capacity: 18, pricePaise: 24_000, salesOpenAt: iso(now - day),
    salesCloseAt: iso(now + 2 * day), admissionOpensAt: iso(now + 2 * day),
    admissionClosesAt: iso(now + 3 * day), startsAt: iso(now + 2 * day), endsAt: iso(now + 3 * day),
  };
  let approvedEvent: string | undefined;
  let evidence: FundingEvidence | undefined;
  const events = createEvents({
    isCurrent: actor => assigned(actor, publisher) || assigned(actor, member),
    approveEvent: (scope, input) => inSite(scope) && scope.organiserId === id && isDeepStrictEqual(input, proposal),
    termsAt: (scope, at) => inSite(scope) && scope.organiserId === id && at >= Date.parse(agreement.effectiveAt)
      ? agreement : undefined,
    eligibility: (actor, eventId) => assigned(actor, member) && eventId === approvedEvent
      ? { employmentId: member.resource, holdMs: 300_000 } : undefined,
    funding: (scope, registrationId, obligationId) => inSite(scope) && scope.organiserId === id &&
      evidence?.intent.sourceId === registrationId && evidence.intent.obligationId === obligationId ? evidence : undefined,
  }, privateDb(db.events, publisher, member, receiver));
  const event = await call(events, publisher, 'createCampusEvent', proposal, randomUUID());
  approvedEvent = event.id;
  const registration = await call(events, member, 'registerForEvent',
    { eventId: event.id, expectedVersion: event.version }, randomUUID());
  assert.equal(registration.state, 'HELD');
  const payments = funding(finance);
  const checkout = createPayments({ ...paymentOptions(), employeeCheckout: {
    active: actor => isDeepStrictEqual(actor, member), paisePerPoint: 100,
    async resolve(actor, ref) {
      if (!isDeepStrictEqual(actor, member) || ref.sourceType !== 'EVENT' || ref.sourceId !== registration.id) return;
      const source = await events.run(receiver, workerPermission, s => s.paymentSource(site, registration.id));
      assert(source.partnerId === id && source.payerId === member.principal && source.resourceId === member.resource);
      return { ...source, accountId: simulation, methods: ['CARD'] };
    },
  } }, privateDb(finance, member));
  const bill = await call(checkout, member, 'createPaymentIntent',
    { sourceType: 'EVENT', sourceId: registration.id }, randomUUID());
  await call(checkout, member, 'startPaymentAttempt',
    { id: bill.obligationId, expectedVersion: bill.version, method: 'CARD' }, randomUUID());
  const owner = payments.sourceOwner('EVENT', registration.id);
  const confirmed = await payments.verify(await owner.lookup());
  assert.equal(confirmed.status, 'CONFIRMED');
  evidence = await owner.evidence();
  const notice = await payments.notice(confirmed, member.resource);
  await events.run(receiver, workerPermission, s => s.receive(notice));
  const decisions = await events.run(receiver, workerPermission, s => s.fundingDecisions(site, registration.id));
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].decision, 'COMMITTED');
  assert.equal((await owner.decide(decisions[0])).status, 'COMMITTED');
  evidence = await owner.evidence();
  const sales = await call(events, publisher, 'getOrganiserEventSales', { id: event.id });
  const payouts = await call(accounts, publisher, 'getPartnerPayouts', { id });
  assert.equal(sales.bookedCount, 1);
  assert.equal(sales.items[0].registrationId, registration.id);
  assert.deepEqual(sales.items[0].receipt, evidence.receipt);
  const payout = payouts.items[0];
  assert.equal(payouts.items.length, 1);
  assert.equal(payout.payoutId, evidence.receipt.payoutId);
  assert.equal(payout.termsId, agreement.termsId);
  assert.equal(payout.payablePaise, 15_600);
  assert.equal(payout.dueAt, iso(Date.parse(event.endsAt) + 7 * day));

  // The reverse check uses B's actual owner grant. Published events can be
  // discovered on the employee directory, but never in B's owner catalogue.
  const directory = await call(events, member, 'listCampusEvents', {});
  const other = directory.items.find(row => row.title === 'Courtyard maker class');
  assert(other && other.id !== event.id);
  assert.deepEqual((await call(events, publisher, 'listCampusEvents', {})).items.map(row => row.id), [event.id]);
  await assert.rejects(call(events, publisher, 'getOrganiserEventSales', { id: other.id }), { code: 'FORBIDDEN' });
  await assert.rejects(call(accounts, publisher, 'getPartnerPayouts', { id: organiser }), { code: 'FORBIDDEN' });
  return { id, event, registrationId: registration.id, payout, shareBps: agreement.partnerShareBps, otherEventId: other.id };
}
