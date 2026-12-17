import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { id, operations, type Authority } from '@rmz/contracts';
import { z } from 'zod';
import { createPostgresService } from '../../../services/visitors-and-parcels/src/index.ts';
import { call, privateDb, worker } from '../options/commerce/common.ts';
import { atPilot, iso, site } from '../options/operations/site.ts';
import type { CampusOptions, CampusPersistence, FixtureContext } from '../runtime/types.ts';
import { pilotGuestId } from './guest-client.ts';
import type { PilotOutstanding } from './outstanding.ts';

const s05 = 'visitors-and-parcels';
const desk = 'desk-a';
const list = operations.listExpectedVisitors.permission;
const create = operations.createVisit.permission;
type Policy = Pick<CampusOptions, typeof s05>;
type Store = Pick<CampusPersistence, typeof s05>;
type Assigned = FixtureContext['assigned'];
type Outstanding = (signal?: AbortSignal, link?: GuestLinkAssignment) => Promise<readonly PilotOutstanding[]>;
export const guestAssignment = z.strictObject({
  tenant: z.literal(site.tenant), campus: z.literal(site.campus), guestId: pilotGuestId, hostId: z.uuid(), grantId: id,
  grantVersion: z.int().positive(), visitId: z.uuid(), memberId: z.uuid(), memberVersion: z.int().positive(),
  entitlementId: z.uuid(), meetingPlaceId: z.enum(['lobby-a', 'cafe-a']), start: z.int(), end: z.int(),
}).refine(value => value.start < value.end);

export type GuestLinkAssignment = Readonly<z.output<typeof guestAssignment>>;
export const guestEpoch = (sessionId: string) =>
  createHash('sha256').update('headrun-visit-epoch-v1:').update(sessionId).digest('hex');
export type GuestSessionReader = (visitId: string, memberId: string) => Promise<{
  assignment: GuestLinkAssignment; epoch: string;
} | undefined>;

export function linkHost(link: GuestLinkAssignment) {
  return { ...site, principal: link.hostId, role: 'employee', resource: 'tower-a',
    grantId: link.grantId, grantVersion: link.grantVersion };
}

// The only list query here is scoped to the authenticated host, or to the
// active reception assignment for a scan. Never infer ownership from a guest ID.
export function roster(options: Policy, db: Store, actor: Authority, assigned: Assigned) {
  const active = (candidate: Authority, operation: string) => operation === 'listExpectedVisitors' &&
    isDeepStrictEqual(candidate, actor) && actor.permissions.includes(list) && assigned(actor, list);
  const service = createPostgresService({ ...options[s05], active }, {
    ...db[s05], verify: (who, permission) => permission === list && active(who, 'listExpectedVisitors'),
  });
  return (from: number, until: number, visitId?: string, cursor?: string) => call(service, actor, 'listExpectedVisitors',
    { from: iso(from), until: iso(until), ...(visitId && { visitId }), ...(cursor && { cursor }) });
}

