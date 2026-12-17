import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { domain } from '@rmz/contracts/visitors-and-parcels';
import { domain as identity } from '@rmz/contracts/identity-and-tenancy';
import { envelope, id as opaqueId, instant, revision, version as schemaVersion } from '@rmz/contracts/core';
import type { Context, GatewayCall } from '@rmz/service-runtime';
import {
  activeWindow, ensure, iso, key, scope, version,
  type Actions, type Guest, type Host, type Input, type VisitorStore, type Output, type Scope,
  type OutstandingLookup, type OutstandingOwnerQuery, type OutstandingVisitEntitlement,
} from './common.ts';

type Member = {
  visitId: string;
  public: Output<'approveVisitMember'>;
  channel: Guest['channel'];
  approved?: boolean;
  entitlementId: string;
  intentId?: string;
  policy: { mode: 'RECEPTION_REQUIRED'; version: number } |
    { mode: 'FIRST_SCAN'; version: number; gateId: string; readerId: string };
  arrival?: Output<'checkInVisitor'>;
  checkpoint?: 'RECEPTION' | 'GATE';
  checkedOutAt?: string;
};
type Visit = Host & Pick<Input<'createVisit'>, 'startsAt' | 'endsAt' | 'meetingPlaceId' | 'groupLabel'> & {
  id: string; version: number; memberIds: string[];
};
type Permit = { origin: Host; permit: Output<'preapproveVehicleVisit'>; booking: Input<'preapproveVehicleVisit'> };
type Scan = Input<'checkInVisitor'>['validationId'];
const eventType = 'visitor.arrival-confirmed';
const outstandingQuery = domain.operations.getOutstandingVisitService.input.extend({
  tenant: opaqueId, campus: opaqueId, guestId: opaqueId,
});
const outstandingPermission = 'visitors-and-parcels.lookupOutstandingVisitEntitlement';
function origin(ctx: Context): Host {
  const { principal: hostId, grantId, grantVersion, resource } = ctx.authority;
  return { ...scope(ctx), hostId, grantId, grantVersion, resource };
}
function schedule(visit: Visit) {
  const { id, startsAt, endsAt, meetingPlaceId } = visit;
  return { id, startsAt, endsAt, meetingPlaceId };
}
function arrivalEvent(ctx: Context, visit: Visit, result: Output<'checkInVisitor'>) {
  const data = domain.emits[eventType].parse({
    hostId: visit.hostId, visitId: visit.id, memberId: result.memberId, arrivalId: result.arrivalId,
  });
  const event = envelope.parse({
    specversion: '1.0', id: randomUUID(), source: '/services/' + domain.name, type: eventType,
    subject: data.memberId, time: result.confirmedAt, datacontenttype: 'application/json',
    tenantid: ctx.tenant, campusid: ctx.campus, entityversion: result.version,
    correlationid: ctx.correlationId, causationid: ctx.operationId, schemaversion: schemaVersion, data,
  });
  return { ...event, data };
}

