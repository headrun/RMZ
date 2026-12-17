import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { authority, operations, type Authority, type OperationName, type Output } from '@rmz/contracts';
import type { role } from '@rmz/contracts/identity-and-tenancy';
import { z } from 'zod';
import { checkGrant, type GrantRecord } from '../../../packages/auth-rbac/src/grant.ts';
import type { MemberIdentity } from '../auth/store.ts';
import { staffSlots } from '../staff/contracts.ts';
import type { StaffDuty } from '../staff/index.ts';
import type { PilotOutstanding, PilotVisit } from '../visits/index.ts';
import { privacyGrant } from '../visits/privacy-binding.ts';
import type { CampusSession, FixtureContext } from './types.ts';

export const tenant = 'headrun';
export const campus = 'headrun-pilot';
type Role = typeof role._output;
type Assignment = Omit<Authority, 'sessionId'>;
const shifts: readonly Role[] = ['guard', 'supervisor', 'reception', 'lobby-manager', 'runner',
  'facilities', 'parking', 'valet', 'outlet', 'organiser'];
const admin = (role: Role) => role === 'site-admin' || role === 'tenant-admin';

function grant(role: Role, resource: string, actions: OperationName[]): Assignment {
  return {
    tenant, campus, role, resource,
    principal: admin(role) ? 'pilot-administrator' : 'pilot-' + role,
    grantId: 'pilot-' + role + '-' + resource, grantVersion: 1,
    ...(shifts.includes(role) ? { shiftId: 'shift-' + role } : {}),
    permissions: [
      ...actions.map(key => operations[key].permission),
      ...(process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1' &&
        process.env.RMZ_SYNTHETIC_ANALYTICS === '1' && (role !== 'visitor' || actions.includes('getVisitorItinerary'))
        ? [operations.recordClientInteraction.permission] : []),
    ],
  };
}

const readerExercises = process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1';
const safety = ['issueCampusCredential', 'createIncident', 'getIncident', 'updateIncidentLocation',
  'listIncidentAlerts', 'getAccessOperationStatus', 'listCampusAlerts'] as const;
const reception = grant('reception', 'desk-a', [
  'validateCampusPass', 'getAccessOperationStatus', 'listExpectedVisitors', 'resolveVisitorScan', 'checkInVisitor', 'checkOutVisitor', 'listParcels',
  'logParcel', 'receiveParcelDraft', 'offerParcelHandover', 'acceptParcelHandover', 'collectParcel',
  'getVisitorOperationStatus', 'listWorkplaceItems', 'getWorkplaceItem', 'reportWorkplaceItem',
  'acceptItemCustody', 'offerItemCustody', 'reviewItemClaim', 'getItemClaim', 'listItemClaims',
  'recordItemReturn', 'getWorkplaceOperation',
]);
const lobby = grant('lobby-manager', 'tower-a', [
  'listTowerBookings', 'listServiceRequests', 'getServiceRequest', 'assignServiceRequest',
  'listHelpCases', 'getHelpHistory', 'replyToHelpCase', 'resolveHelpCase', 'getWorkplaceOperation',
  'listCampusEvents', 'listExpectedVisitors', 'listParcels', 'getVisitorOperationStatus', 'getRatingSummary',
]);
const parking = ['identifyParkingVehicle', 'openParkingSession', 'getParkingSession',
  'getParkingAvailability', 'listParkingBays', 'listParkingSessions', 'getMobilityOperation'] as const;
const valet = grant('valet', 'parking-a', [...parking, 'listValetRequests', 'listValetDropoffs',
  'offerValetCustody', 'acceptValetCustody', 'markValetReady', 'returnValetVehicle']);
const runner = grant('runner', 'outlet-a', [
  'listDeliveryJobs', 'claimDelivery', 'releaseDelivery', 'getDeliveryDestination', 'pickUpDelivery',
  'reportDeliveryFailure', 'offerDeliveryTransfer', 'acceptDeliveryTransfer', 'completeDelivery', 'getDeliveryOperation',
]);
function incoming(duty: Assignment): Assignment {
  const principal = duty.principal + '-b';
  return { ...duty, principal, grantId: principal + '-' + duty.resource, shiftId: duty.shiftId + '-b' };
}
const publication = ['createPublication', 'previewPublication', 'schedulePublication',
  'withdrawPublication', 'getContentOperation'] as const;
