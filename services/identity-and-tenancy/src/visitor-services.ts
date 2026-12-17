import { operations as op } from '@rmz/contracts';
import { id, instant } from '@rmz/contracts/core';
import type { Site } from './state.ts';

export type Membership = { visitId: string; memberId: string; entitlementId: string };
export type VisitorService = 'FOOD' | 'FOOD_PAYMENT' | 'PARKING' | 'PARKING_PAYMENT';
export type ActiveParking = Site & Membership & {
  guestId: string; resource: string; resourceId: string; obligationId: string;
  version: number; openedAt: string; expiresAt: string;
};
export type VisitorEligibility = Site & Membership & {
  guestId: string; towerId: string; version: number; expiresAt: string;
  services: readonly VisitorService[]; outletIds?: readonly string[]; parking?: ActiveParking;
};
export type OutstandingKind = 'ORDER' | 'PARKING_PAYMENT' | 'RETURN' | 'CLAIM';

const payment = [
  op.getPaymentIntent.permission, op.getPaymentMethods.permission,
  op.startPaymentAttempt.permission, op.getFinanceOperation.permission,
];
const active = {
  FOOD: [op.getOutletMenu.permission, op.quoteFoodCart.permission, op.placeFoodOrder.permission,
    op.getFoodOrder.permission, op.getFoodOperation.permission],
  FOOD_PAYMENT: [op.createPaymentIntent.permission, ...payment],
  PARKING: [op.getParkingSession.permission, op.requestValetReturn.permission, op.getMobilityOperation.permission],
  PARKING_PAYMENT: payment,
} satisfies Record<VisitorService, string[]>;
const outstanding = {
  ORDER: [op.getFoodOrder.permission],
  PARKING_PAYMENT: [op.getParkingSession.permission, ...payment],
  RETURN: [op.getParkingSession.permission],
  CLAIM: [],
} satisfies Record<OutstandingKind, string[]>;

export function remainingActions(kind: OutstandingKind) {
  return [op.getOutstandingVisitService.permission, ...outstanding[kind]];
}

function parkingPayment(policy: VisitorEligibility, now: number) {
  const p = policy.parking;
  if (!p || p.tenant !== policy.tenant || p.campus !== policy.campus || p.guestId !== policy.guestId ||
    p.visitId !== policy.visitId || p.memberId !== policy.memberId || p.entitlementId !== policy.entitlementId ||
    p.resource !== policy.towerId || !id.safeParse(p.obligationId).success || !id.safeParse(p.resourceId).success ||
    [p.tenant, p.campus, p.memberId, p.resource, 'identity-vault', 'bootstrap'].includes(p.resourceId) ||
    !Number.isSafeInteger(p.version) || p.version < 1 ||
    !instant.safeParse(p.openedAt).success || Date.parse(p.openedAt) > now ||
    !instant.safeParse(p.expiresAt).success || Date.parse(p.expiresAt) <= now) return;
  return {
    resourceId: p.resourceId, obligationId: p.obligationId, parkingVersion: p.version,
    startsAt: Date.parse(p.openedAt), endsAt: Math.min(Date.parse(p.expiresAt), Date.parse(policy.expiresAt)),
    permissions: [...payment],
  };
}

function validServices(list: readonly VisitorService[]) {
  return Array.isArray(list) && list.length > 0 && list.length <= Object.keys(active).length &&
    list.every(name => typeof name === 'string' && Object.hasOwn(active, name)) &&
    new Set(list).size === list.length &&
    (!list.includes('FOOD_PAYMENT') || list.includes('FOOD')) &&
    (!list.includes('PARKING_PAYMENT') || list.includes('PARKING'));
}

// An active membership alone gives no rights at a merchant, parking facility
// or payment source. Owners must still check the exact order or ticket.
export function eligibleServices(scope: Site & Membership & { guestId: string; towerId: string },
  requested: readonly VisitorService[], policy: VisitorEligibility | undefined, now: number) {
  if (!policy || !validServices(requested) || !validServices(policy.services) ||
    !requested.every(kind => policy.services.includes(kind)) ||
    policy.tenant !== scope.tenant || policy.campus !== scope.campus || policy.guestId !== scope.guestId ||
    policy.visitId !== scope.visitId || policy.memberId !== scope.memberId || policy.entitlementId !== scope.entitlementId ||
    policy.towerId !== scope.towerId || !Number.isSafeInteger(policy.version) || policy.version <= 0 ||
    !instant.safeParse(policy.expiresAt).success || Date.parse(policy.expiresAt) <= now) return;
  const services = requested.filter(kind => kind !== 'PARKING_PAYMENT').sort();
  const parking = requested.includes('PARKING_PAYMENT') ? parkingPayment(policy, now) : undefined;
  const info = { services, eligibilityVersion: policy.version, eligibilityExpiresAtMs: Date.parse(policy.expiresAt) };
  const permissions = [...new Set(services.flatMap(kind => active[kind]))];
  if (!services.includes('FOOD')) return { info, permissions, parking };
  const outlets = policy.outletIds;
  if (!Array.isArray(outlets) || !outlets.length || new Set(outlets).size !== outlets.length ||
    !outlets.every(outlet => id.safeParse(outlet).success &&
      ![scope.tenant, scope.campus, 'identity-vault', 'bootstrap'].includes(outlet))) return;
  return { info: { ...info, outletIds: [...outlets].sort() }, permissions, parking };
}
