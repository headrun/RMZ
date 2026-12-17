import { isDeepStrictEqual } from 'node:util';
import { operations } from '@rmz/contracts';
import { iso, site } from '../options/operations/site.ts';
import type { CampusOptions, FixtureContext } from '../runtime/types.ts';
import { outstandingReaders, type PilotOutstanding } from './outstanding.ts';
import { visitor } from './parking.ts';
import { guest, liveReception, liveVisit, receiptVersion, visitEpoch, visitorCurrent, type PilotVisit, type ReceptionVisit } from './proof.ts';

export { prepareGuestLink, validateGuestLink, type GuestLinkAssignment, type GuestSessionReader } from './binding.ts';
export { visitForFood, visitForPayment } from './commerce.ts';
export { seedOperations, refreshVisitor, visitorCurrent, readParkingGuest, receptionCurrent, receptionVisits,
  type PilotVisit, type ReceptionVisit } from './proof.ts';
export { visitForParking, visitForParkingEntry, paymentParkingAccess } from './parking.ts';
export { visitorServices, outstandingCurrent, type PilotOutstanding } from './outstanding.ts';

function entitlement(visit: ReceptionVisit) {
  const guestEpoch = visitEpoch(visit);
  return {
    ...site, holder: visit.guestId ?? guest, kind: 'VISITOR' as const, memberId: visit.memberId,
    entitlementId: visit.entitlementId, version: visit.version, expiresAt: iso(visit.grantEndsAtMs),
    ...(guestEpoch && { guestEpoch }),
  };
}

// Access must not acquire S05's transaction lock during a reception check-in.
// The request host refreshes the projection before S03 or S05 starts. S05
// independently checks membership, state and host at the point of check-in.
export function visitorAdapters(visit?: PilotVisit, roster?: readonly ReceptionVisit[]):
Pick<CampusOptions['access-and-safety'], 'entitlement' | 'eligible'> {
  return {
    entitlement(actor) {
      if (liveVisit(visit) && visitor(actor, visit, visit.memberId)) return entitlement(visit);
    },
    eligible(subject, reader) {
      const matches = (row: ReceptionVisit) => {
        const expected = entitlement(row);
        if (isDeepStrictEqual(subject, expected)) return true;
        // A checked-in member can present the same, still-live entitlement at
        // reception for the original receipt. S05 independently checks that
        // arrival and rejects revocation, checkout and cross-member replay.
        const version = reader?.purpose === 'RECEPTION' && receiptVersion(row);
        return !!version && isDeepStrictEqual(subject, { ...expected, version });
      };
      const gate = process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1' &&
        reader?.purpose === 'GATE' && reader.readerId === 'gate-a' && reader.status === 'LIVE';
      if (reader && reader.status === 'LIVE' && roster?.some(row =>
          (gate || reader.purpose === 'RECEPTION' && reader.readerId === row.towerId) &&
          matches(row) && liveReception(row))) return true;
      return liveVisit(visit) && matches(visit)
        && (!reader || gate || (reader.status === 'LIVE' && reader.purpose === 'RECEPTION' && reader.readerId === visit.towerId));
    },
  };
}

export function visitorClaimAccess(
  visit: PilotVisit | undefined, current: FixtureContext['current'], remaining?: PilotOutstanding,
): CampusOptions['workplace-services']['visitorAccess'] {
  return async actor => {
    if (remaining) {
      if (visit || remaining.kind !== 'CLAIM' || !outstandingReaders(remaining) || !current(actor)
        || !visitor(actor, remaining, remaining.towerId) || actor.permissions.length !== 1
        || !actor.permissions.includes(operations.getItemClaim.permission)) return;
      // S10 compares the original filing, version, custody and claim state in its own transaction.
      return {
        kind: 'CLAIM', id: remaining.visitId, memberId: remaining.memberId, guestId: remaining.guestId,
        entitlementId: remaining.entitlementId, claimId: remaining.resourceId,
        version: remaining.version, expiresAt: remaining.expiresAt,
      };
    }
    if (!liveVisit(visit) || !visitor(actor, visit, visit.towerId) || !current(actor)
      || !await visitorCurrent(visit) || !current(actor)) return;
    return {
      id: visit.visitId, memberId: visit.memberId, guestId: visit.guestId ?? guest, entitlementId: visit.entitlementId,
      kind: 'ACTIVE', expiresAt: iso(visit.grantEndsAtMs),
    };
  };
}

export function visitorMatchedItem(
  visit: PilotVisit | undefined, current: FixtureContext['current'],
): CampusOptions['workplace-services']['matchedItem'] {
  return (actor, itemId) => liveVisit(visit) && visitor(actor, visit, visit.towerId) && current(actor)
    && actor.permissions.includes(operations.createItemClaim.permission)
    && !!visit.matchedItemId && itemId === visit.matchedItemId;
}