const reporting = ['getScopedReport', 'requestReportExport', 'getReportExport',
  'claimReportDownload', 'downloadReportExport'] as const;
const checkout = ['createPaymentIntent', 'getPaymentBenefits', 'startPaymentAttempt', 'getPaymentIntent',
  'getPaymentMethods', 'listMyPaymentActivity', 'getRefund', 'getFinanceOperation'] as const;

// Only the synthetic checkout adapter can settle an attempt. No portal can
// submit a provider result, a funding decision or an outbound notification.
const assignments = {
  customer: [
    grant('employee', 'employment-headrun', [
      'getIdentitySession', 'requestAccessReview', 'getMyAccessReview',
      'getConsentChoices', 'setConsentChoice', 'requestIdentityPrivacy',
      'getIdentityPrivacy', 'getIdentityOperation', 'getNotificationPreferences', 'updateNotificationPreferences',
      'listActivityNotifications', 'markNotificationsRead', 'getNotificationOperation',
      'acknowledgeCampusAlert', ...safety, ...checkout,
      'listMyCampusEntries', 'getHome', 'listRetailListings', 'listActiveOffers', 'submitRating',
      'getPublication', 'submitSurveyResponse', 'getContentOperation', 'listCampusEvents', 'registerForEvent',
      'listMyEventRegistrations', 'getEventRegistration', 'cancelEventRegistration', 'getEventOperation',
    ]),
    grant('employee', 'tower-a', [
      'listWayfindingLocations', 'getIndoorRoute', 'listDeliveryDestinations', 'listServiceRequests',
      'createServiceRequest', 'getServiceRequest', 'reportWorkplaceItem', 'listWorkplaceItems', 'getWorkplaceItem', 'listItemClaims',
      'createItemClaim', 'getItemClaim', 'openHelpCase', 'listHelpCases', 'getHelpHistory', 'replyToHelpCase',
      'getWorkplaceOperation', 'reviewVisitRoster', 'createVisit', 'reissueVisitMember', 'listExpectedVisitors', 'revokeVisitMember',
      'getVisitorOperationStatus', 'listBookingSlots', 'getBookingSlot', 'createBookingHold', 'confirmBooking',
      'listMyBookings', 'getBooking', 'cancelBooking', ...checkout,
    ]),
    grant('employee', 'outlet-a', [
      'listCampusOutlets', 'getOutletMenu', 'quoteFoodCart', 'placeFoodOrder', 'getFoodOrder',
      'listMyFoodOrders', 'getFoodPickupCode', 'getFoodOperation', 'getDeliveryProgress', ...checkout,
    ]),
    grant('employee', 'parking-a', [
      'listParkingSessions', 'getParkingSession', 'requestValetReturn', 'listMobilityVehicles', 'listEvSlots',
      'reserveEvSlot', 'listEvReservations', 'confirmEvReservation', 'cancelEvReservation',
      'getEvReservation', 'getMobilityOperation', 'requestValetDropoff', 'listValetDropoffs',
      'getValetPin', 'getParkingAvailability', 'reconcileEvSession', ...checkout,
    ]),
    grant('employee', 'gate-a', [
      'preapproveVehicleVisit', 'listVehiclePreapprovals', 'revokeVehiclePreapproval', 'getVisitorOperationStatus',
    ]),
    grant('employee', 'desk-a', [
      'listParcels', 'decideParcelRelease', 'getVisitorOperationStatus', 'requestParcelPickupCode', 'getParcelPickupCode',
      'listWorkplaceItems', 'createItemClaim', 'listItemClaims', 'getItemClaim', 'getWorkplaceOperation',
    ]),
    grant('employee', campus, ['listShuttleTimetables']),
  ],
  security: [grant('guard', 'gate-a', [
    'validateCampusPass', 'confirmCampusPassage', 'listCampusAlerts', 'listGateExceptions', 'listIncidentAlerts', 'acceptIncident',
    'getIncident', 'recordIncidentResponse', 'getPatrolRound', 'recordPatrolCheckpoint', 'getAccessOperationStatus',
    'listVehiclePreapprovals', 'admitPreapprovedVehicle', 'getVisitorOperationStatus',
    ...(readerExercises ? ['resolveVisitorScan'] as const : []),
    ...(readerExercises && process.env.RMZ_E2E_FIRST_SCAN === '1' ? ['checkInVisitor'] as const : []),
  ])],
  'parking-valet': [
    grant('parking', 'parking-a', [...parking, 'requestParkingExit', 'releaseParking',
      ...(readerExercises ? ['validateCampusPass', 'getAccessOperationStatus'] as const : []),
      'listEvSlots', 'listEvReservations', 'getEvReservation', 'reconcileEvSession']),
    valet, incoming(valet),
  ],
  'delivery-runner': [runner, incoming(runner)],
  facilities: [grant('facilities', 'tower-a', [
    'listServiceRequests', 'getServiceRequest', 'updateRepairProgress', 'closeRepair', 'getWorkplaceOperation', 'getRatingSummary',
  ])],
  'front-office': [reception, lobby, incoming(reception)],
  admin: [
    grant('site-admin', tenant, [
      'getIdentitySession', 'listVerificationCases', 'decideVerification', 'getIdentityOperation',
      'listRetailListings', 'registerTenant', 'assignOperatorDuty', 'configureCampusAccess',
    ]),
    ...(process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1' && process.env.RMZ_E2E_CAMPUS === '1'
      ? [grant('site-admin', campus, ['createEmergencyBroadcast', 'getEmergencyBroadcast', 'getAccessOperationStatus',
        'listShuttleTimetables', 'publishShuttleTimetable', 'getWorkplaceOperation'])] : []),
    lobby, reception,
    grant('supervisor', 'gate-a', [
      'getSecurityOverview', 'getPatrolRound', 'listIncidentAlerts', 'getIncident', 'recordIncidentResponse',
      'getAccessOperationStatus', ...reporting,
    ]),
    grant('content', tenant, [
      ...publication, 'revisePublication', 'getSurveyResults', 'listCampusEvents',
    ]),
    grant('finance', campus, [
      'getDailyReconciliation', 'getReconciliationExceptions', 'getFinanceTrace', 'getRefund',
      'getPartnerTerms', 'getPartnerPayouts', 'getFinanceOperation', ...reporting,
      // The isolated synthetic campus has its own signed Finance evidence.
      // Hosted evaluators retain their read-only assignment.
      ...(process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1'
        ? ['openPayoutDispute', 'documentFinanceException', 'closeReconciliationDay'] as const : []),
    ]),
  ],
  tenant: [
    grant('tenant-admin', tenant, [
      'getIdentitySession', 'importEmployees', 'getEmployeeImport', 'resolveImportRow', 'confirmEmployeeImport',
      'offboardEmployee', 'getEmployeeDeparture', 'getIdentityOperation', 'listActiveOffers', 'getPublication',
      'listExpectedVisitors', 'approveVisitMember', 'getVisitorOperationStatus', 'revokeVisitMember', ...reporting,
    ]),
    grant('tenant-admin', 'parking-a', [
      'getParkingAvailability', 'listParkingBays', 'setParkingAllocation', 'assignParkingBay', 'getMobilityOperation',
    ]),
    grant('tenant-admin', 'tower-a', [
      'createServiceRequest', 'getServiceRequest', 'listServiceRequests', 'openHelpCase',
      'getHelpHistory', 'replyToHelpCase', 'listHelpCases', 'getWorkplaceOperation', 'submitRating', 'getContentOperation',
    ]),
    grant('tenant-admin', campus, ['issueVoucher', 'getFinanceOperation']),
  ],
  partner: [
    grant('outlet', 'outlet-a', [
      'listOutletOrders', 'listRetailListings', 'getOutletStock', 'getOutletBenefits', 'getPartnerTerms', 'getPartnerPayouts',
      'getRatingSummary', ...reporting, 'redeemFoodPickup', 'getFoodOperation', 'getDeliveryProgress', ...publication,
    ]),
    grant('organiser', 'organiser-a', [
      'getPartnerTerms', 'getPartnerPayouts', 'listCampusEvents', 'getOrganiserTerms', 'getOrganiserEventSales', 'createCampusEvent',
      'cancelCampusEvent', 'getEventOperation', ...reporting, 'getRatingSummary', 'validateEventTicket',
    ]),
  ],
} satisfies Record<string, Assignment[]>;

