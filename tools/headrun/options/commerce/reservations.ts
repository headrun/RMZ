import type { Authority, Output } from '@rmz/contracts';
import { ServiceError } from '../../../../packages/service-runtime/src/index.ts';
import { createPostgresService as createBookings } from '../../../../services/bookings/src/index.ts';
import { createPostgresService as createEvents, workerPermission, type FundingEvidence } from '../../../../services/events/src/index.ts';
import type { FixtureContext } from '../../runtime/types.ts';
import { approvedPrice, eventAt, inventory, openStudioAt, paidEventAt, previousBooking, twoEntrances } from './catalogue.ts';
import { call, employmentFor, inSite, key, organiser, privateDb, requireThat, site, tower,
  worker, type Databases, type Options } from './common.ts';
import type { Funding } from './funding.ts';

const stock = worker('booking-inventory', tower.resource, ['bookings.inventory']);
const importer = worker('booking-legacy', tower.resource, ['bookings.legacy']);
const recovery = worker('booking-recovery', tower.resource, ['bookings.recovery']);
const eventWorker = worker('events-worker', organiser, [workerPermission]);
const publisher = worker('organiser', organiser, ['events.createCampusEvent']);
type Intent = Output<'getPaymentIntent'>;

export function reservationOptions(ctx: FixtureContext, getTerms: () => Output<'getPartnerTerms'> | undefined,
  receipts: ReadonlyMap<string, FundingEvidence>) {
  const bookings: Options['bookings'] = {
    // Only the isolated expiry exercise shortens the server's real hold.
    ...(ctx.testScenarios && process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1' &&
      process.env.RMZ_E2E_SHORT_HOLDS === '1' && { holdMs: 20_000 }),
    checkGrant: grant => {
      if (!inSite(grant) || grant.resource !== tower.resource) return { active: false };
      if (grant.role !== 'employee') return { active: ctx.assigned(grant) };
      const employmentId = employmentFor(ctx, grant);
      return { active: !!employmentId, employmentId };
    },
    lookupFunding: () => undefined,
  };
  const events: Options['events'] = {
    isCurrent: a => inSite(a) && ctx.assigned(a),
    approveEvent: (s, input) => inSite(s) && s.organiserId === organiser && input.venueId === 'courtyard' &&
      input.doorIds.length > 0 && input.doorIds.every(door => door === 'door-a' || twoEntrances && door === 'door-b') &&
      approvedPrice(input.pricePaise) && input.capacity <= 500,
    termsAt: (s, at) => {
      const t = getTerms();
      return inSite(s) && s.organiserId === organiser && t && t.partnerId === organiser &&
        Date.parse(t.effectiveAt) <= at ? t : undefined;
    },
    eligibility: a => employmentFor(ctx, a, 'events.registerForEvent') === a.resource
      ? { employmentId: a.resource, holdMs: 300_000 } : undefined,
    funding: (scope, id, obligation) => {
      const proof = receipts.get(id);
      return inSite(scope) && scope.organiserId === organiser && proof?.intent.obligationId === obligation
        ? structuredClone(proof) : undefined;
    },
    verifyPass: async (...args) => ctx.verifyEventPass?.(...args), canReconcile: () => false,
  };
  return { bookings, events };
}

