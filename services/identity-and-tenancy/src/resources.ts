import { operations as op, type Authority } from '@rmz/contracts';
import { id } from '@rmz/contracts/core';
import type { GrantRecord } from '@rmz/auth-rbac';
import type { Grant } from './authority.ts';
import type { Site } from './state.ts';

// Positive lists mirror Employee SDK actions. A resource never acquires the
// Identity, access, staff or administrative powers of another binding.
const ownDevice = [
  op.bindNotificationDevice.permission, op.getNotificationBinding.permission,
  op.resolveNotificationHint.permission, op.revokeNotificationDevice.permission,
] as const;
export const employeeAccessPermissions = [
  op.issueCampusCredential.permission, op.listMyCampusEntries.permission, op.createIncident.permission,
  op.getIncident.permission, op.updateIncidentLocation.permission, op.listIncidentAlerts.permission,
  op.getAccessOperationStatus.permission, op.listCampusAlerts.permission,
] as const;
const permissions = {
  EMPLOYMENT: [
    ...employeeAccessPermissions,
    op.getHome.permission, op.listRetailListings.permission, op.listActiveOffers.permission,
    op.getPublication.permission, op.submitSurveyResponse.permission, op.submitRating.permission, op.getContentOperation.permission,
    op.listCampusEvents.permission, op.registerForEvent.permission, op.getEventRegistration.permission,
    op.listMyEventRegistrations.permission, op.cancelEventRegistration.permission, op.getEventOperation.permission,
  ],
  // The notification service independently checks the bound recipient, app,
  // device registration and generation. A host invitation uses the tower grant.
  RECIPIENT: ownDevice,
  MOBILITY: [
    op.listParkingSessions.permission, op.getParkingSession.permission, op.requestValetReturn.permission,
    op.listMobilityVehicles.permission, op.listEvSlots.permission, op.reserveEvSlot.permission,
    op.listEvReservations.permission, op.getEvReservation.permission, op.confirmEvReservation.permission,
    op.cancelEvReservation.permission, op.getMobilityOperation.permission,
  ],
  GATE: [
    op.preapproveVehicleVisit.permission, op.listVehiclePreapprovals.permission,
    op.revokeVehiclePreapproval.permission, op.getVisitorOperationStatus.permission,
  ],
  DESK: [
    op.listParcels.permission, op.decideParcelRelease.permission,
    op.requestParcelPickupCode.permission, op.getVisitorOperationStatus.permission,
  ],
  CAMPUS: [op.listShuttleTimetables.permission],
  OUTLET: [
    op.listCampusOutlets.permission, op.getOutletMenu.permission, op.quoteFoodCart.permission,
    op.placeFoodOrder.permission, op.getFoodOrder.permission, op.listMyFoodOrders.permission,
    op.getFoodPickupCode.permission, op.getFoodOperation.permission,
  ],
  TOWER: [
    ...ownDevice,
    op.listWayfindingLocations.permission, op.listDeliveryDestinations.permission, op.getIndoorRoute.permission,
    op.listServiceRequests.permission, op.getServiceRequest.permission, op.createServiceRequest.permission,
    op.listWorkplaceItems.permission, op.reportWorkplaceItem.permission,
    op.listItemClaims.permission, op.getItemClaim.permission, op.createItemClaim.permission,
    op.listHelpCases.permission, op.getHelpHistory.permission, op.openHelpCase.permission,
    op.replyToHelpCase.permission, op.getWorkplaceOperation.permission,
    op.reviewVisitRoster.permission, op.createVisit.permission, op.listExpectedVisitors.permission,
    op.revokeVisitMember.permission, op.getVisitorOperationStatus.permission,
    op.listBookingSlots.permission, op.getBookingSlot.permission, op.createBookingHold.permission,
    op.getBooking.permission, op.listMyBookings.permission, op.confirmBooking.permission, op.cancelBooking.permission,
  ],
  PAYER: [
    op.getPaymentBenefits.permission, op.createPaymentIntent.permission, op.getPaymentIntent.permission,
    op.getPaymentMethods.permission, op.startPaymentAttempt.permission, op.getFinanceOperation.permission,
    op.listMyPaymentActivity.permission, op.getRefund.permission,
  ],
  ORDER: [op.getDeliveryProgress.permission],
} as const;

type Kind = keyof typeof permissions;
export type Employment = Readonly<Site & { principal: string; employmentId: string }>;
type Selection = {
  [K in Kind]: { kind: K; permissions: readonly (typeof permissions[K])[number][] }
}[Kind];
export type EmployeeResourceEntitlement = Readonly<Employment & Selection & {
  entitlementId: string; version: number; resourceId: string; active: boolean;
  minimumLevel: 1 | 2 | 3; startsAt: number; endsAt: number;
}>;
export type EmployeeResourceSource = (scope: Employment) => readonly EmployeeResourceEntitlement[];
export type EmployeeResourceGrant = GrantRecord & {
  parentGrantId: string; employmentId: string; kind: Kind;
};
export type ResourceIndex = Employment & {
  grantId: string; parentGrantId: string; version: number; fingerprint: string; revoked: boolean; suspended?: boolean;
};

