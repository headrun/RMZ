import { randomBytes, randomUUID } from 'node:crypto';
import type { Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/visitors-and-parcels';
import type { Pool } from '@rmz/db-core';
import type { Input, Output } from '../src/common.ts';
import { createPostgresService, type Options, type OutstandingOwnerProof, type Validation } from '../src/index.ts';

export const site = { tenant: 'tenant-a', campus: 'campus-a' };
export const window = {
  startsAt: '2027-03-11T06:00:00Z', endsAt: '2027-03-11T08:00:00Z',
};
export const period = { from: window.startsAt, until: window.endsAt };
export const meeting: Input<'createVisit'> = {
  ...window, meetingPlaceId: 'room', invitationId: 'invitation', groupLabel: 'Supplier review',
  guests: [{ guestId: 'guest-a', channel: 'SMS' }, { guestId: 'guest-b', channel: 'EMAIL' }],
};
export const shipment: Input<'logParcel'> = {
  locationId: 'reception', recipientId: 'recipient', consignmentId: 'shipment', action: 'SAVE_DRAFT',
};
export const permissions = {
  entitlement: 'visitors-and-parcels.lookupVisitEntitlement',
  outstanding: 'visitors-and-parcels.lookupOutstandingVisitEntitlement',
  publish: 'events.publish', consume: 'events.consume',
  notices: 'visitors-and-parcels.notificationIntents', audit: 'visitors-and-parcels.parcelAudit',
  code: 'visitors-and-parcels.takePickupCode',
};
export function actor(principal: string, role: string, resource = 'tower', shiftId?: string): Authority {
  return {
    ...site, principal, role, resource, ...(shiftId && { shiftId }),
    grantId: 'grant-' + principal, sessionId: 'session-' + principal, grantVersion: 1,
    permissions: role === 'visit-worker' ? Object.values(permissions) : Object.values(domain.operations).map(o => o.permission),
  };
}
export const host = actor('host', 'employee');
export const admin = actor('admin', 'tenant-admin');
export const desk = actor('desk-a', 'reception', 'tower', 'outgoing');
export const incoming = actor('desk-b', 'reception', 'tower', 'incoming');
export const other = actor('desk-c', 'reception', 'tower', 'unrelated');
export const guard = actor('guard', 'guard', 'gate', 'gate-duty');
export const recipient = actor(shipment.recipientId, 'employee');
export const worker = actor('worker', 'visit-worker');

export function fixture(pool: Pool, overrides: Options = {}) {
  const key = randomBytes(32);
  const scans = new Map<string, Validation>();
  const claims = new Map<string, OutstandingOwnerProof>();
  const revoked = new Set<string>();
  let time = Date.parse('2027-03-11T07:00:00Z');
  const active = (a: Authority) => !revoked.has(a.sessionId) && a.grantVersion === 1;
  const verify = (a: Authority, permission: string) => active(a) && a.permissions.includes(permission);
  const options: Options = {
    now: () => time, active,
    assignedResource: (a, resource) => a.principal === host.principal && a.resource === 'tower' && resource === 'gate',
    isHostActive: h => h.hostId === host.principal && h.grantId === host.grantId &&
      h.grantVersion === 1 && !revoked.has(host.sessionId),
    resolveGuest: g => g.guestId === 'guest-b' ? 'NEEDS_APPROVAL' : 'ELIGIBLE',
    invitationDelivery: request => request.channel === 'SMS' ? 'FAILED' : 'DELIVERED',
    resolveMeetingPlace: request => request.meetingPlaceId === 'room' ? 'tower' : undefined,
    resolveVisitorValidation: async request => scans.get(request.validationId),
    resolveOutstanding: async r => r.kind === 'CLAIM' ? claims.get(r.resourceId) :
      r.kind === 'ORDER' && r.resourceId === 'order-a' && r.guestId === 'guest-a' ?
        { ...r, open: true, version: 1, openedAt: window.startsAt, expiresAt: window.endsAt } : undefined,
    verifyBooking: booking => booking.gateId === 'gate' && booking.subjectRef === 'verified-subject',
    resolveLocation: r => r.locationId === shipment.locationId ? { resource: 'tower', role: 'reception' } : undefined,
    isRecipientActive: r => r.recipientId === recipient.principal && !revoked.has(recipient.sessionId),
    resolveAssignment: r => r.incomingAssignmentId === 'assignment' ? incoming : undefined,
    verifyRecipient: r => r.recipientProofId === 'recipient-proof',
    successor: (a, previous) => a.principal === incoming.principal && a.shiftId === incoming.shiftId &&
      previous.principal === desk.principal && previous.shiftId === desk.shiftId,
    revokedGrants: r => r.principalId === host.principal && r.version === 2 ? [host.grantId] : undefined,
    ...overrides,
  };
  const build = (pool: Pool) => createPostgresService(options, { pool, key, verify });
  let service = build(pool);
  async function call<K extends keyof typeof domain.operations>(
    authority: Authority, operation: K, input: Input<K>, operationId: string = randomUUID(),
  ): Promise<Output<K>> {
    const result = await service.dispatch({
      tenant: authority.tenant, campus: authority.campus, authority, domain: domain.name, operation,
      correlationId: randomUUID(), operationId, input,
    });
    return domain.operations[operation].output.parse(result) as Output<K>;
  }
  return {
    get service() { return service; }, call, scans, claims, revoked,
    restart(next: Pool) { service = build(next); },
    advance(ms: number) { time += ms; },
    notices: () => service.run(worker, permissions.notices, s => s.notificationIntents()),
    outbox: () => service.run(worker, permissions.publish, s => s.arrivalOutbox()),
    audit: () => service.run(worker, permissions.audit, s => s.parcelAudit()),
    code: (intentId: string) => service.run(worker, permissions.code, s => s.takePickupCode(intentId)),
    entitlement: (memberId: string) => service.run(worker, permissions.entitlement,
      s => s.lookupVisitEntitlement({ ...site, memberId })),
  };
}
