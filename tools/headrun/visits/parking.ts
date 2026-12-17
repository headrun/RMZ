import { operations, type Authority } from '@rmz/contracts';
import type { ActiveVisit } from '../../../services/mobility/src/index.ts';
import { atPilot, iso } from '../options/operations/site.ts';
import type { CampusOptions, FixtureContext } from '../runtime/types.ts';
import { outstandingReaders } from './outstanding.ts';
import { parking, parkingScope } from './owners.ts';
import { guest, liveVisit } from './proof.ts';

export function visitor(actor: Authority, visit: { version: number; guestId?: string }, resource: string) {
  return atPilot(actor) && actor.role === 'visitor' && actor.principal === (visit.guestId ?? guest) && actor.shiftId === undefined
    && actor.resource === resource && actor.grantVersion === visit.version;
}

// S04 resolves the synthetic observation as a staff action. The request host
// attaches the active member after checking the staff session and duty.
export function visitForParkingEntry(context: FixtureContext): ActiveVisit | undefined {
  const visit = context.visitor;
  if (!liveVisit(visit) || context.remaining || !visit.services.includes('PARKING')) return;
  return {
    ...parkingScope(visit), kind: 'VISITOR', version: visit.version,
    startsAt: iso(visit.grantStartsAtMs), expiresAt: iso(visit.grantEndsAtMs),
  };
}

export function visitForParking(context: FixtureContext): NonNullable<CampusOptions['mobility']['visitorAccess']> {
  return actor => {
    const { visitor: visit, remaining } = context;
    if (!context.current(actor) || !actor.permissions.includes(operations.getParkingSession.permission)) return;
    if (remaining) {
      if (visit || (remaining.kind !== 'PARKING_PAYMENT' && remaining.kind !== 'RETURN') ||
          !outstandingReaders(remaining) || !visitor(actor, remaining, remaining.resourceId)) return;
      const { tenant, campus, visitId, memberId, entitlementId, guestId, resourceId, kind, version,
        checkedOutAt, openedAt, expiresAt } = remaining;
      return { tenant, campus, resource: parking, visitId, memberId, entitlementId, guestId, resourceId,
        kind, version, checkedOutAt, openedAt, expiresAt };
    }
    if (liveVisit(visit) && visitor(actor, visit, visit.memberId)) return visitForParkingEntry(context);
  };
}

export function paymentParkingAccess(context: FixtureContext, actor: Authority, id: string) {
  const { visitor: visit, remaining } = context;
  if (!context.current(actor) || !actor.permissions.includes(operations.getPaymentIntent.permission)) return;
  if (remaining) {
    if (!visit && remaining.kind === 'PARKING_PAYMENT' && id === remaining.resourceId &&
        outstandingReaders(remaining) && visitor(actor, remaining, id)) return parkingScope(remaining);
    return;
  }
  if (!liveVisit(visit) || !visit.services.includes('PARKING_PAYMENT') || !visit.parkingPayer ||
      visit.parkingId !== id || visit.parkingPayer.resourceId !== id ||
      !visitor(actor, { guestId: visit.guestId, version: visit.parkingPayer.parkingVersion }, id)) return;
  return parkingScope(visit);
}