const directory = Object.values(assignments).flat();
export function assignmentMatches(candidate: Assignment, actor: Parameters<FixtureContext['assigned']>[0],
  permission?: string) {
  return actor.tenant === candidate.tenant && actor.campus === candidate.campus && actor.role === candidate.role &&
    actor.principal === candidate.principal && actor.resource === candidate.resource &&
    actor.grantId === candidate.grantId && actor.grantVersion === candidate.grantVersion &&
    actor.shiftId === candidate.shiftId && (permission === undefined || candidate.permissions.includes(permission));
}
export const assigned: FixtureContext['assigned'] = (actor, permission) =>
  directory.some(candidate => assignmentMatches(candidate, actor, permission));

const parkingPayment = ['getPaymentIntent', 'getPaymentMethods', 'startPaymentAttempt', 'getFinanceOperation'] as const;
const digest = (...fields: (string | number)[]) =>
  createHash('sha256').update(JSON.stringify(fields)).digest('hex');

export type Employment = Omit<Awaited<ReturnType<MemberIdentity['directory']>>[number], 'hasWorkEmail'>;
const uuid = z.uuid();
export function memberSession(session: CampusSession): session is CampusSession & { principal: string } {
  return session.portal === 'customer' && !session.evaluator && !session.staff && !session.guestLink && session.mfaVerified === false &&
    session.role === 'employee' && uuid.safeParse(session.principal).success &&
    session.tenant === tenant && session.campus === campus;
}