export function visitHandlers(store: VisitorStore) {
  const { options, now } = store;
  const visits = store.map<Visit>('visits');
  const approvedGates = store.map<{ readerId: string; gateId: string; version: number }>('approvedArrivalGates');
  const invitationKeys = store.set('invitationKeys');
  const members = store.map<Member>('visitMembers');
  const permits = store.map<Permit>('vehiclePermits');
  const bookingKeys = store.set('vehicleBookings');
  const usedScans = store.set('consumedScans');
  const outbox = store.map<ReturnType<typeof arrivalEvent>>('arrivalEvents');
  const processed = store.map<ReturnType<typeof envelope.parse>>('identityEvents');
  const revoked = store.set('revokedHostGrants');

  function visible(ctx: Context, host: Host) {
    const { authority } = ctx;
    return key(ctx) === key(host) && (authority.role !== 'employee' || authority.principal === host.hostId)
      && store.assigned(authority, host.resource);
  }
  function checkHost(host: Host) {
    const { resource, grantId, grantVersion, hostId } = host;
    ensure(!revoked.has(key(host, hostId, grantId)));
    ensure(options.isHostActive, 'UNAVAILABLE');
    const current = () => ensure(options.isHostActive?.({ ...scope(host), resource, grantId, grantVersion, hostId }) === true);
    current();
    store.state?.beforeCommit(async () => current());
  }
  function review(host: Host, guests: Guest[]) {
    checkHost(host);
    const { resource, grantId, grantVersion, hostId } = host;
    const duplicates = new Set<string>();
    const issues: Output<'reviewVisitRoster'>['issues'] = [];
    const decisions = guests.map((guest, index) => {
      ensure(options.resolveGuest, 'UNAVAILABLE');
      const decision = duplicates.has(guest.guestId) ? 'DUPLICATE'
        : options.resolveGuest({ ...scope(host), resource, grantId, grantVersion, hostId, ...guest });
      duplicates.add(guest.guestId);
      if (decision !== 'ELIGIBLE' && decision !== 'NEEDS_APPROVAL') {
        issues.push({ row: index + 1, reason: decision });
      }
      return decision;
    });
    return { issues, decisions };
  }
  function queueInvitation(visit: Visit, member: Member) {
    if (member.intentId) {
      const previous = store.intents.find(i => i.intentId === member.intentId && i.purpose === 'VISITOR_INVITE'
        && i.resourceId === member.public.memberId && key(i) === key(visit));
      ensure(previous, 'UNAVAILABLE');
      previous.superseded = true;
    }
    member.intentId = randomUUID();
    store.intents.push({
      ...scope(visit), resource: visit.resource, purpose: 'VISITOR_INVITE', intentId: member.intentId,
      recipientId: member.public.guestId,
      resourceId: member.public.memberId, channel: member.channel,
    });
  }
  function delivery(visit: Visit, member: Member) {
    return member.intentId && options.invitationDelivery
      ? options.invitationDelivery({ ...scope(visit), memberId: member.public.memberId,
        intentId: member.intentId, channel: member.channel }) : member.public.delivery;
  }
  function memberFor(site: Scope, memberId: string, visitId?: string) {
    const member = members.get(key(site, memberId));
    ensure(member && member.public.memberId === memberId && (!visitId || member.visitId === visitId));
    const visit = visits.get(key(site, member.visitId));
    ensure(visit && key(site) === key(visit) && visit.memberIds.includes(memberId));
    return { visit, member };
  }
  // Hydrate both directions from stable identifiers. Mutations always touch the canonical member row.
  function roster(visit: Visit) {
    return visit.memberIds.map(memberId => memberFor(visit, memberId, visit.id).member);
  }
  function eligible(visit: Visit, member: Member) {
    checkHost(visit);
    ensure(['EXPECTED', 'ARRIVED'].includes(member.public.state));
    ensure(now() < Date.parse(visit.endsAt), 'EXPIRED');
  }
  function lookupVisitEntitlement(request: Scope & { memberId: string }) {
    const { visit, member } = memberFor(request, request.memberId);
    store.worker('visitors-and-parcels.lookupVisitEntitlement', visit.resource);
    eligible(visit, member);
    return {
      ...scope(visit), kind: 'VISITOR' as const, holder: member.public.guestId, memberId: request.memberId,
      entitlementId: member.entitlementId, version: member.public.version, expiresAt: visit.endsAt,
      startsAt: visit.startsAt, visitId: visit.id, resource: visit.resource,
    };
  }
  // The pilot's isolated test writer can provision one designated gate
  // before invitations are issued. This is never a public grant or route.
  function seedDirectEntry(input: Scope & { gateId: string; readerId: string }) {
    const permission = 'visitors-and-parcels.seedDirectEntry';
    ensure(process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1' &&
      process.env.RMZ_E2E_FIRST_SCAN === '1' && store.state?.permission === permission);
    const worker = store.worker(permission);
    ensure(worker && key(worker) === key(input));
    const index = key(worker, worker.resource);
    const record = { gateId: opaqueId.parse(input.gateId), readerId: opaqueId.parse(input.readerId), version: 2 };
    ensure(!approvedGates.has(index) || isDeepStrictEqual(approvedGates.get(index), record), 'CONFLICT');
    approvedGates.set(index, record);
    return record;
  }
  // Private roster for a scoped reader. Return opaque bindings only. No
  // employee identity, contact, grant or duty authority crosses this boundary.
  function readerTargets() {
    const permission = 'visitors-and-parcels.readerTargets';
    ensure(store.state?.permission === permission);
    const worker = store.worker(permission);
    ensure(worker);
    const instant = now();
    return [...visits.values()].filter(v => key(v) === key(worker) && v.resource === worker.resource &&
      Date.parse(v.startsAt) <= instant && instant < Date.parse(v.endsAt)).flatMap(v =>
      roster(v).filter(m => ['EXPECTED', 'ARRIVED'].includes(m.public.state)).map(m => ({
        memberId: m.public.memberId, guestId: m.public.guestId, visitId: v.id,
      })));
  }
  // Read-only recovery binding. Unlike lookupVisitEntitlement this can locate
  // a checked-out member, but never grants entry or a residual service right.
  function lookupPilotMember(request: Scope & { visitId: string; memberId: string; guestId: string }) {
    const permission = 'visitors-and-parcels.lookupVisitBinding';
    ensure(store.state?.permission === permission);
    const { visit, member } = memberFor(request, request.memberId, request.visitId);
    const worker = store.worker(permission, visit.resource);
    ensure(worker && key(worker) === key(request) && member.public.guestId === request.guestId);
    const { state, version, memberId, guestId } = member.public;
    ensure(state === 'EXPECTED' || state === 'ARRIVED' || (state === 'CHECKED_OUT' && member.checkedOutAt));
    checkHost(visit);
    activeWindow(visit, now());
    store.state.beforeCommit(async () => activeWindow(visit, now()));
    return {
      ...scope(visit), kind: 'VISITOR' as const, holder: guestId, memberId, entitlementId: member.entitlementId,
      version, expiresAt: visit.endsAt, startsAt: visit.startsAt, visitId: visit.id, resource: visit.resource,
      state, ...(member.checkedOutAt && { checkedOutAt: member.checkedOutAt }),
    };
  }
  async function readOutstanding(request: OutstandingLookup, tower?: string): Promise<OutstandingVisitEntitlement> {
    const { visit, member } = memberFor(request, request.memberId, request.id);
    ensure(tower === undefined || visit.resource === tower);
    ensure(member.public.guestId === request.guestId && member.public.state === 'CHECKED_OUT' && member.checkedOutAt);
    checkHost(visit);
    ensure(options.resolveOutstanding, 'UNAVAILABLE');
    const expected: OutstandingOwnerQuery = {
      ...scope(visit), id: visit.id, guestId: member.public.guestId, memberId: member.public.memberId,
      resource: visit.resource, entitlementId: member.entitlementId, checkedOutAt: member.checkedOutAt,
      kind: request.kind, resourceId: request.resourceId,
    };
    // The caller cannot supply owner evidence. Keep our comparison independent of mutable adapter input.
    const item = await options.resolveOutstanding({ ...expected });
    ensure(item?.open === true && (Object.keys(expected) as (keyof OutstandingOwnerQuery)[])
      .every(field => item[field] === expected[field]));
    const { openedAt, expiresAt, version } = item;
    ensure(revision.safeParse(version).success && version > 0 && instant.safeParse(openedAt).success &&
      instant.safeParse(expiresAt).success && Date.parse(openedAt) <= Date.parse(expected.checkedOutAt) &&
      Date.parse(expected.checkedOutAt) <= now());
    ensure(member.public.state === 'CHECKED_OUT' && member.checkedOutAt === expected.checkedOutAt);
    checkHost(visit);
    const live = () => ensure(Date.parse(expiresAt) > now(), 'EXPIRED');
    live();
    store.state?.beforeCommit(async () => live());
    const { id: visitId, ...binding } = expected;
    return { ...binding, visitId, openedAt, expiresAt, version };
  }
  async function lookupOutstandingVisitEntitlement<K extends OutstandingLookup['kind']>(
    request: OutstandingLookup & { kind: K },
  ): Promise<OutstandingVisitEntitlement<K>> {
    ensure(store.state?.permission === outstandingPermission);
    const worker = store.worker(outstandingPermission);
    const parsed = outstandingQuery.safeParse(request);
    ensure(worker && parsed.success && key(worker) === key(parsed.data));
    const kind = request.kind;
    const proof = await readOutstanding(parsed.data, worker.resource);
    ensure(proof.kind === kind);
    return { ...proof, kind };
  }
  function verifyPermit(ctx: Context, entry: Permit) {
    const { origin, permit, booking } = entry;
    ensure(visible(ctx, origin) && permit.state === 'APPROVED');
    activeWindow(permit, now());
    checkHost(origin);
    ensure(options.verifyBooking?.({ ...origin, ...booking }) === true);
  }
  // Private reader projection. S05 retains the booking and host identity,
  // and validates both again under its writer lock at admission.
  function vehiclePresentations() {
    const permission = 'visitors-and-parcels.vehiclePresentations';
    ensure(store.state?.permission === permission);
    const worker = store.worker(permission);
    ensure(worker);
    const instant = now();
    return [...permits.values()].flatMap(({ origin, permit, booking }) => {
      if (key(origin) !== key(worker) || origin.resource !== worker.resource || permit.gateId !== worker.resource ||
        permit.state !== 'APPROVED' || Date.parse(permit.startsAt) > instant || instant >= Date.parse(permit.endsAt) ||
        revoked.has(key(origin, origin.hostId, origin.grantId)) || !options.isHostActive?.({ ...origin }) ||
        !options.verifyBooking?.({ ...origin, ...booking })) return [];
      checkHost(origin);
      return [{ ...scope(worker), kind: permit.kind, holder: booking.subjectRef, entitlementId: permit.id,
        version: permit.version, expiresAt: permit.endsAt }];
    });
  }
  async function readScan(ctx: Context, validationId: Scan) {
    const actor = store.authorize(ctx, 'reception', 'guard');
    ensure(options.resolveVisitorValidation, 'UNAVAILABLE');
    return options.resolveVisitorValidation({ ...scope(ctx), validationId, authority: structuredClone(actor) });
  }
  function verifyScan(ctx: Context, validation: Awaited<ReturnType<typeof readScan>>) {
    const actor = store.authorize(ctx, 'reception', 'guard');
    ensure(validation && validation.scanId && validation.readerId);
    const { entitlementId, kind, memberId, purpose, readerId } = validation;
    if (kind !== 'VISITOR') {
      const entry = permits.get(key(ctx, entitlementId));
      ensure(actor.role === 'guard' && purpose === 'GATE' && entry && entry.permit.kind === kind);
      verifyPermit(ctx, entry);
      version(entry.permit.version, validation.version);
      return { kind: 'VEHICLE' as const, entry, validation };
    }
    ensure(memberId);
    const { visit, member } = memberFor(ctx, memberId);
    ensure(entitlementId === member.entitlementId);
    if (purpose === 'RECEPTION') {
      ensure(actor.role === 'reception' && visible(ctx, visit));
    } else {
      const policy = member.policy;
      ensure(actor.role === 'guard' && purpose === 'GATE' && policy.mode === 'FIRST_SCAN'
        && policy.gateId === actor.resource && policy.readerId === readerId);
    }
    eligible(visit, member);
    activeWindow(visit, now());
    if (!member.arrival) version(member.public.version, validation.version);
    return { kind: 'VISITOR' as const, visit, member, validation };
  }

  const handlers = {
    reviewVisitRoster({ guests }, ctx) {
      store.authorize(ctx, 'employee');
      return { issues: review(origin(ctx), guests).issues };
    },
    createVisit({ guests, invitationId, meetingPlaceId, startsAt, endsAt, groupLabel }, ctx) {
      const actor = store.authorize(ctx, 'employee');
      ensure(options.resolveMeetingPlace, 'UNAVAILABLE');
      const resource = options.resolveMeetingPlace({ ...scope(ctx), meetingPlaceId });
      ensure(resource && opaqueId.safeParse(resource).success && store.assigned(actor, resource));
      const host = { ...origin(ctx), resource };
      ensure(Date.parse(startsAt) < Date.parse(endsAt) && Date.parse(endsAt) > now(), 'INVALID_INPUT');
      const businessKey = key(ctx, invitationId);
      ensure(!invitationKeys.has(businessKey), 'CONFLICT');
      const { decisions, issues } = review(host, guests);
      ensure(issues.length === 0, 'INVALID_INPUT');
      const direct = store.state ? approvedGates.get(key(host, resource)) : options.syntheticDirectEntry?.({ ...host });
      const visitId = randomUUID();
      const invited: Member[] = guests.map(({ guestId, channel }, i) => ({
        visitId, public: {
          memberId: randomUUID(), guestId, version: 1,
          state: decisions[i] === 'ELIGIBLE' ? 'EXPECTED' : 'PENDING_APPROVAL',
          delivery: decisions[i] === 'ELIGIBLE' ? 'QUEUED' : 'HELD',
        },
        channel, entitlementId: randomUUID(),
        policy: direct ? { ...direct, mode: 'FIRST_SCAN' } : { mode: 'RECEPTION_REQUIRED', version: 1 },
      }));
      const visit: Visit = {
        ...host, id: visitId, version: 1, startsAt, endsAt, meetingPlaceId, groupLabel,
        memberIds: invited.map(m => m.public.memberId),
      };
      invitationKeys.add(businessKey);
      visits.set(key(ctx, visit.id), visit);
      for (const member of invited) {
        members.set(key(ctx, member.public.memberId), member);
        if (member.public.state === 'EXPECTED') queueInvitation(visit, member);
      }
      return store.record(ctx, visit.id, visit.version, {
        id: visit.id, version: visit.version, members: invited.map(m => ({ ...m.public })),
      });
    },
    approveVisitMember({ id, memberId, expectedVersion }, ctx) {
      store.authorize(ctx, 'tenant-admin');
      const { visit, member } = memberFor(ctx, memberId, id);
      ensure(visible(ctx, visit));
      version(member.public.version, expectedVersion);
      ensure(member.public.state === 'PENDING_APPROVAL', 'CONFLICT');
      ensure(Date.parse(visit.endsAt) > now(), 'EXPIRED');
      ensure(review(visit, [{ guestId: member.public.guestId, channel: member.channel }]).issues.length === 0);
      member.public = { ...member.public, state: 'EXPECTED', delivery: 'QUEUED', version: expectedVersion + 1 };
      member.approved = true;
      visit.version++;
      queueInvitation(visit, member);
      return store.record(ctx, memberId, member.public.version, { ...member.public });
    },
    reissueVisitMember({ id, memberId, expectedVersion, channel }, ctx) {
      const actor = store.authorize(ctx, 'employee');
      const { visit, member } = memberFor(ctx, memberId, id);
      ensure(visible(ctx, visit) && actor.grantId === visit.grantId && actor.grantVersion === visit.grantVersion);
      version(member.public.version, expectedVersion);
      ensure(member.public.state === 'EXPECTED' && !member.arrival && member.intentId, 'CONFLICT');
      eligible(visit, member);
      const prior = delivery(visit, member);
      ensure(prior === 'DELIVERED' || prior === 'FAILED', 'CONFLICT');
      const { decisions: [decision] } = review(visit, [{ guestId: member.public.guestId, channel }]);
      ensure(decision === 'ELIGIBLE' || (decision === 'NEEDS_APPROVAL' && member.approved === true));
      member.channel = channel;
      member.public = { ...member.public, version: expectedVersion + 1, delivery: 'QUEUED' };
      visit.version++;
      queueInvitation(visit, member);
      // The replacement intent becomes visible to delivery only after commit.
      // A later roster read can report its independently observed outcome.
      return store.record(ctx, memberId, member.public.version, { ...member.public, channel });
    },
    listExpectedVisitors({ from, until, visitId, cursor }, ctx) {
      store.authorize(ctx, 'employee', 'tenant-admin', 'reception');
      ensure(Date.parse(from) < Date.parse(until), 'INVALID_INPUT');
      const items = [...visits.values()].filter(v => visible(ctx, v) && (!visitId || v.id === visitId) &&
        Date.parse(v.startsAt) < Date.parse(until) && Date.parse(v.endsAt) > Date.parse(from));
      const { rows, nextCursor } = store.page(ctx, items, cursor, JSON.stringify([from, until, visitId]));
      return { visits: rows.map(v => {
        const group = roster(v);
        return {
          ...schedule(v), groupLabel: v.groupLabel, hostId: v.hostId, version: v.version,
          members: group.map(m => ({
            ...m.public,
            channel: m.channel, delivery: delivery(v, m),
            state: Date.parse(v.endsAt) <= now() && !['REVOKED', 'CHECKED_OUT'].includes(m.public.state)
              ? 'EXPIRED' : m.public.state,
          })),
          totalMembers: group.length, arrivalCount: group.filter(m => m.arrival).length,
        };
      }), nextCursor };
    },
    getVisitorItinerary({ id, memberId }, ctx) {
      const actor = store.authorize(ctx, 'visitor');
      const { visit, member } = memberFor(ctx, memberId, id);
      ensure(actor.principal === member.public.guestId && actor.resource === memberId);
      eligible(visit, member);
      return { ...schedule(visit), memberId, entitlementId: member.entitlementId, version: member.public.version };
    },
    async resolveVisitorScan({ id }, ctx) {
      const target = verifyScan(ctx, await readScan(ctx, id));
      if (target.kind === 'VEHICLE') {
        const { id, version } = target.entry.permit;
        return { target: { kind: target.kind, id, version } };
      }
      const { memberId, version } = target.member.public;
      // Keep the reader's version when this exact arrival overtook another
      // validated scan. The original receipt remains the only possible result.
      const observed = target.validation.version;
      const replay = target.member.arrival?.version === version && observed === version - 1;
      return { target: { kind: target.kind, id: target.visit.id, memberId, version: replay ? observed : version } };
    },
    async checkInVisitor({ id, memberId, validationId, expectedVersion }, ctx) {
      const target = verifyScan(ctx, await readScan(ctx, validationId));
      ensure(target.kind === 'VISITOR' && target.visit.id === id && target.member.public.memberId === memberId);
      const { visit, member, validation } = target;
      if (member.arrival) return store.record(ctx, member.arrival.arrivalId, member.arrival.version, member.arrival);
      version(member.public.version, expectedVersion);
      ensure(!usedScans.has(key(ctx, validation.scanId)), 'CONFLICT');
      const result: Output<'checkInVisitor'> = {
        id, memberId, arrivalId: randomUUID(), state: 'ARRIVED', confirmedAt: iso(now()), version: expectedVersion + 1,
      };
      const event = arrivalEvent(ctx, visit, result);
      const businessKey = createHash('sha256')
        .update(JSON.stringify([visit.id, member.public.guestId, visit.hostId])).digest('hex');
      store.state?.publish(event, businessKey);
      // No await between checking the member and committing its single receipt and outbox event.
      usedScans.add(key(ctx, validation.scanId));
      member.arrival = result;
      member.checkpoint = validation.purpose;
      member.public = { ...member.public, state: 'ARRIVED', version: result.version };
      visit.version++;
      outbox.set(event.id, event);
      return store.record(ctx, result.arrivalId, result.version, result);
    },
    checkOutVisitor({ id, memberId, expectedVersion }, ctx) {
      store.authorize(ctx, 'reception');
      const { visit, member } = memberFor(ctx, memberId, id);
      ensure(visible(ctx, visit));
      version(member.public.version, expectedVersion);
      ensure(['EXPECTED', 'ARRIVED'].includes(member.public.state), 'CONFLICT');
      member.checkedOutAt = iso(now());
      member.public = { ...member.public, version: expectedVersion + 1, state: 'CHECKED_OUT' };
      visit.version++;
      return store.record(ctx, memberId, member.public.version,
        { id, memberId, state: member.public.state, checkedOutAt: member.checkedOutAt, version: member.public.version });
    },
    revokeVisitMember({ id, memberId, expectedVersion }, ctx) {
      store.authorize(ctx, 'employee', 'tenant-admin');
      const { visit, member } = memberFor(ctx, memberId, id);
      ensure(visible(ctx, visit));
      version(member.public.version, expectedVersion);
      ensure(member.public.state !== 'REVOKED', 'CONFLICT');
      member.public = { ...member.public, version: expectedVersion + 1, state: 'REVOKED' };
      visit.version++;
      return store.record(ctx, memberId, member.public.version, { id, memberId, state: 'REVOKED', version: member.public.version });
    },
    async getOutstandingVisitService(input, ctx) {
      const actor = store.authorize(ctx, 'visitor');
      ensure(actor.resource === input.resourceId);
      const { kind, resourceId, expiresAt, version } = await readOutstanding({
        ...scope(ctx), ...input, guestId: actor.principal,
      });
      return { kind, resourceId, expiresAt, version };
    },
    preapproveVehicleVisit(booking, ctx) {
      const actor = store.authorize(ctx, 'employee');
      const { bookingId, endsAt, startsAt, gateId, kind } = booking;
      ensure(store.assigned(actor, gateId));
      ensure(Date.parse(endsAt) > now() && Date.parse(endsAt) > Date.parse(startsAt), 'INVALID_INPUT');
      const host = { ...origin(ctx), resource: gateId };
      checkHost(host);
      ensure(options.verifyBooking, 'UNAVAILABLE');
      ensure(options.verifyBooking({ ...host, ...booking }) === true);
      ensure(!bookingKeys.has(key(ctx, bookingId)), 'CONFLICT');
      const permit: Permit['permit'] = { id: randomUUID(), gateId, kind, startsAt, endsAt, version: 1, state: 'APPROVED' };
      bookingKeys.add(key(ctx, bookingId));
      permits.set(key(ctx, permit.id), { origin: host, booking, permit });
      return store.record(ctx, permit.id, permit.version, permit);
    },
    listVehiclePreapprovals({ cursor }, ctx) {
      store.authorize(ctx, 'employee', 'guard');
      const items = [...permits.values()].filter(p => visible(ctx, p.origin) && p.permit.state === 'APPROVED' &&
        Date.parse(p.permit.endsAt) > now() && options.isHostActive?.({ ...p.origin }) === true).map(p => p.permit);
      const { rows, nextCursor } = store.page(ctx, items, cursor);
      return { permits: rows, nextCursor };
    },
    async admitPreapprovedVehicle({ id, validationId, expectedVersion }, ctx) {
      const target = verifyScan(ctx, await readScan(ctx, validationId));
      ensure(target.kind === 'VEHICLE' && target.entry.permit.id === id);
      version(target.entry.permit.version, expectedVersion);
      const scan = key(ctx, target.validation.scanId);
      ensure(!usedScans.has(scan), 'CONFLICT');
      usedScans.add(scan);
      target.entry.permit = { ...target.entry.permit, state: 'ADMITTED', version: expectedVersion + 1 };
      return store.record(ctx, id, expectedVersion + 1, target.entry.permit);
    },
    revokeVehiclePreapproval({ id, expectedVersion }, ctx) {
      store.authorize(ctx, 'employee');
      const entry = permits.get(key(ctx, id));
      ensure(entry && visible(ctx, entry.origin));
      version(entry.permit.version, expectedVersion);
      ensure(entry.permit.state === 'APPROVED', 'CONFLICT');
      entry.permit = { ...entry.permit, state: 'REVOKED', version: expectedVersion + 1 };
      return store.record(ctx, id, expectedVersion + 1, entry.permit);
    },
  } satisfies Partial<Actions>;

  function confirmArrival(event: unknown) {
    const parsed = envelope.safeParse(event);
    ensure(parsed.success);
    const original = outbox.get(parsed.data.id);
    ensure(original && isDeepStrictEqual(original, parsed.data));
    const { tenantid: tenant, campusid: campus, data, entityversion } = original;
    const { visit, member } = memberFor({ tenant, campus }, data.memberId, data.visitId);
    store.worker('events.consume', visit.resource);
    ensure(member.arrival?.arrivalId === data.arrivalId && member.public.state !== 'REVOKED');
    // The pilot notification consumer accepts reception evidence only.
    ensure(member.checkpoint === 'RECEPTION');
    checkHost(visit);
    return {
      tenant, campus, resource: visit.resource, ...data, version: entityversion,
      checkpoint: member.checkpoint, grantId: visit.grantId, grantVersion: visit.grantVersion,
    };
  }

  // Private integration entry. Events drive cleanup. Synchronous writer checks remain mandatory.
  function consumeIdentityEvent(raw: unknown) {
    const parsed = envelope.safeParse(raw);
    ensure(parsed.success, 'INVALID_INPUT');
    const event = parsed.data;
    ensure(event.source === '/services/' + identity.name && domain.consumes.some(t => t === event.type));
    const payload = identity.emits[event.type as keyof typeof identity.emits].safeParse(event.data);
    ensure(payload.success, 'INVALID_INPUT');
    const data = payload.data;
    ensure(event.subject === ('grantId' in data ? data.grantId : data.employmentId));
    const site = { tenant: event.tenantid, campus: event.campusid };
    const worker = store.worker('events.consume', site.campus);
    ensure(!worker || key(worker) === key(site));
    const eventKey = key(site, event.id);
    const prior = processed.get(eventKey);
    if (prior) {
      ensure(isDeepStrictEqual(prior, event), 'CONFLICT');
      return { duplicate: true };
    }
    ensure(options.revokedGrants, 'UNAVAILABLE');
    const ids = options.revokedGrants({ ...site, ...data, eventId: event.id, version: event.entityversion });
    ensure(ids && ids.length > 0 && ids.every(value => opaqueId.safeParse(value).success));
    if ('grantId' in data) ensure(ids.length === 1 && ids[0] === data.grantId);
    const affected = (host: Host) => key(site) === key(host) && host.hostId === data.principalId && ids.includes(host.grantId);
    for (const grant of ids) revoked.add(key(site, data.principalId, grant));
    for (const visit of visits.values()) {
      if (!affected(visit)) continue;
      for (const m of roster(visit)) {
        if (m.public.state === 'REVOKED') continue;
        m.public = { ...m.public, state: 'REVOKED', version: m.public.version + 1 };
        visit.version++;
      }
    }
    for (const p of permits.values()) {
      if (affected(p.origin) && p.permit.state === 'APPROVED') {
        p.permit = { ...p.permit, state: 'REVOKED', version: p.permit.version + 1 };
      }
    }
    processed.set(eventKey, { ...event, data });
    return { duplicate: false };
  }
  function arrivalOutbox() {
    const actor = store.worker('events.publish');
    return structuredClone([...outbox.values()].filter(event => !actor ||
      visits.get(key(actor, event.data.visitId))?.resource === actor.resource));
  }
  function checkVisitReplay(call: GatewayCall, value: unknown) {
    const actor = store.state?.actor;
    ensure(actor);
    if (call.operation === 'checkInVisitor') {
      const result = domain.operations.checkInVisitor.output.parse(value);
      const { visit, member } = memberFor(actor, result.memberId, result.id);
      ensure(visit.resource === actor.resource && member.arrival?.arrivalId === result.arrivalId);
      eligible(visit, member);
    } else if (call.operation === 'reissueVisitMember') {
      const { id, memberId } = domain.operations.reissueVisitMember.input.parse(call.input);
      const { visit, member } = memberFor(actor, memberId, id);
      ensure(actor.role === 'employee' && actor.principal === visit.hostId && actor.grantId === visit.grantId
        && actor.grantVersion === visit.grantVersion && store.assigned(actor, visit.resource));
      eligible(visit, member);
    } else if (call.operation === 'createVisit' || call.operation === 'approveVisitMember') {
      const id = call.operation === 'createVisit' ? domain.operations.createVisit.output.parse(value).id :
        domain.operations.approveVisitMember.input.parse(call.input).id;
      const visit = visits.get(key(actor, id));
      ensure(visit && store.assigned(actor, visit.resource));
      checkHost(visit);
    } else if (call.operation === 'preapproveVehicleVisit') {
      const permit = domain.operations.preapproveVehicleVisit.output.parse(value);
      const entry = permits.get(key(actor, permit.id));
      ensure(entry && entry.permit.state === 'APPROVED' && store.assigned(actor, entry.origin.resource));
      ensure(now() < Date.parse(permit.endsAt), 'EXPIRED');
      checkHost(entry.origin);
    }
  }
  return {
    handlers, seedDirectEntry, readerTargets, vehiclePresentations, lookupVisitEntitlement, lookupPilotMember,
    lookupOutstandingVisitEntitlement, confirmArrival, consumeIdentityEvent,
    arrivalOutbox, checkVisitReplay,
  };
}
