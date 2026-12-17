import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { authority, envelope, version, type Authority, type Input } from '@rmz/contracts';
import { domain } from '@rmz/contracts/events';
import { domain as identity } from '@rmz/contracts/identity-and-tenancy';
import { domain as finance } from '@rmz/contracts/payments-and-finance';
import { domain as access } from '@rmz/contracts/access-and-safety';
import {
  definePostgresService, defineService, ServiceError, type Context, type DurableContext,
  type GatewayCall, type Handlers, type PersistenceOptions,
} from '@rmz/service-runtime';
import { createFunding } from './funding.ts';
import { createProjection } from './projection.ts';
import {
  createPager, duty, iso, live, partner, requireThat, sameSite, siteKey,
  type Duty, type EventRecord, type Options, type Outcome, type Site, type Ticket,
} from './model.ts';

export type { FundingEvidence, Options, PassEvidence } from './model.ts';

interface Acknowledgement {
  owner: Duty;
  outcome: Outcome;
  eventId: string;
  doorId?: string;
}

function role(a: Duty, ...allowed: string[]) {
  requireThat(allowed.includes(a.role) && (a.role !== 'lobby-manager' || !!a.shiftId), 'FORBIDDEN');
}

function expected(version: number, supplied: number) {
  requireThat(version === supplied, 'VERSION_CONFLICT');
}

type Message = ReturnType<typeof envelope.parse>;
export const workerPermission = 'events.worker';