// An invitation can exercise the original fixtures. A domain account never
// inherits the evaluator's grants by choosing another portal or role.
export function evaluatorSession(session: CampusSession) {
  const { principal, portal, role } = session;
  if (session.staff || session.guestLink || session.tenant !== undefined && session.tenant !== tenant ||
    session.campus !== undefined && session.campus !== campus) return false;
  const expected = portal === 'visitor' ? 'visitor' : Object.hasOwn(assignments, portal)
    ? assignments[portal as keyof typeof assignments][0].role : undefined;
  if (!expected || role !== undefined && role !== expected) return false;
  if (principal === undefined) return true; // Private fixture call. The host writer still verifies the session.
  if (session.evaluator !== true || session.mfaVerified !== privileged(session)) return false;
  if (privileged(session)) return principal === 'pilot-administrator';
  return portal === 'customer' ? principal === 'pilot-employee' : /^[a-f0-9]{64}$/.test(principal);
}

export function activeEmployment(row: Employment) {
  const { principal, employmentId, grantId, grantVersion, level, grantStartsAtMs, grantEndsAtMs } = row;
  const now = Date.now();
  return row.tenant === tenant && row.campus === campus && (level === 1 || level === 2) &&
    [principal, employmentId, grantId].every(value => uuid.safeParse(value).success) &&
    Number.isSafeInteger(grantVersion) && grantVersion > 0 && Number.isSafeInteger(grantStartsAtMs) &&
    grantStartsAtMs >= 0 && grantStartsAtMs <= now &&
    (grantEndsAtMs === undefined || Number.isSafeInteger(grantEndsAtMs) && grantEndsAtMs > now);
}

// A cleanup worker can identify the original resource grant even after the
// employment has ended. Reconstructing this identifier conveys no authority.
export function memberResourceGrantId(principal: string, employmentId: string, resource: string) {
  if (!uuid.safeParse(principal).success || !uuid.safeParse(employmentId).success ||
    !assignments.customer.slice(1).some(row => row.resource === resource)) return;
  return 'member-' + digest(tenant, campus, principal, employmentId, resource);
}

/** Expand the employee-only policy from a live S01 employment. Stable child
 * IDs retain receipt ownership across sign-ins and differ across employments. */
export function employeeAssignments(source?: Employment): Assignment[] {
  if (!source) return structuredClone(assignments.customer);
  if (!activeEmployment(source)) return [];
  const { principal, employmentId, grantId, grantVersion } = source;
  return assignments.customer.map((template, index) => ({
    ...template, principal, grantVersion, permissions: [...template.permissions],
    resource: index === 0 ? employmentId : template.resource,
    grantId: index === 0 ? grantId : memberResourceGrantId(principal, employmentId, template.resource)!,
  }));
}

