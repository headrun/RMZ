import { createApiClient, type ApiRequest, type ApiTransport } from '@rmz/api-clients';
import { operations, type Authority, type OperationName } from '@rmz/contracts';
import { vi } from 'vitest';
import { openEmployee, type EmployeeOptions, type Pending } from '../src/index.ts';

export const instant = Date.parse('2026-12-16T03:30:00Z');
export const identity = operations.getIdentitySession.example.output;
const employeeActions = [
  'getIdentitySession', 'revokeIdentitySession', 'getConsentChoices', 'setConsentChoice', 'requestIdentityPrivacy',
  'getIdentityPrivacy', 'getIdentityOperation', 'issueCampusCredential', 'listMyCampusEntries', 'createIncident', 'getAccessOperationStatus',
  'getIncident', 'updateIncidentLocation', 'listIncidentAlerts', 'listCampusAlerts', 'getParkingSession',
  'listParkingSessions', 'requestValetReturn', 'getMobilityOperation', 'resolveGuestContacts', 'listRecentGuests',
  'listWayfindingLocations', 'reviewVisitRoster', 'createVisit', 'revokeVisitMember', 'listExpectedVisitors',
  'getVisitorOperationStatus', 'getHome', 'getOutletMenu', 'listCampusOutlets', 'listDeliveryDestinations',
  'quoteFoodCart', 'placeFoodOrder', 'getFoodOrder', 'listMyFoodOrders', 'getFoodOperation', 'getFoodPickupCode', 'getDeliveryProgress',
  'getPaymentIntent', 'getPaymentMethods', 'createPaymentIntent', 'getPaymentBenefits', 'startPaymentAttempt',
  'getFinanceOperation', 'listMyPaymentActivity', 'getRefund', 'listBookingSlots', 'getBookingSlot', 'createBookingHold', 'getBooking', 'listMyBookings',
  'confirmBooking', 'cancelBooking',
  'getIndoorRoute', 'listServiceRequests', 'getServiceRequest', 'createServiceRequest', 'listWorkplaceItems',
  'reportWorkplaceItem', 'listItemClaims', 'getItemClaim', 'createItemClaim', 'listHelpCases', 'getHelpHistory',
  'openHelpCase', 'replyToHelpCase', 'listShuttleTimetables', 'getWorkplaceOperation',
  'listRetailListings', 'listActiveOffers', 'getPublication', 'submitSurveyResponse', 'submitRating',
  'getContentOperation', 'listCampusEvents', 'listMyEventRegistrations', 'getEventRegistration',
  'registerForEvent', 'cancelEventRegistration', 'getEventOperation',
  'bindNotificationDevice', 'getNotificationBinding', 'resolveNotificationHint', 'revokeNotificationDevice',
  'preapproveVehicleVisit', 'listVehiclePreapprovals', 'revokeVehiclePreapproval', 'listParcels',
  'decideParcelRelease', 'requestParcelPickupCode', 'listMobilityVehicles', 'listEvSlots', 'reserveEvSlot',
  'listEvReservations', 'confirmEvReservation', 'cancelEvReservation', 'getEvReservation',
  'requestValetDropoff', 'listValetDropoffs', 'getParkingAvailability', 'getValetPin', 'reconcileEvSession',
  'getWorkplaceItem', 'getParcelPickupCode', 'reissueVisitMember', 'acknowledgeCampusAlert',
  'getNotificationPreferences', 'updateNotificationPreferences', 'listActivityNotifications',
  'markNotificationsRead', 'getNotificationOperation',
  'requestAccessReview', 'getMyAccessReview',
] as const satisfies readonly OperationName[];

export const actor: Authority = {
  tenant: 'tenant-a', campus: 'campus-a', principal: identity.uid, role: 'employee', sessionId: identity.sessionId,
  grantId: 'grant-a', grantVersion: 1, resource: 'employment-a', permissions: employeeActions.map(k => operations[k].permission),
};
export type Handler = (req: ApiRequest) => unknown;
export function fixtureTransport(response: Handler, observed: ApiRequest[] = []): ApiTransport {
  return async request => {
    observed.push(request);
    const result = await response(request);
    return { status: 200, headers: { 'x-correlation-id': request.headers['x-correlation-id'] }, body: result };
  };
}

export function journal() {
  const open = new Map<string, Pending>();
  return {
    open, ttlMs: 60 * 60 * 1000,
    reserve: vi.fn(async (ref: Pending) => {
      if ([...open.values()].some(old => old.operation === ref.operation &&
        (old.businessId === ref.businessId || (ref.slotId && old.slotId === ref.slotId)) &&
        old.principal === ref.principal && old.grantId === ref.grantId && old.tenant === ref.tenant &&
        old.campus === ref.campus && old.resource === ref.resource)) return false;
      open.set(ref.operationId, ref);
      return true;
    }),
    settle: vi.fn(async ({ operationId }: Pending) => { open.delete(operationId); }),
  };
}
export function binding(response: Handler, authority = actor, requests: ApiRequest[] = []) {
  return { api: createApiClient({ authority, transport: fixtureTransport(response, requests) }), authority,
    parentGrantId: actor.grantId, employmentId: actor.resource };
}
export function provision(response: Handler, overrides: Partial<EmployeeOptions> = {}) {
  const requests: ApiRequest[] = [];
  const pending = journal();
  const onLock = vi.fn(async () => {});
  const options = {
    identity: binding(req => req.path === '/api/v1/auth/session' ? identity : response(req), actor, requests),
    now: () => instant, onLock, journal: pending, staffedHelp: 'Synthetic staffed desk', ...overrides,
  };
  return { requests, pending, onLock, options, start: () => openEmployee(options) };
}
