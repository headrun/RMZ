import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations as op, type Authority, type Input } from '@rmz/contracts';
import { ServiceError } from '../../packages/service-runtime/src/index.ts';
import { createPostgresService as createAccess, type Entitlement } from '../../services/access-and-safety/src/index.ts';
import {
  createPostgresService as createVisitors, type Options as VisitorOptions, type OutstandingLookup,
} from '../../services/visitors-and-parcels/src/index.ts';
import { createPostgresService as createWorkplace } from '../../services/workplace-services/src/index.ts';
import type { VisitorEvidence } from '../../services/identity-and-tenancy/src/index.ts';
import type { withDatabases } from '../postgres/harness.ts';
import { call } from './commerce-fixtures.ts';

export type Databases = Parameters<Parameters<typeof withDatabases>[1]>[0];
export const site = { tenant: 'guest-test', campus: 'north' };
export const tower = 'east';
const livePermission = 'visitors-and-parcels.lookupVisitEntitlement';
const statusPermission = 'visitors-and-parcels.lookupOutstandingVisitEntitlement';
const scanPermission = 'access-and-safety.resolveVisitorValidation';
const claimPermission = 'workplace-services.resolveOutstandingClaim';
type Verified = { actor: Authority; proof: VisitorEvidence };

export function owners(db: Databases, now: () => number, resolveService?: VisitorOptions['resolveOutstanding']) {
  const keys = { 'access-and-safety': randomBytes(32), 'visitors-and-parcels': randomBytes(32),
    'workplace-services': randomBytes(32) };
  const staff: Authority[] = [];
  function serviceActor(role: string, permissions: string[]): Authority {
    const actor = { ...site, role, principal: role, resource: tower, grantVersion: 1, grantId: randomUUID(),
      sessionId: randomUUID(), permissions, ...(role === 'reception' && { shiftId: randomUUID() }) };
    staff.push(actor);
    return actor;
  }
  const host = serviceActor('employee', [op.createVisit.permission]);
  const reception = serviceActor('reception', [
    op.checkInVisitor.permission, op.checkOutVisitor.permission, op.validateCampusPass.permission,
    op.reportWorkplaceItem.permission, op.acceptItemCustody.permission, op.reviewItemClaim.permission,
    op.recordItemReturn.permission, op.getWorkplaceItem.permission,
  ]);
  const visitorReader = serviceActor('visit-worker', [livePermission, statusPermission]);
  const scanReader = serviceActor('visitor-worker', [scanPermission]);
  const claimReader = serviceActor('visitors-and-parcels', [claimPermission]);
  const matched = new Map<string, string>();
  const guests = ['guest-a', 'guest-b'];
  const checks = { readerEligibility: 0, claimOwner: 0 };
  function current(actor: Authority, verified?: Verified) {
    return staff.some(a => isDeepStrictEqual(a, actor)) ||
      (!!verified && isDeepStrictEqual(actor, verified.actor) && Date.parse(verified.proof.expiresAt) > now());
  }
  function persistence(name: keyof typeof keys, verified?: Verified) {
    return {
      pool: db[name].pool, key: keys[name],
      verify: (actor: Authority, permission: string) => current(actor, verified) && actor.permissions.includes(permission),
    };
  }
  function workplace(verified?: Verified) {
    return createWorkplace({
      now, isCurrent: actor => current(actor, verified),
      approvedMap: () => ({ ...site, resource: tower, version: 1, edges: [],
        locations: [{ id: 'entrance', kind: 'LANDMARK', buildingId: tower, floorId: 'ground', label: 'Entrance' }] }),
      matchedItem: (a, id) => matched.get(id) === a.principal,
      evidence: (a, evidence) => evidence.reference === 'sample-' + evidence.purpose &&
        (evidence.purpose === 'OWNERSHIP' ? evidence.claimantId === a.principal : isDeepStrictEqual(a, reception)),
      visitorAccess: actor => {
        if (!verified || !isDeepStrictEqual(actor, verified.actor)) return;
        const proof = verified.proof;
        if (proof.resource !== actor.resource || (proof.kind !== 'VISITOR' && proof.kind !== 'CLAIM')) return;
        const link = { id: proof.visitId, memberId: proof.memberId, entitlementId: proof.entitlementId,
          expiresAt: proof.expiresAt };
        return proof.kind === 'VISITOR' ? { ...link, kind: 'ACTIVE', guestId: proof.holder }
          : { ...link, kind: 'CLAIM', guestId: proof.guestId, claimId: proof.resourceId, version: proof.version };
      },
    }, persistence('workplace-services', verified));
  }
  function access(verified?: Verified, live?: Entitlement, scan?: Input<'validateCampusPass'>) {
    // S03 compares the visit itself. S01 service eligibility is private to its specific journey.
    const subject = verified?.proof.kind === 'VISITOR' ? { ...verified.proof } : live;
    if (subject && 'eligibility' in subject) delete subject.eligibility;
    return createAccess({
      now, active: a => current(a, verified),
      sites: [{ ...site, teamId: 'security', rounds: [], duties: [], escalationMs: 30_000, locationMaxAgeMs: 60_000,
        readers: [{ readerId: tower, principal: 'reader-a', purpose: 'RECEPTION', status: 'LIVE' }] }],
      entitlement: a => isDeepStrictEqual(a, verified?.actor) ? subject : undefined,
      eligible: (value, reader) => {
        if (reader) checks.readerEligibility++;
        return !!subject && isDeepStrictEqual(value, subject);
      },
      provision: (_actor, data) => ({ credentialId: randomUUID(), presentationRef: randomUUID(), expiresAt: data.expiresAt }),
      verifyScan: (actor, input) => isDeepStrictEqual(actor, reception) && isDeepStrictEqual(scan, input),
    }, persistence('access-and-safety', verified));
  }
  function visits(verified?: Verified, arrival?: Entitlement) {
    return createVisitors({
      now, active: a => current(a, verified),
      isHostActive: row => row.tenant === site.tenant && row.campus === site.campus && row.resource === tower
        && row.hostId === host.principal && row.grantId === host.grantId && row.grantVersion === host.grantVersion,
      resolveGuest: request => guests.includes(request.guestId) ? 'ELIGIBLE' : 'INELIGIBLE',
      resolveMeetingPlace: request => request.meetingPlaceId === 'room' ? tower : undefined,
      resolveVisitorValidation: request => access(undefined, arrival).run(scanReader, scanPermission,
        s => s.resolveVisitorValidation(request)),
      // The private owner lookup never calls back into Visits while the Visits transaction is held.
      resolveOutstanding: request => {
        if (request.kind !== 'CLAIM') return resolveService?.(request);
        checks.claimOwner++;
        return workplace().run(claimReader, claimPermission, s => s.resolveOutstandingClaim(request, claimReader));
      },
    }, persistence('visitors-and-parcels', verified));
  }
  const active = (memberId: string) => visits().run(visitorReader, livePermission, s =>
    s.lookupVisitEntitlement({ ...site, memberId }));
  const outstanding = <K extends OutstandingLookup['kind']>(lookup: OutstandingLookup & { kind: K }) =>
    visits().run(visitorReader, statusPermission, s => s.lookupOutstandingVisitEntitlement(lookup));
  async function invite() {
    const visit = await call(visits(), host, 'createVisit', {
      startsAt: new Date(now() - 60_000).toISOString(), endsAt: new Date(now() + 180_000).toISOString(),
      meetingPlaceId: 'room', groupLabel: 'Synthetic visit', invitationId: randomUUID(),
      guests: guests.map(guestId => ({ guestId, channel: 'EMAIL' })),
    });
    assert.equal(visit.members.length, 2);
    return Promise.all(visit.members.map(async member => {
      const row = await active(member.memberId);
      assert.equal(row.visitId, visit.id);
      assert.equal(row.holder, member.guestId);
      assert.equal(row.resource, tower);
      return row;
    }));
  }
  async function scan(memberId: string, presentationRef: string) {
    const live = await active(memberId).catch((error: unknown) => {
      if (error instanceof ServiceError && error.code === 'FORBIDDEN') return undefined;
      throw error;
    });
    const input = { readerId: tower, scanId: randomUUID(), presentationRef };
    return call(access(undefined, live, input), reception, 'validateCampusPass', input);
  }
  async function arrive(memberId: string, presentationRef: string) {
    const proof = await active(memberId);
    const validation = await scan(memberId, presentationRef);
    assert.equal(validation.purpose, 'RECEPTION');
    const result = await call(visits(undefined, proof), reception, 'checkInVisitor', {
      id: proof.visitId, memberId, expectedVersion: proof.version, validationId: validation.validationId,
    });
    assert.equal(result.state, 'ARRIVED');
    return result;
  }
  async function checkout(memberId: string) {
    const proof = await active(memberId);
    const result = await call(visits(), reception, 'checkOutVisitor', {
      id: proof.visitId, memberId, expectedVersion: proof.version,
    });
    assert.equal(result.state, 'CHECKED_OUT');
    return result;
  }
  async function receive(guestId: string) {
    const found = await call(workplace(), reception, 'reportWorkplaceItem', {
      locationId: 'entrance', reportRef: randomUUID(), category: 'Bag', description: 'Synthetic blue bag', kind: 'FOUND',
    });
    const item = await call(workplace(), reception, 'acceptItemCustody', { id: found.id, expectedVersion: found.version });
    assert.equal(item.state, 'HELD');
    matched.set(item.id, guestId);
    return item;
  }
  async function verifyClaim(id: string, expectedVersion: number) {
    return call(workplace(), reception, 'reviewItemClaim', {
      id, expectedVersion, decision: 'VERIFY', decisionRef: 'sample-VERIFY',
    });
  }
  async function returnItem(input: Input<'recordItemReturn'>, operationId: string) {
    const result = await call(workplace(), reception, 'recordItemReturn', input, operationId);
    assert.equal(result.state, 'RETURNED');
    assert.equal((await call(workplace(), reception, 'getWorkplaceItem', { id: result.itemId })).state, 'RETURNED');
    return result;
  }
  return { visits, workplace, access, checks, active, outstanding, invite, scan, arrive, checkout, receive, verifyClaim, returnItem };
}