export function memberGrants(session: CampusSession, record: GrantRecord | null): GrantRecord[] {
  if (!memberSession(session) || !record || record.adminAccount !== false || record.mfaVerified !== false ||
    record.level === 3) return [];
  let actor: Authority;
  try { actor = checkGrant(record, Date.now()); } catch { return []; }
  if (actor.principal !== session.principal || actor.role !== 'employee' || actor.shiftId ||
    actor.sessionId !== session.sessionId || !actor.permissions.includes(operations.getIdentitySession.permission)) return [];
  const { level, grantStartsAtMs, grantEndsAtMs, sessionExpiresAtMs } = record;
  const rows = employeeAssignments({
    ...actor, employmentId: actor.resource, level, grantStartsAtMs, grantEndsAtMs,
  });
  if (!rows.length) return [];
  // S01 always decides which identity actions are available to this member.
  rows[0].permissions = rows[0].permissions.filter(permission =>
    !permission.startsWith('identity-and-tenancy.') || actor.permissions.includes(permission));
  const expiresAtMs = Math.min(session.expiresAtMs, sessionExpiresAtMs);
  return bind({ ...session, expiresAtMs }, rows, grantStartsAtMs, grantEndsAtMs)
    .map(row => ({ ...row, level }));
}

export function staffGrantId(duty: StaffDuty) {
  return 'staff-' + digest(tenant, campus, duty.portal, duty.slotId, duty.role, duty.resource, duty.principal,
    duty.employmentId, duty.revision, duty.startsAtMs, duty.endsAtMs);
}

export function dutyAssignment(slotId: string, duty?: StaffDuty): Assignment | undefined {
  const slot = staffSlots.find(slot => slot.slotId === slotId);
  const template = slot && directory.find(row => row.grantId === slotId);
  if (!slot || !template) return;
  if (!duty) return structuredClone(template);
  const { principal, employmentId, startsAtMs, endsAtMs, revision } = duty;
  if (duty.slotId !== slotId || duty.role !== slot.role || duty.resource !== slot.resource || duty.portal !== slot.portal ||
    !uuid.safeParse(principal).success || !uuid.safeParse(employmentId).success ||
    ![startsAtMs, endsAtMs, revision].every(Number.isSafeInteger) || revision < 1 ||
    startsAtMs > Date.now() || endsAtMs <= Date.now() || endsAtMs - startsAtMs > 12 * 3_600_000) return;
  const grantId = staffGrantId(duty);
  return { ...template, permissions: [...template.permissions], principal, grantId, grantVersion: revision,
    shiftId: 'staff-shift-' + grantId.slice('staff-'.length) };
}

export function staffGrants(session: CampusSession, record: GrantRecord | null): GrantRecord[] {
  const { staff } = session;
  if (!staff || session.evaluator || session.guestLink || session.portal !== staff.portal || session.role !== staff.role ||
    session.principal !== staff.principal || !record || record.authority.resource !== staff.employmentId) return [];
  const primary = memberGrants({ ...session, portal: 'customer', role: 'employee', staff: undefined }, record)[0];
  const duty = dutyAssignment(staff.slotId, staff);
  if (!primary || !duty) return [];
  return bind({ ...session, expiresAtMs: primary.sessionExpiresAtMs }, [duty],
    Math.max(staff.startsAtMs, primary.grantStartsAtMs), Math.min(staff.endsAtMs, primary.grantEndsAtMs!))
    .map(row => ({ ...row, level: primary.level }));
}

/** The appointed administrator has a separate S01 tenant grant and no
 * access to the evaluator's site, content, finance or desk roles. */
export function tenantGrants(session: CampusSession, nominee?: { principal: string; grantId: string }) {
  const { principal } = session;
  if (!nominee || session.portal !== 'tenant' || session.role !== 'tenant-admin' || session.staff ||
    session.evaluator || session.guestLink || session.tenant !== tenant || session.campus !== campus ||
    principal !== nominee.principal || !uuid.safeParse(principal).success || !uuid.safeParse(nominee.grantId).success ||
    !session.mfaVerified) return [];
  return bind(session, assignments.tenant.map((template, index) => ({
    ...template, principal, grantId: index === 0 ? nominee.grantId
      : 'tenant-' + digest(tenant, campus, principal, nominee.grantId, template.resource),
  })));
}

