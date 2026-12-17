import { randomUUID } from 'node:crypto';
import type { Service } from '@rmz/service-runtime';
import type { Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/workplace-services';
import { createService, type ApprovedMap, type Place, type WorkplaceOptions } from '../src/index.ts';
import type { Result } from '../src/routing.ts';

export const permissions = Object.values(domain.operations).map(op => op.permission);
export function actor(role: string, principal: string, change: Partial<Authority> = {}): Authority {
  return {
    tenant: 'tenant-a', campus: 'campus-a', resource: 'tower-a', principal, role,
    sessionId: 'session-' + principal, grantId: 'grant-' + principal, grantVersion: 1, permissions,
    ...(['facilities', 'guard', 'reception', 'lobby-manager'].includes(role) ? { shiftId: 'morning' } : {}),
    ...change,
  };
}
export const employee = actor('employee', 'requester');
export const tenant = actor('tenant-admin', 'tenant-manager');
export const visitor = actor('visitor', 'visitor-1');
export const lobby = actor('lobby-manager', 'lobby');
export const tech = actor('facilities', 'tech');
export const guard = actor('guard', 'guard');
export const reception = actor('reception', 'reception');
export const site = actor('site-admin', 'site', { resource: 'campus-a' });
export const passenger = { ...employee, resource: 'campus-a' };
export const publisher = actor('outbox-publisher', 'publisher', { permissions: ['workplace-services.publishRepairClosure'] });
export const ratings = actor('content-and-community', 'ratings', { permissions: ['workplace-services.resolveRepairRating'] });
export const worker = actor('workplace-worker', 'worker', {
  permissions: ['workplace-services.consumeWorkplaceEvent', 'workplace-services.readWorkplaceAudit'],
});
export const opening = Date.parse('2026-12-16T03:00:00Z');
export const visit = {
  kind: 'ACTIVE' as const, guestId: visitor.principal, id: 'visit-a', memberId: 'member-a', entitlementId: 'entitlement-a',
  expiresAt: new Date(opening + 600_000).toISOString(),
};
export const claimReader = actor('visitors-and-parcels', 'visits', {
  permissions: ['workplace-services.resolveOutstandingClaim'],
});
export function outstanding(resourceId: string) {
  return {
    tenant: visitor.tenant, campus: visitor.campus, resource: visitor.resource, id: visit.id, memberId: visit.memberId,
    guestId: visit.guestId, entitlementId: visit.entitlementId, kind: 'CLAIM' as const, resourceId,
    checkedOutAt: new Date(opening).toISOString(),
  };
}
export const makePlace = (id: string, kind: Place['kind'], buildingId = 'tower-a', floorId = 'g'): Place =>
  ({ id, buildingId, floorId, label: 'Place ' + id, kind });
export const locations = [
  makePlace('entrance', 'LANDMARK'), makePlace('lift', 'LANDMARK', 'tower-b'),
  makePlace('room', 'ROOM', 'tower-b', '2'), makePlace('shop', 'OUTLET'), makePlace('gym', 'AMENITY'),
  makePlace('stop-1', 'STOP'), makePlace('stop-2', 'STOP'),
];
export const edges = [
  { fromLocationId: 'entrance', toLocationId: 'room', stepFree: false, open: true, instruction: 'Use the stairs' },
  { fromLocationId: 'entrance', toLocationId: 'lift', stepFree: true, open: true, instruction: 'Follow the walkway' },
  { fromLocationId: 'lift', toLocationId: 'room', stepFree: true, open: true, instruction: 'Take the lift' },
];
export function graph({ tenant, campus, resource }: Authority): ApprovedMap {
  return { tenant, campus, resource, version: 3, locations, edges };
}
export function defaults(changes: WorkplaceOptions = {}): WorkplaceOptions {
  return {
    now: () => opening,
    isCurrent: () => true,
    approvedMap: graph,
    targetMinutes: (_, priority) => priority === 'URGENT' ? 5 : 30,
    eligibleStaff: (_, id, duty) => duty === 'FACILITIES' ? ['tech', 'tech2'].includes(id) : id === 'reception',
    visitorAccess: () => visit,
    evidence: (_, proof) => proof.reference === 'proof-' + proof.purpose,
    matchedItem: () => true,
    ...changes,
  };
}
export function runner(service: Service) {
  return async function run<K extends keyof typeof domain.operations>(
    authority: Authority, operation: K, input: Record<string, unknown>, operationId: string = randomUUID(),
  ): Promise<Result<K>> {
    const value = await service.dispatch({ domain: domain.name, operation, input, authority, operationId,
      tenant: authority.tenant, campus: authority.campus, correlationId: 'trace-1' });
    return domain.operations[operation].output.parse(value) as Result<K>;
  };
}
export function fixture(changes: WorkplaceOptions = {}) {
  let clock = opening;
  const service = createService(defaults({ now: () => clock, ...changes }));
  return { service, run: runner(service), advance(minutes: number) { clock += minutes * 60_000; } };
}
export const request = { title: 'Leaking tap', details: 'Tap below the stairs', requestRef: 'request', locationId: 'entrance' };
export const report = { kind: 'FOUND', category: 'Bag', description: 'Checked pattern', reportRef: 'report', locationId: 'entrance' };
export const route = { fromLocationId: 'entrance', toLocationId: 'room', mapVersion: 3, stepFree: true };
export const ticket = { channel: 'TICKET', caseRef: 'case-1', subject: 'Opening time', body: 'When is the desk open?' };
export const startRun = { runId: 'run', stops: [
  { locationId: 'stop-1', departureAt: '2026-12-16T04:00:00Z' },
  { locationId: 'stop-2', departureAt: '2026-12-16T04:15:00Z' },
] };
export const schedule = { id: 'line', expectedVersion: 0, lineName: 'West', runs: [startRun] };
