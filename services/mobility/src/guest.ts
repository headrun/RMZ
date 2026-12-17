import { authority, id, instant, revision, type Authority } from '@rmz/contracts/core';
import { ServiceError, type DurableContext } from '@rmz/service-runtime';
import type { Options, Parking, Scope, Store } from './model.ts';

type Member = Scope & { visitId: string; memberId: string; entitlementId: string };
type Binding = Member & { guestId: string; resourceId: string };
type Stamp = { version: number; expiresAt: string };
export type ActiveVisit = Member & Stamp & { kind: 'VISITOR'; holder: string; startsAt: string };
type OutstandingKind = 'RETURN' | 'PARKING_PAYMENT' | 'ORDER' | 'CLAIM';
type Outstanding = Binding & Stamp & { kind: OutstandingKind; checkedOutAt: string; openedAt: string };
export type VisitorAccess = ActiveVisit | Outstanding;
export type OutstandingParkingQuery = Omit<Binding, 'visitId'> & {
  id: string; kind: OutstandingKind; checkedOutAt: string;
};
export type ParkingFundingQuery = Binding & { obligationId: string };
export type ActiveParkingQuery = Binding;

const activePermission = 'mobility.resolveActiveParking';
const outstandingPermission = 'mobility.resolveOutstandingParking';
const fundingPermission = 'mobility.resolveParkingFunding';
export function proofReader(actor: Authority, permission: string) {
  return !actor.shiftId && actor.permissions.includes(permission) &&
    ((permission === activePermission && actor.role === 'identity-and-tenancy') ||
     (permission === outstandingPermission && actor.role === 'visitors-and-parcels') ||
     (permission === fundingPermission && actor.role === 'payments-and-finance'));
}

function ensure(condition: unknown): asserts condition {
  if (!condition) throw new ServiceError('FORBIDDEN');
}

function validStamp(record: Member & Stamp, now: number) {
  return [record.tenant, record.campus, record.resource, record.visitId, record.memberId, record.entitlementId]
    .every(value => id.safeParse(value).success) && record.memberId !== record.resource &&
    revision.safeParse(record.version).success && record.version > 0 &&
    instant.safeParse(record.expiresAt).success && now < Date.parse(record.expiresAt);
}

function active(visit: ActiveVisit, holder: string, now: number) {
  return visit.kind === 'VISITOR' && visit.holder === holder && id.safeParse(holder).success &&
    validStamp(visit, now) && instant.safeParse(visit.startsAt).success && Date.parse(visit.startsAt) <= now;
}

// Capture only the verified S05 fields. Neither the plate nor the owner alone
// distinguishes separate visits by the same person.
export function bindVisit(ticket: Parking, scope: Scope, visit?: ActiveVisit) {
  if (ticket.view.payer === 'EMPLOYEE') return;
  ensure(visit && visit.tenant === scope.tenant && visit.campus === scope.campus &&
    visit.resource === scope.resource && active(visit, ticket.vehicle.owner, Date.parse(ticket.view.enteredAt)));
  const { kind, holder, memberId, visitId, entitlementId, version, startsAt, expiresAt } = visit;
  ticket.visit = { ...scope, kind, holder, memberId, visitId, entitlementId, version, startsAt, expiresAt };
}

// Resolve only a writer-verified grant. The original actor (and its member or
// parking resource) remains the authority for the runtime receipt and audit.
export function visitorAccess(options: Options, actor: Authority, now: number) {
  const visit = options.visitorAccess?.(structuredClone(actor));
  ensure(visit && actor.role === 'visitor' && !actor.shiftId && actor.tenant === visit.tenant &&
    actor.campus === visit.campus && validStamp(visit, now));
  if (visit.kind === 'VISITOR') {
    ensure(actor.resource === visit.memberId && active(visit, actor.principal, now));
  } else {
    ensure((visit.kind === 'PARKING_PAYMENT' || visit.kind === 'RETURN') &&
      actor.resource === visit.resourceId && visit.guestId === actor.principal &&
      instant.safeParse(visit.checkedOutAt).success && instant.safeParse(visit.openedAt).success &&
      Date.parse(visit.openedAt) <= Date.parse(visit.checkedOutAt) && Date.parse(visit.checkedOutAt) <= now);
  }
  return visit;
}

function original(ticket: Parking, request: Member, guest: string, now: number) {
  const { visit, vehicle, view } = ticket;
  return visit && view.payer !== 'EMPLOYEE' && vehicle.owner === guest &&
    visit.tenant === request.tenant && visit.campus === request.campus && visit.resource === request.resource &&
    visit.memberId === request.memberId && visit.entitlementId === request.entitlementId &&
    visit.visitId === request.visitId && active(visit, guest, now) &&
    Date.parse(visit.startsAt) <= Date.parse(view.enteredAt) && Date.parse(view.enteredAt) <= now;
}

function payment(ticket: Parking) {
  const { settlement, payer, state } = ticket.view;
  if (payer !== 'VISITOR' || state === 'PARKED' || !ticket.paymentOpenedAt ||
    !(settlement.state === 'PENDING' || settlement.state === 'UNPAID' ||
      settlement.state === 'REQUESTED' || settlement.state === 'ESCALATED') || settlement.cashPaise <= 0) return;
  const { feePaise, benefitPaise, cashPaise, obligationId } = settlement;
  return { payer, state: settlement.state, feePaise, benefitPaise, cashPaise, obligationId,
    openedAt: ticket.paymentOpenedAt } as const;
}