export function linkedGuest(session: CampusSession) {
  const { guestLink } = session;
  return !!guestLink && !session.evaluator && !session.staff && session.portal === 'visitor' && session.role === 'visitor' &&
    guestLink.tenant === tenant && guestLink.campus === campus && session.mfaVerified === false && session.principal === guestLink.guestId &&
    (session.tenant === undefined || session.tenant === tenant) && (session.campus === undefined || session.campus === campus);
}

function guestMatches(session: CampusSession, visit: Pick<PilotVisit, 'guestId' | 'memberId' | 'visitId' | 'entitlementId'>) {
  const link = session.guestLink;
  if (!link) return evaluatorSession(session) && (visit.guestId ?? 'pilot-visitor') === 'pilot-visitor';
  return linkedGuest(session) && visit.guestId === link.guestId && visit.visitId === link.visitId &&
    visit.memberId === link.memberId && visit.entitlementId === link.entitlementId;
}

export function visitorGrantId(visit: Pick<PilotVisit, 'visitId' | 'memberId' | 'entitlementId' | 'version'>) {
  return 'pilot-visit-' + digest(visit.visitId, visit.memberId, visit.entitlementId, visit.version);
}

function guest(visit: PilotVisit): Assignment[] {
  const { memberId, towerId, version, services, parkingPayer } = visit;
  const primary = visitorGrantId(visit);
  const actions: OperationName[] = ['getVisitorItinerary', ...safety];
  if (services.includes('FOOD') && visit.outletIds.includes('outlet-a')) {
    actions.push('getOutletMenu');
    if (visit.state === 'ARRIVED' && services.includes('FOOD_PAYMENT')) {
      actions.push('getFoodOrder', 'getFoodPickupCode', 'getFoodOperation', 'quoteFoodCart', 'placeFoodOrder',
        'createPaymentIntent', ...parkingPayment);
    }
  }
  if (services.includes('PARKING')) actions.push('listParkingSessions', 'getParkingSession', 'getValetPin',
    'requestValetReturn', 'getMobilityOperation');
  const rows = [
    { ...grant('visitor', memberId, actions), grantId: primary, grantVersion: version },
    { ...grant('visitor', towerId, ['listWayfindingLocations', 'getIndoorRoute', 'reportWorkplaceItem',
      'createItemClaim', 'getItemClaim', 'getWorkplaceOperation']),
      grantId: 'pilot-visit-tower-' + digest(visit.visitId, memberId, visit.entitlementId, version), grantVersion: version },
  ];
  if (parkingPayer && parkingPayer.resourceId === visit.parkingId && services.includes('PARKING') &&
    services.includes('PARKING_PAYMENT') && ![towerId, memberId, tenant, campus].includes(parkingPayer.resourceId)) {
    const { resourceId, parkingVersion, obligationId } = parkingPayer;
    rows.push({ ...grant('visitor', resourceId, [...parkingPayment]), grantVersion: parkingVersion,
      grantId: 'pilot-visit-parking-' + digest(primary, resourceId, parkingVersion, obligationId) });
  }
  return rows.map(row => ({ ...row, principal: visit.guestId ?? row.principal }));
}

const outstandingRights = {
  CLAIM: [], ORDER: ['getFoodOrder'], RETURN: ['getParkingSession', 'getValetPin'],
  PARKING_PAYMENT: ['getParkingSession', ...parkingPayment],
} as const satisfies Record<PilotOutstanding['kind'], readonly OperationName[]>;

export function remainingGrants(session: CampusSession, proof: PilotOutstanding) {
  const { resourceId, towerId, kind, version, grantStartsAtMs, grantEndsAtMs } = proof;
  if (session.portal !== 'visitor' || !guestMatches(session, proof) || proof.tenant !== tenant || proof.campus !== campus ||
    proof.resource !== towerId || !Object.hasOwn(outstandingRights, kind) ||
    [proof.memberId, towerId, tenant, campus].includes(resourceId)) return [];
  const suffix = digest(proof.visitId, proof.memberId, proof.entitlementId, proof.checkedOutAt, kind, resourceId, version);
  const rows = [{ ...grant('visitor', resourceId, ['getOutstandingVisitService', ...outstandingRights[kind]]),
    grantId: 'pilot-remaining-' + suffix, grantVersion: version }];
  if (kind === 'CLAIM') rows.push({ ...grant('visitor', towerId, ['getItemClaim']),
    grantId: 'pilot-remaining-tower-' + suffix, grantVersion: version });
  return bind(session, rows.map(row => ({ ...row, principal: proof.guestId })), grantStartsAtMs, grantEndsAtMs);
}