export async function prepareGuestLink(
  options: Policy, db: Store, assigned: Assigned, actor: Authority, request: { id: string; memberId: string },
  outstanding?: Outstanding,
): Promise<GuestLinkAssignment | undefined> {
  if (!atPilot(actor) || actor.role !== 'employee' || actor.resource !== 'tower-a' || actor.shiftId ||
      !z.uuid().safeParse(actor.principal).success || !actor.permissions.includes(create) ||
      !assigned(actor, create) || !assigned(actor, list)) return;
  const now = (options[s05].now ?? Date.now)();
  const response = await roster(options, db, actor, assigned)(now, now + 7 * 86_400_000, request.id);
  const [visit] = response.visits;
  if (response.visits.length !== 1 || visit.hostId !== actor.principal || visit.id !== request.id) return;
  const member = visit.members.find(row => row.memberId === request.memberId);
  if (!member || !['EXPECTED', 'ARRIVED', 'CHECKED_OUT'].includes(member.state)) return;
  // A checked-out member has no entry entitlement. Recover only the identity
  // of that member, then require an independent outstanding owner proof.
  const retired = member.state === 'CHECKED_OUT';
  const permission = s05 + (retired ? '.lookupVisitBinding' : '.lookupVisitEntitlement');
  const reader = worker('visit-worker', desk, [permission]);
  const service = createPostgresService(options[s05], privateDb(db[s05], reader));
  const proof = await service.run(reader, permission, visits => retired
    ? visits.lookupPilotMember({ ...site, visitId: visit.id, guestId: member.guestId, memberId: member.memberId })
    : visits.lookupVisitEntitlement({ ...site, memberId: member.memberId }));
  if (!atPilot(proof) || proof.resource !== desk || proof.visitId !== visit.id || proof.holder !== member.guestId ||
      proof.version !== member.version || proof.startsAt !== visit.startsAt || proof.expiresAt !== visit.endsAt ||
      !assigned(actor, create) || !assigned(actor, list)) return;
  const assignment = Object.freeze(guestAssignment.parse({
    ...site, guestId: proof.holder, hostId: actor.principal, grantId: actor.grantId, grantVersion: actor.grantVersion,
    visitId: visit.id, memberId: member.memberId, memberVersion: proof.version, entitlementId: proof.entitlementId,
    meetingPlaceId: visit.meetingPlaceId, start: Date.parse(visit.startsAt), end: Date.parse(visit.endsAt),
  }));
  if (!retired || await remaining(assignment, outstanding)) return assignment;
}

async function remaining(link: GuestLinkAssignment, outstanding?: Outstanding) {
  const rights = await outstanding?.(undefined, link);
  return rights?.some(proof => proof.memberId === link.memberId && proof.visitId === link.visitId &&
    proof.entitlementId === link.entitlementId && proof.guestId === link.guestId) === true;
}

export function linkedInvitation(options: Policy, db: Store, assigned: Assigned, link: GuestLinkAssignment) {
  const permission = s05 + '.lookupVisitBinding';
  const reader = worker('visit-worker', desk, [permission]);
  const service = createPostgresService(options[s05], privateDb(db[s05], reader));
  const now = options[s05].now ?? Date.now;
  const { start, end, memberId, guestId, visitId, memberVersion } = link;
  const active = () => atPilot(link) && assigned(linkHost(link), create) && start <= now() && now() < end;
  async function lookup() {
    if (!active()) return;
    const proof = await service.run(reader, permission,
      visits => visits.lookupPilotMember({ ...site, visitId, guestId, memberId }));
    if (!atPilot(proof) || proof.resource !== desk || proof.visitId !== visitId || proof.memberId !== memberId ||
      proof.holder !== guestId || proof.entitlementId !== link.entitlementId ||
      Date.parse(proof.startsAt) !== start || Date.parse(proof.expiresAt) !== end || !active()) return;
    // A channel change supersedes an older link. Only normal arrival and
    // checkout transitions may advance the member's version on this session.
    if (proof.state === 'EXPECTED' && proof.version === memberVersion ||
        proof.state === 'ARRIVED' && (proof.version === memberVersion || proof.version === memberVersion + 1) ||
        proof.state === 'CHECKED_OUT' && proof.version >= memberVersion && proof.version <= memberVersion + 2) {
      return proof;
    }
  }
  return { lookup, now, invitationId: memberId, start, end };
}

export async function validateGuestLink(options: Policy, db: Store, assigned: Assigned, link: GuestLinkAssignment,
  outstanding?: Outstanding) {
  const member = await linkedInvitation(options, db, assigned, link).lookup();
  return member?.version === link.memberVersion &&
    (member.state === 'EXPECTED' || member.state === 'ARRIVED' || member.state === 'CHECKED_OUT' && await remaining(link, outstanding));
}
