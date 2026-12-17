import { randomUUID } from 'node:crypto';
import { domain } from '@rmz/contracts/food-ordering';
import type { Authority } from '@rmz/contracts';
import type { PosRoute } from '@rmz/connector-commerce';
import type { GuestGrant } from '../src/index.ts';

export const route: PosRoute = {
  vendor: 'v1', interfaceVersion: 'i1', accountId: 'pos-a', tenantId: 'tenant-a', campusId: 'campus-a',
  locationId: 'lobby', outletId: 'cafe-a', environment: 'SIMULATION',
};
export const { outletId, tenantId: tenant, campusId: campus } = route;
export const menuInput = { id: outletId };
export const selection = { ...menuInput, expectedVersion: 1, lines: [{ sku: 'lunch', quantity: 1 }] };
export const makeActor = (role: string, principal = role): Authority => ({
  principal, role, tenant, campus, resource: outletId, grantId: 'grant-' + principal, grantVersion: 1,
  sessionId: 'session-' + principal, ...(role === 'outlet' ? { shiftId: 'shift-' + principal } : {}),
  permissions: [...Object.values(domain.operations).map(o => o.permission), ...[
    'submit', 'lookup', 'menu', 'capabilities', 'consumeFoodEvent', 'publishReadiness',
    'readFoodAudit', 'loadOrder', 'resolveGuestPickup', 'drainEffects', 'resolveOutstanding', 'lookupGuestOrder',
  ].map(name => 'food-ordering.' + name)],
});
export const employee = makeActor('employee');
export const guest = { ...makeActor('visitor'), resource: 'member1' };
export function activeGrant(at: number): GuestGrant {
  return { authority: guest, kind: 'VISIT', visitId: 'visit1', entitlementId: 'entitlement1', towerId: 'tower1',
    memberId: guest.resource, version: 1, sessionActive: true, grantActive: true, grantStartsAtMs: at - 1000,
    grantEndsAtMs: at + 3600000, sessionExpiresAtMs: at + 3500000, eligibilityVersion: 1,
    eligibilityExpiresAtMs: at + 3600000, services: ['FOOD', 'FOOD_PAYMENT'], outletIds: [outletId] };
}
export function checkout(grant: GuestGrant, orderId: string, version: number, now: number) {
  const reader = { ...guest, sessionId: 'status-only', resource: orderId,
    permissions: ['food-ordering.getFoodOrder'] };
  Object.assign(grant, { kind: 'ORDER', resourceId: orderId, version, authority: reader, grantStartsAtMs: now,
    services: undefined, outletIds: undefined, eligibilityVersion: undefined, eligibilityExpiresAtMs: undefined });
  return reader;
}
export const staff = makeActor('outlet');
export const food = makeActor('food-ordering');
export const runner = makeActor('delivery-worker');
export const publisher = makeActor('outbox-publisher');
export const alert = makeActor('notifications');
export const timestamp = '2026-12-15T06:00:00.000Z';
export function event(type: string, subject: string, data: object, version = 1) {
  const producer = type.startsWith('identity.') ? 'identity-and-tenancy' :
    type.startsWith('delivery.') ? 'runner-delivery' : 'payments-and-finance';
  return {
    specversion: '1.0', id: randomUUID(), source: '/services/' + producer, type, subject,
    time: timestamp, datacontenttype: 'application/json', tenantid: tenant, campusid: campus,
    entityversion: version, correlationid: 'trace-a', causationid: 'cause-a', schemaversion: '1.0.0', data,
  };
}
export type Operation = keyof typeof domain.operations;