function matches(row: EmployeeResourceEntitlement, scope: Employment) {
  return row && row.tenant === scope.tenant && row.campus === scope.campus &&
    row.principal === scope.principal && row.employmentId === scope.employmentId;
}

function eligible(row: EmployeeResourceEntitlement, parent: Grant, now: number) {
  if (!Object.hasOwn(permissions, row.kind) || !id.safeParse(row.resourceId).success ||
    !id.safeParse(row.entitlementId).success || row.resourceId === 'identity-vault' ||
    row.resourceId === 'bootstrap' || row.resourceId === row.tenant ||
    (row.kind === 'CAMPUS') !== (row.resourceId === row.campus) ||
    (row.kind === 'EMPLOYMENT' && row.resourceId !== row.employmentId) ||
    !Number.isSafeInteger(row.version) || row.version <= 0 || row.version >= Number.MAX_SAFE_INTEGER ||
    ![1, 2, 3].includes(row.minimumLevel) || row.minimumLevel > parent.level ||
    !Number.isSafeInteger(row.startsAt) || !Number.isSafeInteger(row.endsAt) ||
    row.startsAt < 0 || row.startsAt > now || now >= row.endsAt || row.endsAt > 253402300799999) return false;
  const permitted: readonly string[] = permissions[row.kind];
  return Array.isArray(row.permissions) && row.permissions.length > 0 &&
    new Set(row.permissions).size === row.permissions.length && row.permissions.every(p => permitted.includes(p));
}

type Secondary = { record: EmployeeResourceGrant; grant: Grant };

// The trusted adapter reads a current, locally available entitlement view. No
// external calls or administrative backfill are made inside a grant lookup.
export function employeeResources(source: EmployeeResourceSource | undefined, index: Map<string, ResourceIndex>,
  digest: (value: string) => string, now: () => number) {
  function expand(parent: Grant, root: GrantRecord, issued: Map<string, number>, refresh: boolean): Secondary[] {
    const { principal, tenant, campus, resource: employmentId } = root.authority;
    if (!source || parent.role !== 'employee' || parent.shiftId) return [];
    const scope = Object.freeze({ principal, tenant, campus, employmentId });
    let rows: readonly EmployeeResourceEntitlement[];
    try {
      const result = source(scope);
      if (!Array.isArray(result)) return [];
      rows = structuredClone(result).filter(row => matches(row, scope));
    } catch { return []; } // A failed eligibility feed cannot unlock any commerce resource.
    const unique = new Set<string>();
    const duplicates = new Set<string>();
    for (const row of rows) {
      if (unique.has(row.entitlementId)) duplicates.add(row.entitlementId);
      unique.add(row.entitlementId);
    }
    const grants: Secondary[] = [];
    for (const row of rows) {
      if (duplicates.has(row.entitlementId) || !eligible(row, parent, now())) continue;
      const { kind, version, resourceId } = row;
      const grantId = 'resource-' + digest(JSON.stringify([
        tenant, campus, principal, employmentId, parent.grantId, row.entitlementId,
      ]));
      const old = index.get(grantId);
      if (old?.revoked || (old && old.version > version)) continue;
      if (row.active !== true) {
        // A withdrawn entitlement cannot be restored by replaying a previously
        // active snapshot. Reinstatement needs a new source revision.
        if (old) { old.version = version; old.suspended = true; }
        issued.delete(grantId);
        continue;
      }
      if (old?.suspended && old.version === version) continue;
      const allowed = [...row.permissions].sort();
      const fingerprint = digest(JSON.stringify([kind, resourceId, row.startsAt, row.endsAt, row.minimumLevel, allowed]));
      // Never accept new powers on an unchanged version, or mint a permission
      // during a writer check. Only sign-in or the trusted refresh may issue.
      if (old?.version === version && old.fingerprint !== fingerprint) continue;
      if (refresh) {
        index.set(grantId, { ...scope, grantId, parentGrantId: parent.grantId, version, fingerprint, revoked: false });
        issued.set(grantId, version);
      } else if (!old || old.version !== version || issued.get(grantId) !== version) continue;
      const startsAt = Math.max(parent.startsAt, row.startsAt);
      const endsAt = Math.min(parent.endsAt, row.endsAt);
      const authority: Authority = { ...root.authority, grantId, grantVersion: version, resource: resourceId, permissions: allowed };
      const record: EmployeeResourceGrant = {
        ...root, authority, grantStartsAtMs: startsAt, grantEndsAtMs: endsAt,
        parentGrantId: parent.grantId, employmentId, kind,
      };
      grants.push({ record, grant: { ...parent, startsAt, endsAt, grantId, resourceId, permissions: allowed } });
    }
    return grants;
  }
  return expand;
}