export function reservations(db: Databases, config: Options, payments: Funding, ctx: FixtureContext,
  receipts: Map<string, FundingEvidence>) {
  const bookingDb = privateDb(db.bookings, recovery, stock);
  const eventDb = privateDb(db.events, eventWorker);
  const events = createEvents(config.events, eventDb);

  async function seed() {
    const at = Date.now();
    const previous = previousBooking(at);
    await createBookings(config.bookings, bookingDb)
      .run(stock, 'bookings.inventory', s => s.installInventory([...inventory(at), previous]));
    await createBookings(config.bookings, privateDb(db.bookings, importer))
      .run(importer, 'bookings.legacy', s => s.installInventory([previous]));
    const catalogue = createEvents({ ...config.events, isCurrent: actor => inSite(actor) && actor.role === publisher.role &&
      actor.principal === publisher.principal && actor.resource === organiser && actor.grantId === publisher.grantId &&
      actor.grantVersion === publisher.grantVersion }, privateDb(db.events, publisher));
    const publish = async (listing: ReturnType<typeof eventAt>) =>
      (await call(catalogue, publisher, 'createCampusEvent', listing, key('event', listing.eventRef))).id;
    return { eventId: await publish(eventAt(at)), paidEventId: await publish(paidEventAt(at)),
      activeEventId: await publish(openStudioAt(at)) };
  }

  function authorised(actor: Authority, type: 'BOOKING' | 'EVENT') {
    if (!ctx.current(actor)) return;
    const booking = type === 'BOOKING';
    const employmentId = employmentFor(ctx, actor, booking ? 'bookings.createBookingHold' : 'events.registerForEvent');
    if (actor.resource === (booking ? tower.resource : employmentId)) return employmentId;
  }

  async function source(actor: Authority, type: 'BOOKING' | 'EVENT', id: string) {
    const employmentId = authorised(actor, type);
    requireThat(employmentId, 'FORBIDDEN');
    if (type === 'EVENT') {
      const origin = await events.run(eventWorker, workerPermission, s => s.paymentSource(site, id));
      requireThat(authorised(actor, type) === employmentId && origin.payerId === actor.principal &&
        origin.employmentId === employmentId && origin.partnerId === organiser && approvedPrice(origin.grossPaise), 'FORBIDDEN');
      return origin;
    }
    const client = createBookings(config.bookings, privateDb(db.bookings, actor));
    const { booking } = await call(client, actor, 'getBooking', { id });
    requireThat(authorised(actor, type) === employmentId && booking.owner === 'PLATFORM', 'FORBIDDEN');
    return { ...site, sourceType: type, sourceId: booking.bookingId, payerId: actor.principal, payerRole: 'employee' as const,
      resourceId: actor.resource, employmentId, grossPaise: booking.pricePaise,
      expiresAt: booking.state === 'HELD' ? booking.expiresAt : undefined, outstandingOnly: booking.state !== 'HELD' };
  }

  async function lookup(type: 'BOOKING' | 'EVENT', id: string) {
    try { return await payments.sourceOwner(type, id).lookup(); }
    catch (error) {
      if (error instanceof ServiceError && error.code === 'NOT_FOUND') return;
      throw error;
    }
  }

  async function booking(actor: Authority, id: string) {
    const employmentId = authorised(actor, 'BOOKING');
    requireThat(employmentId, 'FORBIDDEN');
    const active = () => authorised(actor, 'BOOKING') === employmentId;
    const client = createBookings(config.bookings, privateDb(db.bookings, actor));
    const read = async () => (await call(client, actor, 'getBooking', { id })).booking;
    const record = await read();
    requireThat(record.owner === 'PLATFORM', 'FORBIDDEN');
    const owner = payments.sourceOwner('BOOKING', id);
    const held = record.state === 'HELD';
    if (!held && record.state !== 'CONFIRMED' && !('recovery' in record && record.recovery === 'PENDING')) return;
    let intent = held ? await payments.cover({ ...site, sourceId: id, sourceType: 'BOOKING',
      payerId: actor.principal, payerRole: 'employee', resourceId: actor.resource,
      grossPaise: record.pricePaise, employmentId, expiresAt: record.expiresAt }, active)
      : await lookup('BOOKING', id);
    if (!intent) {
      // An unpriced cancellation can precede checkout. There is no receipt to
      // reverse. Keep recovery pending if a delayed intent might still arrive.
      requireThat('recovery' in record && record.recovery === 'PENDING');
      return;
    }

    function scoped(proof: Intent) {
      return createBookings({ ...config.bookings, lookupFunding: ref => inSite(ref) &&
        ref.resource === tower.resource && ref.principal === actor.principal && ref.sourceId === id ? proof : undefined,
      }, bookingDb);
    }
    async function relay(proof: Intent) {
      const event = await payments.notice(proof, actor.resource);
      const type = event.type;
      requireThat(type === 'funding.confirmed' || type === 'funding.reversed');
      await scoped(proof).run(recovery, 'bookings.recovery', s => s.onFunding(tower, {
        type, eventId: event.id, correlationId: event.correlationid, data: event.data,
      }));
    }
    if (held) await relay(intent);
    const current = await read();
    if (current.owner === 'PLATFORM' && current.state === 'CONFIRMED') {
      requireThat(current.obligationId === intent.obligationId);
      intent = await payments.bookingConfirmed(id, current.obligationId);
      requireThat(intent.status === 'COMMITTED');
      return;
    }
    if (!('recovery' in current) || current.recovery !== 'PENDING') return;
    if (intent.status !== 'REVERSED' && intent.status !== 'EXPIRED' && intent.status !== 'REJECTED') {
      const decisions = await scoped(intent).run(recovery, 'bookings.recovery', async s => {
        await s.reconcileBooking(tower, id);
        return s.pendingDecisions(tower);
      });
      const work = decisions.find(item => item.ref.sourceId === id && item.ref.principal === actor.principal);
      requireThat(work?.input);
      intent = await owner.decide(work.input);
    }
    if (intent.status === 'EXPIRED' || intent.status === 'REJECTED') {
      await scoped(intent).run(recovery, 'bookings.recovery', s => s.reconcileBooking(tower, id));
      return;
    }
    requireThat(intent.status === 'REVERSED');
    await relay(intent);
  }

  async function registration(actor: Authority, id: string) {
    const origin = await source(actor, 'EVENT', id);
    requireThat(origin.sourceType === 'EVENT');
    if (origin.grossPaise === 0) {
      if (!origin.outstandingOnly) await payments.cover(origin, () => authorised(actor, 'EVENT') === actor.resource);
      return settleTicket(id, !origin.outstandingOnly);
    }
    // A paid registration is just a hold until Finance verifies capture.
    // A new sale, an interrupted checkout and a refund use the original source.
    const intent = await lookup('EVENT', id);
    if (!intent) return;
    if (intent.status === 'OPEN' || intent.status === 'PENDING') {
      if (origin.outstandingOnly) await payments.sourceOwner('EVENT', id).decide({
        id: intent.obligationId, expectedVersion: intent.version, decision: 'CANCELLED',
        decisionId: key('closed-registration', id),
      });
      return;
    }
    if (intent.status === 'REJECTED' || intent.status === 'EXPIRED') return;
    await settleTicket(id, intent.status === 'CONFIRMED');
  }

  async function settleTicket(id: string, notify: boolean) {
    const owner = payments.sourceOwner('EVENT', id);
    async function relay() {
      const proof = await owner.evidence();
      // An organiser may initiate a reversal after the employee has left.
      // Recover the original resource from Finance, never from the operator.
      const { source } = await payments.inspect(proof.intent.obligationId);
      requireThat(inSite(source) && source.sourceType === 'EVENT' && source.sourceId === id &&
        source.payerRole === 'employee' && source.employmentId === source.resourceId, 'FORBIDDEN');
      const notice = await payments.notice(proof.intent, source.resourceId);
      const receiver = createEvents({ ...config.events, funding: (s, registrationId, obligation) =>
        inSite(s) && s.organiserId === organiser && registrationId === id && obligation === proof.intent.obligationId
          ? proof : undefined }, eventDb);
      await receiver.run(eventWorker, workerPermission, s => s.receive(notice));
    }
    if (notify) await relay();
    const decisions = await events.run(eventWorker, workerPermission, s => s.fundingDecisions(site, id));
    const decision = decisions.at(-1);
    if (!decision) return;
    const intent = await owner.lookup();
    if (intent.status === 'REVERSED') return relay();
    if (decision.decision === 'COMMITTED' && intent.status === 'COMMITTED') return;
    requireThat(intent.obligationId === decision.id);
    const applied = await owner.decide({ ...decision, expectedVersion: intent.version });
    if (applied.status === 'REVERSED') await relay();
    else requireThat(applied.status === 'COMMITTED');
  }
  // The event owner publishes only opaque registration references. Each
  // synchronous sales projection is refreshed by the corresponding Finance
  // owner, including after restart. Never replace a later receipt with a stale one.
  async function references(cancelledEvent?: string) {
    return events.run(eventWorker, workerPermission, async (_s, state) => {
      const result = await state.client.query<{ registration_id: string }>(`
        SELECT registration_id FROM event_registrations
         WHERE tenant_id=$1 AND campus_id=$2 AND organiser_id=$3 AND obligation_id IS NOT NULL
           AND ($4::text IS NULL OR (event_id=$4 AND state='CANCELLED' AND funding='REVERSAL_PENDING'))`,
      [site.tenant, site.campus, organiser, cancelledEvent ?? null]);
      return result.rows.map(row => row.registration_id);
    });
  }
  async function cancelledEvent(id: string) {
    for (const registration of await references(id)) await settleTicket(registration, false);
  }
  async function refreshSales() {
    for (const id of await references()) {
      const proof = await payments.sourceOwner('EVENT', id).evidence();
      if ((receipts.get(id)?.intent.version ?? 0) <= proof.intent.version) receipts.set(id, proof);
    }
  }
  async function expireHolds() {
    await createBookings(config.bookings, bookingDb).run(recovery, 'bookings.recovery', worker => worker.runExpiry(tower));
  }

  return { seed, source, booking, registration, cancelledEvent, refreshSales, expireHolds };
}