export function privileged(session: CampusSession) {
  return session.portal === 'admin' || session.portal === 'tenant';
}

export const selectsDuty = (session: Pick<CampusSession, 'portal'>) =>
  ['parking-valet', 'delivery-runner', 'front-office'].includes(session.portal);

export function grants(session: CampusSession, visit?: PilotVisit): GrantRecord[] {
  const { portal } = session;
  if (portal === 'visitor' && visit) {
    if (!guestMatches(session, visit) || session.guestLink && visit.version < session.guestLink.memberVersion) return [];
    const rows = bind(session, guest(visit), visit.grantStartsAtMs, Math.min(visit.grantEndsAtMs, visit.eligibilityExpiresAtMs));
    const [member] = rows;
    const consent = member && privacyGrant(session, visit, member);
    if (consent) {
      member.level = consent.level;
      member.authority.permissions.push(...consent.authority.permissions);
    }
    return rows;
  }
  if (!evaluatorSession(session)) return [];
  return Object.hasOwn(assignments, portal) ? bind(session, assignments[portal as keyof typeof assignments]) : [];
}

function bind(session: CampusSession, rows: Assignment[], start = 0, end = session.expiresAtMs): GrantRecord[] {
  const { expiresAtMs, mfaVerified, sessionId } = session;
  if (![expiresAtMs, start, end].every(Number.isSafeInteger) || start > Date.now() ||
    Date.now() >= Math.min(expiresAtMs, end) || (privileged(session) && mfaVerified !== true)) return [];
  return rows.map(row => ({
    authority: authority.parse({ ...row, sessionId }),
    sessionActive: true, grantActive: true, mfaVerified, adminAccount: privileged(session),
    level: admin(row.role as Role) ? 3 : 2,
    grantStartsAtMs: start, grantEndsAtMs: Math.min(expiresAtMs, end),
    sessionExpiresAtMs: expiresAtMs,
  }));
}

export function projectEmployeeSession(session: CampusSession, actor: Authority, cursor?: string, limit = 50,
  rows = grants(session)) {
  if (session.portal !== 'customer' || actor.sessionId !== session.sessionId ||
    session.expiresAtMs <= Date.now() || session.principal !== undefined && actor.principal !== session.principal ||
    !memberSession(session) && !evaluatorSession(session) ||
    actor.role !== 'employee' || !actor.permissions.includes(operations.getIdentitySession.permission) ||
    !isDeepStrictEqual(rows[0]?.authority, actor) || rows.some(({ authority: grant, sessionActive, grantActive,
      sessionExpiresAtMs, grantStartsAtMs, grantEndsAtMs }) =>
      grant.sessionId !== session.sessionId || grant.principal !== actor.principal || grant.role !== 'employee' ||
      grant.tenant !== tenant || grant.campus !== campus || grant.shiftId || !sessionActive || !grantActive ||
      sessionExpiresAtMs > session.expiresAtMs || grantStartsAtMs > Date.now() || !grantEndsAtMs ||
      grantEndsAtMs > sessionExpiresAtMs || grantEndsAtMs <= Date.now())) return;
  if (cursor !== undefined && !/^[1-9]\d*$/.test(cursor)) return;
  const first = cursor === undefined ? 0 : Number(cursor);
  if (!Number.isInteger(first) || first < 0 || first >= rows.length) return;
  const result: Output<'getIdentitySession'> = {
    uid: actor.principal, sessionId: session.sessionId, version: 1, expiresAt: new Date(rows[0].sessionExpiresAtMs).toISOString(),
    grants: rows.slice(first, first + limit).map(({ authority: grant, level, grantStartsAtMs, grantEndsAtMs }) => ({
      grantId: grant.grantId, version: grant.grantVersion, resourceId: grant.resource, role: 'employee', level,
      startsAt: new Date(grantStartsAtMs).toISOString(), endsAt: new Date(grantEndsAtMs!).toISOString(),
    })),
    ...(first + limit < rows.length && { nextCursor: String(first + limit) }),
  };
  return operations.getIdentitySession.output.parse(result);
}
