import { operations, type Authority } from '@rmz/contracts';
import type { VisitorPayment, VisitorPaymentRequest } from '../../../services/payments-and-finance/src/index.ts';
import { atPilot, iso } from '../options/operations/site.ts';
import { visitorGrantId } from '../runtime/grants.ts';
import type { CampusOptions, FixtureContext } from '../runtime/types.ts';
import { outstandingReaders, type PilotOutstanding } from './outstanding.ts';
import { memberScope } from './owners.ts';
import { paymentParkingAccess, visitor } from './parking.ts';
import { guest, liveVisit, readersFor, visitorCurrent, type PilotVisit } from './proof.ts';

function access(authority: Authority, visit: PilotVisit | PilotOutstanding, sessionExpiresAtMs: number) {
  const { visitId, memberId, entitlementId, towerId, grantStartsAtMs, grantEndsAtMs, version, invitationId } = visit;
  return {
    authority, visitId, memberId, towerId, entitlementId, invitationId, grantStartsAtMs, grantEndsAtMs, version,
    sessionActive: true, grantActive: true, sessionExpiresAtMs,
  };
}

function eligibility(visit: PilotVisit) {
  const { eligibilityVersion, eligibilityExpiresAtMs } = visit;
  return { eligibilityVersion, eligibilityExpiresAtMs };
}

export function visitForFood(context: FixtureContext): NonNullable<CampusOptions['food-ordering']['visit']> {
  return async (actor, orderId) => {
    const { visitor: visit, sessionExpiresAtMs, remaining } = context;
    if (!sessionExpiresAtMs || !Number.isSafeInteger(sessionExpiresAtMs) || sessionExpiresAtMs <= Date.now()
      || !context.current(actor)) return null;
    if (remaining) {
      if (visit || remaining.kind !== 'ORDER' || !outstandingReaders(remaining) || !orderId || orderId !== remaining.resourceId
        || !visitor(actor, remaining, orderId) || !actor.permissions.includes(operations.getFoodOrder.permission)) return null;
      // S06 rechecks the exact funded, open pickup while it owns the SQL lock.
      return { ...access(actor, remaining, sessionExpiresAtMs), kind: 'ORDER', resourceId: orderId };
    }
    if (!liveVisit(visit) || !visitor(actor, visit, visit.memberId)
      || !actor.permissions.includes(operations.getOutletMenu.permission)
      || (orderId !== undefined && (!actor.permissions.includes(operations.getFoodOrder.permission)
        || !visit.orderIds?.includes(orderId)))
      || !await visitorCurrent(visit) || !context.current(actor) || sessionExpiresAtMs <= Date.now()) return null;
    return {
      ...access(actor, visit, sessionExpiresAtMs), ...eligibility(visit), kind: 'VISIT',
      services: visit.services, outletIds: visit.outletIds,
    };
  };
}

function matches(request: VisitorPaymentRequest, visit: PilotVisit | PilotOutstanding) {
  return atPilot(request) && request.guestId === (visit.guestId ?? guest) && request.resource === visit.towerId &&
    request.visitId === visit.visitId && request.memberId === visit.memberId && request.entitlementId === visit.entitlementId;
}

function entitlement(visit: PilotVisit) {
  const { guestId: holder, ...member } = memberScope(visit);
  return {
    ...member, holder, kind: 'VISITOR' as const, version: visit.version,
    startsAt: iso(visit.grantStartsAtMs), expiresAt: iso(visit.grantEndsAtMs),
  };
}

export function visitForPayment(context: FixtureContext): VisitorPayment {
  return async (actor, request) => {
    const { visitor: visit, remaining, sessionExpiresAtMs } = context;
    if (!sessionExpiresAtMs || !Number.isSafeInteger(sessionExpiresAtMs) || sessionExpiresAtMs <= Date.now() ||
        !context.current(actor) || !actor.permissions.includes(operations.getPaymentIntent.permission)) return;
    const { resourceId, obligationId } = request;
    if (remaining) {
      if (visit || request.sourceType !== 'PARKING' || remaining.kind !== 'PARKING_PAYMENT' ||
          !matches(request, remaining) || !paymentParkingAccess(context, actor, resourceId)) return;
      const owner = await outstandingReaders(remaining)?.parkingOwner(remaining, resourceId, request.obligationId);
      if (!owner || !context.current(actor) || !outstandingReaders(remaining) || owner.version !== remaining.version) return;
      return {
        grant: { ...access(actor, remaining, sessionExpiresAtMs), kind: 'PARKING_PAYMENT', resourceId, obligationId },
        entitlement: { ...remaining, kind: 'PARKING_PAYMENT' }, owner,
      };
    }

    if (!liveVisit(visit) || !matches(request, visit) || !await visitorCurrent(visit)) return;
    const readers = readersFor(visit);
    if (!readers) return;
    const base = { ...access(actor, visit, sessionExpiresAtMs), ...eligibility(visit) };
    if (request.sourceType === 'FOOD') {
      if (!visitor(actor, visit, visit.memberId) || !visit.services.includes('FOOD_PAYMENT')
        || !visit.orderIds?.includes(resourceId)) return;
      const owner = await readers.orderOwner(actor, resourceId, request.purpose);
      if (!owner || !await visitorCurrent(visit) || !context.current(actor)) return;
      return {
        grant: { ...base, kind: 'VISIT', services: visit.services, outletIds: visit.outletIds },
        entitlement: entitlement(visit), owner,
      };
    }
    if (!paymentParkingAccess(context, actor, resourceId) || !visit.parkingPayer ||
        visit.parkingPayer.obligationId !== obligationId) return;
    const owner = await readers.parkingOwner(visit, resourceId, request.obligationId);
    if (!owner || owner.version !== actor.grantVersion || !await visitorCurrent(visit) || !context.current(actor)) return;
    return {
      grant: {
        ...base, kind: 'VISIT_PARKING_PAYMENT', services: ['PARKING_PAYMENT'], resourceId, obligationId,
        parkingVersion: owner.version, parentGrantId: visitorGrantId(visit),
      },
      entitlement: entitlement(visit), owner,
    };
  };
}