function pending(ticket: Parking, kind: OutstandingKind, now: number) {
  const { view, valet, visit } = ticket;
  if (!visit) return;
  let openedAt: string | undefined;
  let expiresAt = visit.expiresAt;
  if (kind === 'RETURN' && view.state === 'PARKED' && valet && view.service.mode === 'VALET' &&
    view.service.custody.state === 'REQUESTED') {
    openedAt = valet.requestedAt;
    if (valet.expires < Date.parse(expiresAt)) expiresAt = new Date(valet.expires).toISOString();
  } else if (kind === 'PARKING_PAYMENT') {
    openedAt = payment(ticket)?.openedAt;
  }
  if (!openedAt || !instant.safeParse(openedAt).success || Date.parse(openedAt) < Date.parse(view.enteredAt) ||
    Date.parse(openedAt) > now || now >= Date.parse(expiresAt)) return;
  return { openedAt, expiresAt, version: view.version };
}

export function guestOwns(ticket: Parking, visit: VisitorAccess, now: number) {
  const guest = visit.kind === 'VISITOR' ? visit.holder : visit.guestId;
  if (!original(ticket, visit, guest, now)) return false;
  if (visit.kind === 'VISITOR') return visit.version >= ticket.visit!.version;
  const proof = pending(ticket, visit.kind, now);
  return !!proof && ticket.view.id === visit.resourceId && proof.openedAt === visit.openedAt &&
    proof.expiresAt === visit.expiresAt && proof.version === visit.version;
}

export function guestSite(store: Store, actor: Authority, operation: string, target?: string) {
  const visit = visitorAccess(store.options, actor, store.now());
  if (visit.kind !== 'VISITOR') ensure(target === visit.resourceId &&
    (operation === 'getParkingSession' || (operation === 'getValetPin' && visit.kind === 'RETURN')));
  const site = store.facility(visit);
  if (operation === 'getParkingSession' || operation === 'requestValetReturn' || operation === 'getValetPin') {
    const ticket = target && site.parking.get(target);
    ensure(ticket && guestOwns(ticket, visit, store.now()));
  } else ensure(operation === 'listParkingSessions' || operation === 'getMobilityOperation');
  return site;
}

export function guestProofs(store: Store, state?: DurableContext) {
  function session(request: Binding, permission: string, worker?: Authority) {
    const actor = state?.actor ?? worker;
    ensure(actor && authority.safeParse(actor).success && proofReader(actor, permission) &&
      actor.tenant === request.tenant && actor.campus === request.campus && actor.resource === request.resource);
    if (state) ensure(!worker && state.permission === permission);
    else ensure(store.options.current?.(actor, permission.slice('mobility.'.length), request.resourceId));
    const ticket = store.facility(actor).parking.get(request.resourceId);
    ensure(ticket && ticket.view.id === request.resourceId && original(ticket, request, request.guestId, store.now()));
    return ticket;
  }
  function live(expiresAt: string) {
    state?.beforeCommit(async () => ensure(store.now() < Date.parse(expiresAt)));
  }
  return {
    resolveActiveParking(request: ActiveParkingQuery, worker?: Authority) {
      const { visitId, tenant, campus, resource, guestId, memberId, entitlementId, resourceId } = request;
      const ticket = session(request, activePermission, worker);
      const proof = pending(ticket, 'PARKING_PAYMENT', store.now());
      ensure(proof);
      live(proof.expiresAt);
      return { tenant, campus, resource, guestId, memberId, entitlementId, resourceId, visitId,
        ...proof, obligationId: ticket.view.settlement.obligationId };
    },
    resolveOutstandingParking(request: OutstandingParkingQuery, worker?: Authority) {
      const { id, kind, checkedOutAt, tenant, campus, resource, guestId, memberId, entitlementId, resourceId } = request;
      const binding = { tenant, campus, resource, guestId, memberId, entitlementId, resourceId };
      const ticket = session({ ...binding, visitId: id }, outstandingPermission, worker);
      const proof = pending(ticket, kind, store.now());
      ensure(proof && instant.safeParse(checkedOutAt).success &&
        Date.parse(proof.openedAt) <= Date.parse(checkedOutAt) && Date.parse(checkedOutAt) <= store.now());
      live(proof.expiresAt);
      return { ...binding, id, kind, checkedOutAt, ...proof, open: true as const };
    },
    resolveParkingFunding(request: ParkingFundingQuery, worker?: Authority) {
      const { visitId, tenant, campus, resource, guestId, memberId, entitlementId, resourceId } = request;
      const ticket = session(request, fundingPermission, worker);
      const proof = pending(ticket, 'PARKING_PAYMENT', store.now());
      const amounts = payment(ticket);
      ensure(proof && amounts && amounts.obligationId === request.obligationId);
      live(proof.expiresAt);
      return { tenant, campus, resource, guestId, memberId, entitlementId, resourceId, visitId, ...proof, ...amounts };
    },
  };
}