// A durable instance is private to one verified transaction. The local instance
// uses the same rules and is only a test fixture.
export function createService(options: Options = {}, state?: DurableContext) {
  const now = options.now ?? Date.now;
  const page = createPager(state?.secret('event-pages-v1'));
  const admissionKey = state?.secret('event-admission-replay-v1') ?? randomBytes(32);
  const entities = <T>(name: string) => state?.map<string, T>(name) ?? new Map<string, T>();
  const events = entities<EventRecord>('events');
  const registrations = entities<Ticket>('registrations');
  const operations = entities<Acknowledgement>('operations');
  const scans = entities<string>('scans');
  const processed = entities<Message>('processed');
  const admissions = entities<Message>('admissions');
  const revoked = state?.set<string>('revoked') ?? new Set<string>();
  const project = state && createProjection(state, events);
  const funding = createFunding(options, now, state, project);
  const byEvent = new Map<string, Ticket[]>();

  function tickets(e: EventRecord) {
    const key = siteKey(e, e.listing.id);
    if (!byEvent.has(key)) byEvent.set(key, []);
    return byEvent.get(key)!;
  }

  // Only the canonical ticket row is mutable. Rebuild references on each load.
  for (const [key, e] of events) {
    requireThat(state && sameSite(state.actor, e) && key === siteKey(e, e.listing.id), 'UNAVAILABLE');
  }
  for (const [key, t] of registrations) {
    const e = events.get(siteKey(t.owner, t.view.eventId));
    requireThat(e && key === siteKey(t.owner, t.view.id) && t.seat > 0 && t.seat <= e.listing.capacity &&
      t.owner.resource === t.employmentId && t.view.pricePaise === e.listing.pricePaise, 'UNAVAILABLE');
    tickets(e).push(t);
  }

  function worker(scope: Site) {
    if (state) requireThat(sameSite(scope, state.actor) && state.actor.role === 'events-worker' &&
      state.actor.permissions.includes(workerPermission), 'FORBIDDEN');
  }

  function assigned(t: Ticket) {
    return !state || event(t.owner, t.view.eventId).organiserId === state.actor.resource;
  }

  function current(a: Duty) {
    requireThat(options.isCurrent, 'UNAVAILABLE');
    let active: boolean;
    try { active = options.isCurrent(a); }
    catch { throw new ServiceError('UNAVAILABLE'); }
    requireThat(active === true && !revoked.has(siteKey(a, a.principal, a.grantId)), 'FORBIDDEN');
  }

  function event(s: Site, eventId: string) {
    const e = events.get(siteKey(s, eventId));
    requireThat(e, 'NOT_FOUND');
    return e;
  }

  function employeeTicket(a: Duty, registrationId: string) {
    role(a, 'employee');
    const t = registrations.get(siteKey(a, registrationId));
    requireThat(t && t.owner.principal === a.principal && t.employmentId === a.resource, 'NOT_FOUND');
    funding.expire(t);
    return t;
  }

  function record(c: Context, eventId: string, outcome: Outcome, doorId?: string) {
    const owner = duty(c.authority);
    const key = siteKey(c, c.operation, c.operationId!, owner.principal, owner.role, owner.resource, owner.grantId);
    const ack = { owner, outcome, eventId, doorId };
    operations.set(key, ack);
    if (doorId) scans.set(siteKey(c, c.operationId!), key);
  }

  function committed<T extends { id: string; version: number }>(c: Context, eventId: string, result: T) {
    record(c, eventId, { status: 'COMMITTED', resourceId: result.id, version: result.version });
    return result;
  }

  function checkScanner(a: Duty, e: EventRecord, scan: Input<'validateEventTicket'>) {
    role(a, 'organiser', 'lobby-manager');
    requireThat(a.shiftId && a.resource === (a.role === 'organiser' ? e.organiserId : e.listing.id) &&
      e.listing.doorIds.includes(scan.doorId), 'FORBIDDEN');
    requireThat(e.listing.state === 'PUBLISHED', 'CONFLICT');
    expected(e.listing.version, scan.expectedVersion);
    const time = now();
    requireThat(time >= Date.parse(e.listing.admissionOpensAt) && time < Date.parse(e.listing.admissionClosesAt),
      'EXPIRED');
  }

  const service = defineService(domain, {
    async createCampusEvent(input, c) {
      const a = c.authority;
      role(a, 'organiser', 'content');
      const { eventRef, ...details } = input;
      const scope = partner(a, a.resource);
      const prior = [...events.values()].find(e => sameSite(e, a) &&
        e.organiserId === a.resource && e.eventRef === eventRef);
      requireThat(!prior, 'CONFLICT');
      requireThat(details.title.trim() && new Set(details.doorIds).size === details.doorIds.length &&
        Date.parse(details.salesOpenAt) < Date.parse(details.salesCloseAt) &&
        now() < Date.parse(details.salesCloseAt) &&
        Date.parse(details.salesCloseAt) <= Date.parse(details.admissionClosesAt) &&
        Date.parse(details.admissionOpensAt) < Date.parse(details.admissionClosesAt) &&
        Date.parse(details.admissionClosesAt) <= Date.parse(details.endsAt) &&
        Date.parse(details.startsAt) < Date.parse(details.endsAt), 'INVALID_INPUT');
      requireThat(options.approveEvent, 'UNAVAILABLE');
      requireThat(options.approveEvent(scope, input), 'FORBIDDEN');
      current(duty(a));
      funding.terms(scope, now(), true);
      const listing = { ...details, id: randomUUID(), state: 'PUBLISHED' as const, version: 1 };
      const e = { ...scope, eventRef, listing };
      events.set(siteKey(a, listing.id), e);
      project?.listing(e);
      return committed(c, listing.id, listing);
    },

    async listCampusEvents(input, c) {
      const a = c.authority;
      role(a, 'employee', 'organiser', 'content', 'finance', 'lobby-manager');
      const visible = [...events.values()].filter(e => sameSite(a, e) &&
        (a.role === 'employee' ? e.listing.state === 'PUBLISHED' :
          a.role === 'lobby-manager' ? e.listing.id === a.resource && e.listing.state === 'PUBLISHED' :
            e.organiserId === a.resource));
      return page(c, visible.map(e => e.listing), input.cursor);
    },

    async cancelCampusEvent(input, c) {
      role(c.authority, 'organiser', 'content');
      current(duty(c.authority));
      const e = event(c, input.id);
      requireThat(e.organiserId === c.authority.resource, 'FORBIDDEN');
      expected(e.listing.version, input.expectedVersion);
      requireThat(e.listing.state === 'PUBLISHED', 'CONFLICT');
      e.listing = { ...e.listing, state: 'CANCELLED', version: e.listing.version + 1 };
      project?.listing(e);
      for (const t of tickets(e)) {
        funding.expire(t);
        funding.close(t, 'CANCELLED');
      }
      return committed(c, input.id, e.listing);
    },

    async getOrganiserTerms(_input, c) {
      role(c.authority, 'organiser', 'finance');
      return funding.terms(partner(c, c.authority.resource), now());
    },

    async getOrganiserEventSales(input, c) {
      role(c.authority, 'organiser', 'finance');
      const e = event(c, input.id);
      requireThat(e.organiserId === c.authority.resource, 'FORBIDDEN');
      const sales = tickets(e).map(t => {
        funding.expire(t);
        if (t.receipt && t.obligationId) funding.sync(e, t, t.obligationId);
        const { id: registrationId, version, state, funding: status, pricePaise } = t.view;
        return { registrationId, version, state, funding: status, pricePaise, bookedAt: t.bookedAt, receipt: t.receipt };
      });
      const grossPaise = sales.reduce((total, sale) => total + (sale.receipt ? sale.pricePaise : 0), 0);
      requireThat(Number.isSafeInteger(grossPaise), 'CONFLICT');
      return { eventId: input.id, asOf: iso(now()), grossPaise,
        bookedCount: sales.filter(s => s.state === 'CONFIRMED' || s.state === 'ADMITTED').length,
        ...page(c, sales, input.cursor, input.id) };
    },

    async registerForEvent(input, c) {
      const a = duty(c.authority);
      role(a, 'employee');
      current(a);
      const e = event(c, input.eventId);
      const listing = e.listing;
      expected(listing.version, input.expectedVersion);
      requireThat(listing.state === 'PUBLISHED', 'CONFLICT');
      requireThat(options.eligibility, 'UNAVAILABLE');
      const eligible = options.eligibility(a, listing.id);
      requireThat(eligible && eligible.employmentId === a.resource, 'FORBIDDEN');
      requireThat(Number.isSafeInteger(eligible.holdMs) && eligible.holdMs > 0, 'UNAVAILABLE');
      const at = now();
      requireThat(at >= Date.parse(listing.salesOpenAt) && at < Date.parse(listing.salesCloseAt), 'EXPIRED');
      for (const t of tickets(e)) funding.expire(t);
      const reserved = tickets(e).filter(live);
      requireThat(reserved.length < listing.capacity && !reserved.some(t => t.owner.principal === a.principal),
        'CONFLICT');
      const view: Ticket['view'] = {
        id: randomUUID(), eventId: listing.id, version: 1, state: 'HELD', funding: 'PENDING',
        pricePaise: listing.pricePaise, holdUntil: iso(Math.min(at + eligible.holdMs, Date.parse(listing.salesCloseAt))),
      };
      const taken = new Set(reserved.map(t => t.seat));
      let seat = 1;
      while (taken.has(seat)) seat++;
      const t = { view, seat, owner: a, employmentId: eligible.employmentId, bookedAt: iso(at), receipt: null };
      tickets(e).push(t);
      registrations.set(siteKey(a, view.id), t);
      project?.ticket(t);
      return committed(c, listing.id, view);
    },

    async listMyEventRegistrations(input, c) {
      const a = c.authority;
      role(a, 'employee');
      const rows = [...registrations.values()].filter(t => sameSite(a, t.owner) &&
        t.owner.principal === a.principal && t.employmentId === a.resource);
      for (const t of rows) funding.expire(t);
      return page(c, rows.map(t => t.view), input.cursor);
    },

    async getEventRegistration(input, c) {
      return employeeTicket(c.authority, input.id).view;
    },

    async cancelEventRegistration(input, c) {
      current(duty(c.authority));
      const t = employeeTicket(c.authority, input.id);
      expected(t.view.version, input.expectedVersion);
      requireThat(t.view.state === 'HELD' || t.view.state === 'CONFIRMED', 'CONFLICT');
      funding.close(t, 'CANCELLED');
      return committed(c, t.view.eventId, t.view);
    },

    async validateEventTicket(input, c) {
      const operator = duty(c.authority);
      const e = event(c, input.eventId);
      checkScanner(operator, e, input);
      requireThat(options.verifyPass, 'UNAVAILABLE');
      requireThat(!scans.has(siteKey(c, c.operationId!)), 'CONFLICT');
      record(c, input.eventId, { status: 'PENDING' }, input.doorId);
      try {
        const digest = createHmac('sha256', admissionKey)
          .update(siteKey(c, input.eventId, input.presentationRef)).digest('hex');
        let proof;
        try {
          proof = await options.verifyPass(operator, input, c.operationId!);
        } catch (error) {
          // S03 consumes a presentation once across all readers. Only another
          // permitted door can report the existing admission. A retry at the
          // same door, or a legacy record without a door, remains a conflict.
          if (!(error instanceof ServiceError) || error.code !== 'CONFLICT') throw error;
          current(operator);
          checkScanner(operator, e, input);
          const prior = tickets(e).find(row => row.view.state === 'ADMITTED' && row.admission?.digest === digest);
          if (!prior?.admission?.doorId || prior.admission.doorId === input.doorId ||
            !prior.obligationId || !prior.receipt) throw error;
          current(prior.owner);
          funding.sync(e, prior, prior.obligationId);
          requireThat(prior.view.state === 'ADMITTED' && prior.view.funding === 'CONFIRMED', 'FORBIDDEN');
          requireThat(now() < Date.parse(prior.admission.expiresAt), 'EXPIRED');
          const result = { eventId: input.eventId, decision: 'DUPLICATE', version: prior.view.version } as const;
          record(c, input.eventId, { status: 'SCANNED', ...result }, input.doorId);
          return result;
        }
        const validation = access.operations.validateCampusPass.output.safeParse(proof?.validation);
        requireThat(proof && sameSite(proof, c) && proof.eventId === input.eventId && proof.doorId === input.doorId &&
          validation.success && validation.data.purpose === 'EVENT' && validation.data.kind === 'EMPLOYEE', 'FORBIDDEN');
        // All checks and the exclusive transition below are synchronous.
        current(operator);
        checkScanner(operator, e, input);
        const t = tickets(e).find(ticket => ticket.owner.principal === proof.personId && live(ticket));
        requireThat(t && t.obligationId && t.receipt, 'FORBIDDEN');
        current(t.owner);
        funding.sync(e, t, t.obligationId);
        requireThat(t.view.funding === 'CONFIRMED' &&
          (t.view.state === 'CONFIRMED' || t.view.state === 'ADMITTED'), 'FORBIDDEN');
        requireThat(now() < Date.parse(validation.data.expiresAt), 'EXPIRED');
        checkScanner(operator, e, input);
        const decision = t.view.state === 'ADMITTED' ? 'DUPLICATE' : 'ADMITTED';
        if (decision === 'ADMITTED') {
          const key = siteKey(c, validation.data.validationId);
          requireThat(!admissions.has(key), 'CONFLICT');
          const data = domain.emits['ticket.admitted'].parse({
            eventId: e.listing.id, organiserId: e.organiserId, doorId: input.doorId,
          });
          const message = envelope.parse({
            specversion: '1.0', source: '/services/' + domain.name, type: 'ticket.admitted', subject: t.view.id, id: randomUUID(),
            time: iso(now()), datacontenttype: 'application/json', tenantid: c.tenant, campusid: c.campus,
            entityversion: t.view.version + 1, correlationid: c.correlationId, causationid: c.operationId,
            schemaversion: version, data,
          });
          t.view = { ...t.view, state: 'ADMITTED', version: t.view.version + 1 };
          t.admission = { digest, doorId: input.doorId, expiresAt: validation.data.expiresAt };
          project?.ticket(t, {
            scanId: c.operationId!, doorId: input.doorId, validationId: validation.data.validationId,
            expiresAt: validation.data.expiresAt,
          });
          admissions.set(key, message);
          state?.publish(message, t.view.id);
        }
        const result = { eventId: input.eventId, decision, version: t.view.version } as const;
        record(c, input.eventId, { status: 'SCANNED', ...result }, input.doorId);
        return result;
      } catch (error) {
        record(c, input.eventId, { status: 'REVIEW' }, input.doorId);
        throw error;
      }
    },

    async getEventOperation(input, c) {
      const a = duty(c.authority);
      requireThat(c.authority.permissions.includes('events.' + input.operation), 'FORBIDDEN');
      if (input.operation === 'validateEventTicket') {
        role(a, 'organiser', 'lobby-manager');
        requireThat(a.shiftId, 'FORBIDDEN');
      } else if (input.operation === 'createCampusEvent' || input.operation === 'cancelCampusEvent') {
        role(a, 'organiser', 'content');
      } else role(a, 'employee');
      const key = siteKey(c, input.operation, input.id, a.principal, a.role, a.resource, a.grantId);
      const own = operations.get(key);
      if (own && isDeepStrictEqual(own.owner, a)) return { id: input.id, outcome: own.outcome };
      if (input.operation === 'validateEventTicket') {
        const item = operations.get(scans.get(siteKey(a, input.id)) ?? '');
        if (item?.doorId) {
          const e = event(a, item.eventId);
          if (a.resource === (a.role === 'organiser' ? e.organiserId : e.listing.id) &&
            options.canReconcile?.(a, item.owner, item.eventId, item.doorId) === true) {
            return { id: input.id, outcome: item.outcome };
          }
        }
      }
      requireThat(!own, 'FORBIDDEN');
      return { id: input.id, outcome: { status: 'MISSING' } };
    },
  } satisfies Handlers<typeof domain>);

  function receive(message: unknown) {
    const parsed = envelope.safeParse(message);
    requireThat(parsed.success, 'INVALID_INPUT');
    const m = parsed.data;
    const s = { tenant: m.tenantid, campus: m.campusid };
    worker(s);
    const key = siteKey(s, state?.actor.resource ?? '', m.source, m.id);
    const previous = processed.get(key);
    if (previous) {
      requireThat(isDeepStrictEqual(previous, m), 'CONFLICT');
      return;
    }
    if (m.type === 'funding.confirmed' || m.type === 'funding.reversed') {
      requireThat(m.source === '/services/' + finance.name, 'FORBIDDEN');
      const body = finance.emits[m.type].safeParse(m.data);
      requireThat(body.success && body.data.sourceType === 'EVENT', 'INVALID_INPUT');
      const { sourceId, obligationId } = body.data;
      requireThat(m.subject === obligationId, 'INVALID_INPUT');
      const t = registrations.get(siteKey(s, sourceId));
      requireThat(t && assigned(t), 'NOT_FOUND');
      funding.sync(event(s, t.view.eventId), t, obligationId, m.entityversion, m.type === 'funding.reversed');
    } else if (m.type === 'identity.employee.offboarded' || m.type === 'identity.grant.revoked') {
      requireThat(m.source === '/services/' + identity.name, 'FORBIDDEN');
      const body = identity.emits[m.type].safeParse(m.data);
      requireThat(body.success, 'INVALID_INPUT');
      const data = body.data;
      requireThat(m.subject === ('grantId' in data ? data.grantId : data.employmentId), 'INVALID_INPUT');
      // The receiving worker may invalidate only grants observed on its own
      // assignments. The Identity writer also fences every new call and replay.
      if ('grantId' in data && (!state || [...operations.values()].some(item =>
        item.owner.principal === data.principalId && item.owner.grantId === data.grantId &&
        event(s, item.eventId).organiserId === state.actor.resource))) {
        revoked.add(siteKey(s, data.principalId, data.grantId));
      }
      for (const t of registrations.values()) {
        if (!sameSite(s, t.owner) || !assigned(t) || t.owner.principal !== data.principalId ||
          ('grantId' in data ? data.grantId !== t.owner.grantId : data.employmentId !== t.employmentId)) continue;
        revoked.add(siteKey(s, t.owner.principal, t.owner.grantId));
        funding.expire(t);
        funding.close(t, 'CANCELLED');
      }
    } else throw new ServiceError('INVALID_INPUT');
    processed.set(key, structuredClone(m));
  }

  return {
    async dispatch(call: GatewayCall) {
      const actor = authority.safeParse(call?.authority);
      if (state) requireThat(actor.success && isDeepStrictEqual(actor.data, state.actor), 'FORBIDDEN');
      if (actor.success) current(duty(actor.data));
      return service.dispatch(call);
    },
    checkReplay(call: GatewayCall) {
      const a = duty(call.authority!);
      current(a);
      const key = siteKey(a, call.operation, call.operationId!, a.principal, a.role, a.resource, a.grantId);
      const prior = operations.get(key);
      requireThat(prior && isDeepStrictEqual(prior.owner, a), 'FORBIDDEN');
      const e = event(a, prior.eventId);
      if (a.role === 'employee') {
        requireThat(prior.outcome.status === 'COMMITTED', 'FORBIDDEN');
        const ticket = registrations.get(siteKey(a, prior.outcome.resourceId));
        requireThat(ticket?.owner.principal === a.principal && ticket.employmentId === a.resource, 'FORBIDDEN');
      } else requireThat(a.resource === (a.role === 'lobby-manager' ? e.listing.id : e.organiserId), 'FORBIDDEN');
    },
    receive,
    expireHolds() {
      if (state) worker(state.actor);
      for (const t of registrations.values()) if (assigned(t)) funding.expire(t);
    },
    // Server-only source lookup for Payments. Finance adds its own account and allowed methods.
    paymentSource(scope: Site, registrationId: string) {
      worker(scope);
      const t = registrations.get(siteKey(scope, registrationId));
      requireThat(t && assigned(t), 'NOT_FOUND');
      const e = event(scope, t.view.eventId);
      funding.expire(t);
      const open = t.view.state === 'HELD' && e.listing.state === 'PUBLISHED';
      if (open) {
        current(t.owner);
        requireThat(options.eligibility?.(t.owner, e.listing.id)?.employmentId === t.employmentId, 'FORBIDDEN');
      }
      return {
        tenant: scope.tenant, campus: scope.campus, sourceType: 'EVENT' as const, sourceId: registrationId,
        payerId: t.owner.principal, payerRole: 'employee' as const, resourceId: t.employmentId,
        grossPaise: t.view.pricePaise, partnerId: e.organiserId, eventEndsAt: e.listing.endsAt,
        expiresAt: t.view.holdUntil, employmentId: t.employmentId, outstandingOnly: !open,
      };
    },
    fundingDecisions(scope: Site, registrationId: string) {
      worker(scope);
      const t = registrations.get(siteKey(scope, registrationId));
      return t && assigned(t) ? funding.decisions(scope, registrationId) : [];
    },
    admissionEvents(s: Site) {
      worker(s);
      return structuredClone([...admissions.values()].filter(m =>
        m.tenantid === s.tenant && m.campusid === s.campus &&
        (!state || domain.emits['ticket.admitted'].parse(m.data).organiserId === state.actor.resource)));
    },
  };
}

export function createPostgresService(options: Options, persistence: PersistenceOptions) {
  const service = definePostgresService(domain, persistence, state => createService(options, state), {
    checkReplay: (instance, call) => instance.checkReplay(call),
  });
  return {
    dispatch: service.dispatch,
    async run<T>(actor: Authority, permission: string,
      work: (instance: ReturnType<typeof createService>, state: DurableContext) => T | Promise<T>) {
      requireThat(actor?.role === 'events-worker' && permission === workerPermission, 'FORBIDDEN');
      return service.run(actor, permission, work);
    },
  };
}
