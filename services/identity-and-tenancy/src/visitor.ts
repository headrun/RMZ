import { operations as op } from '@rmz/contracts';
import { id, instant } from '@rmz/contracts/core';
import type { GrantRecord } from '@rmz/auth-rbac';
import type { Grant } from './authority.ts';
import type { Site } from './state.ts';
import {
  eligibleServices, remainingActions, type Membership, type OutstandingKind, type VisitorEligibility, type VisitorService,
} from './visitor-services.ts';

export type VisitorAssignment = Readonly<Membership & { towerId: string } &
  ({ kind: 'VISIT'; services?: readonly VisitorService[] } | { kind: 'CLAIM'; claimId: string } |
   { kind: Exclude<OutstandingKind, 'CLAIM'>; resourceId: string })>;
export type Visitor = Site & { uid: string; invitationId: string; assignment?: VisitorAssignment };
export type VisitorEvidence = Site & Membership & { resource: string; expiresAt: string; version: number } & (
  | { kind: 'VISITOR'; holder: string; startsAt: string; eligibility?: VisitorEligibility }
  | { kind: OutstandingKind; guestId: string; resourceId: string; openedAt: string; checkedOutAt: string }
);
export type VisitorActive = (scope: Readonly<Visitor>) => VisitorEvidence | boolean | undefined;
export type VisitorGrant = GrantRecord & Membership & {
  invitationId: string; towerId: string; kind: 'VISIT' | 'VISIT_TOWER' | 'CLAIM_TOWER' | 'VISIT_PARKING_PAYMENT' | OutstandingKind;
  version: number; claimId?: string; parentGrantId?: string; resourceId?: string;
  services?: readonly VisitorService[]; outletIds?: readonly string[]; eligibilityVersion?: number;
  eligibilityExpiresAtMs?: number; parkingVersion?: number; obligationId?: string;
};
// Narrow only a private writer or onSession result. The metadata is never
// accepted as a substitute for fresh grant verification.
export function isVisitorGrant(record: GrantRecord | null | undefined): record is VisitorGrant {
  return record?.authority.role === 'visitor' && 'invitationId' in record && 'kind' in record &&
    'version' in record && 'memberId' in record && 'visitId' in record && 'entitlementId' in record && 'towerId' in record;
}
export type VisitSession = {
  assignment: VisitorAssignment; until: number; memberVersion?: number; claimStamp?: string; serviceStamp?: string;
  parkingGrantId?: string;
};
export type VisitIndex = Site & {
  uid: string; baseGrantId: string; parentGrantId: string; grantId: string; revoked: boolean;
  version?: number; parkingStamp?: string;
};

const memberActions = [
  op.getVisitorItinerary.permission, op.issueCampusCredential.permission, op.listCampusAlerts.permission,
  op.createIncident.permission, op.getIncident.permission, op.getAccessOperationStatus.permission,
  op.updateIncidentLocation.permission,
];
const towerActions = [
  op.listWayfindingLocations.permission, op.getIndoorRoute.permission, op.reportWorkplaceItem.permission,
  op.createItemClaim.permission, op.getItemClaim.permission, op.getWorkplaceOperation.permission,
];

export function validAssignment(assignment: VisitorAssignment) {
  if (!assignment || ![assignment.visitId, assignment.memberId, assignment.entitlementId, assignment.towerId]
    .every(value => id.safeParse(value).success) || assignment.memberId === assignment.towerId) return false;
  if (assignment.kind === 'VISIT') return true;
  const resource = assignment.kind === 'CLAIM' ? assignment.claimId : assignment.resourceId;
  return ['ORDER', 'PARKING_PAYMENT', 'RETURN', 'CLAIM'].includes(assignment.kind) &&
    id.safeParse(resource).success && resource !== assignment.towerId && resource !== assignment.memberId;
}

type Projection = { grant: Grant; record: VisitorGrant };

// The projection comes from the authenticated Visitors worker under the
// original tower. No identifiers or permissions are selected by the browser.
export function visitorGrants(source: VisitorActive | undefined, index: Map<string, VisitIndex>,
  denied: Set<string>, digest: (input: string) => string, clock: () => number) {
  return (grant: Grant, root: GrantRecord, visit: VisitSession, invitationId: string, issue: boolean): Projection[] => {
    const { principal: uid, tenant, campus } = root.authority;
    const { assignment } = visit;
    const { towerId, memberId, visitId, entitlementId } = assignment;
    const now = clock();
    if (grant.resourceId !== memberId || grant.shiftId || now >= visit.until ||
      towerId === campus || towerId === tenant || towerId === 'identity-vault' || towerId === 'bootstrap') return [];
    const subject = [tenant, campus, uid, visitId, memberId, entitlementId];
    const closed = digest(JSON.stringify(['closed', ...subject]));
    const key = digest(JSON.stringify(['invitation', ...subject, invitationId]));
    if (denied.has(key) || (assignment.kind === 'VISIT' && denied.has(closed))) return [];
    // Any failed live check retires the invitation. An older snapshot or
    // subsequent worker recovery must never resurrect a previous session.
    function retire(): Projection[] {
      denied.add(key);
      return [];
    }
    let result: ReturnType<VisitorActive>;
    try {
      result = source?.(Object.freeze({ tenant, campus, uid, invitationId, assignment: Object.freeze(structuredClone(assignment)) }));
    } catch {
      return retire();
    }
    if (!result || result === true || result.tenant !== tenant || result.campus !== campus ||
      result.visitId !== visitId || result.memberId !== memberId || result.entitlementId !== entitlementId ||
      result.resource !== towerId || !Number.isSafeInteger(result.version) || result.version < 1 ||
      !instant.safeParse(result.expiresAt).success) return retire();
    const { version } = result;
    const endsAt = Math.min(grant.endsAt, visit.until, Date.parse(result.expiresAt));
    if (endsAt <= now) return retire();
    let startsAt: number;
    let remaining: string | undefined;
    let services: ReturnType<typeof eligibleServices>;
    if (assignment.kind === 'VISIT') {
      if (result.kind !== 'VISITOR' || result.holder !== uid || !instant.safeParse(result.startsAt).success ||
        (visit.memberVersion !== undefined && result.version < visit.memberVersion)) return retire();
      startsAt = Math.max(grant.startsAt, Date.parse(result.startsAt));
      if (now < startsAt) return retire();
      visit.memberVersion = result.version;
      if (assignment.services) {
        const serviceKey = digest(JSON.stringify(['services', key]));
        if (!denied.has(serviceKey)) {
          const eligible = eligibleServices({ tenant, campus, guestId: uid, towerId, visitId, memberId, entitlementId },
            assignment.services, result.eligibility, now);
          const stamp = eligible && digest(JSON.stringify(eligible.info));
          if (stamp && ((!visit.serviceStamp && issue) || stamp === visit.serviceStamp)) {
            visit.serviceStamp = stamp;
            services = eligible;
          } else {
            // A service withdrawal cannot cancel entry or be undone by an
            // old projection. A new invitation is required to add services.
            denied.add(serviceKey);
          }
        }
      }
    } else {
      remaining = assignment.kind === 'CLAIM' ? assignment.claimId : assignment.resourceId;
      if ([tenant, campus, 'identity-vault', 'bootstrap'].includes(remaining) ||
        result.kind !== assignment.kind || result.guestId !== uid || result.resourceId !== remaining ||
        !instant.safeParse(result.checkedOutAt).success || !instant.safeParse(result.openedAt).success ||
        Date.parse(result.openedAt) > Date.parse(result.checkedOutAt) || Date.parse(result.checkedOutAt) > now) return retire();
      const stamp = digest(JSON.stringify([result.version, result.openedAt, result.checkedOutAt, result.expiresAt]));
      if (visit.claimStamp && visit.claimStamp !== stamp) return retire();
      visit.claimStamp = stamp;
      startsAt = Math.max(grant.startsAt, Date.parse(result.checkedOutAt));
      // End the member's previous visit even if an older active projection reappears.
      denied.add(closed);
    }
    visit.until = endsAt;
    const baseGrantId = grant.grantId;
    const makeId = (purpose: string) => 'guest-' + digest(JSON.stringify([key, baseGrantId, purpose, towerId, remaining]));
    const parentId = remaining ? makeId(assignment.kind.toLowerCase()) : baseGrantId;
    function bound(grantId: string, parentGrantId: string) {
      const old = index.get(grantId);
      if (old) return !old.revoked && old.uid === uid && old.baseGrantId === baseGrantId && old.parentGrantId === parentGrantId;
      if (!issue) return false;
      index.set(grantId, { tenant, campus, uid, grantId, baseGrantId, parentGrantId, revoked: false });
      return true;
    }
    if (remaining && !bound(parentId, baseGrantId)) return [];
    function project(kind: VisitorGrant['kind'], grantId: string, resource: string, permissions: string[], parentGrantId?: string): Projection {
      const authority = { ...root.authority, grantId, resource, permissions };
      return {
        grant: { ...grant, grantId, resourceId: resource, permissions, startsAt, endsAt },
        record: { ...root, authority, kind, visitId, memberId, entitlementId, invitationId, towerId, version,
          grantStartsAtMs: startsAt, grantEndsAtMs: endsAt, sessionExpiresAtMs: Math.min(root.sessionExpiresAtMs, endsAt),
          ...(kind === 'VISIT' && services ? services.info : {}),
          ...(assignment.kind === 'CLAIM' ? { claimId: remaining } : remaining ? { resourceId: remaining } : {}),
          ...(parentGrantId ? { parentGrantId } : {}) },
      };
    }
    const bindings = [assignment.kind === 'VISIT'
      ? project('VISIT', parentId, memberId, [...root.authority.permissions, ...memberActions, ...(services?.permissions ?? [])])
      : project(assignment.kind, parentId, remaining!, remainingActions(assignment.kind))];
    if (assignment.kind !== 'VISIT' && assignment.kind !== 'CLAIM') return bindings;
    const towerGrant = makeId('tower');
    if (bound(towerGrant, parentId)) bindings.push(assignment.kind === 'CLAIM'
      ? project('CLAIM_TOWER', towerGrant, towerId, [op.getItemClaim.permission], parentId)
      : project('VISIT_TOWER', towerGrant, towerId, [...towerActions], parentId));
    // A parking obligation is recorded under the ticket ID in Payments.
    // Re-read the exact owner revision on every use. Missing or stale evidence
    // retires that revision without revoking the member's visit.
    const parking = services?.parking;
    const payerId = parking && makeId('parking-' + parking.resourceId);
    const stamp = parking && digest(JSON.stringify(parking));
    const previous = visit.parkingGrantId && index.get(visit.parkingGrantId);
    if (previous && (previous.grantId !== payerId || previous.parkingStamp !== stamp)) delete previous.parkingStamp;
    if (!payerId || !parking || !services || !bound(payerId, parentId)) return bindings;
    const row = index.get(payerId)!;
    const { resourceId, parkingVersion, obligationId } = parking;
    if (issue && parkingVersion > (row.version ?? 0)) {
      row.version = parkingVersion;
      row.parkingStamp = stamp;
    }
    if (row.version !== parkingVersion || row.parkingStamp !== stamp) return bindings;
    visit.parkingGrantId = payerId;
    const child = project('VISIT_PARKING_PAYMENT', payerId, resourceId, parking.permissions, parentId);
    child.grant.startsAt = Math.max(startsAt, parking.startsAt);
    child.grant.endsAt = Math.min(endsAt, parking.endsAt);
    const { eligibilityExpiresAtMs, eligibilityVersion } = services.info;
    child.record = {
      ...child.record, authority: { ...child.record.authority, grantVersion: parkingVersion },
      resourceId, parkingVersion, obligationId, eligibilityExpiresAtMs, eligibilityVersion, services: ['PARKING_PAYMENT'],
      grantStartsAtMs: child.grant.startsAt, grantEndsAtMs: child.grant.endsAt,
      sessionExpiresAtMs: Math.min(child.record.sessionExpiresAtMs, child.grant.endsAt),
    };
    bindings.push(child);
    return bindings;
  };
}
