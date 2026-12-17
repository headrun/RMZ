import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority, type Input } from '@rmz/contracts';
import { z } from 'zod';
import { ServiceError } from '../../../packages/service-runtime/src/index.ts';
import { createPostgresService } from '../../../services/visitors-and-parcels/src/index.ts';
import { privateDb, worker } from '../options/commerce/common.ts';
import { assignment, atPilot, iso, site } from '../options/operations/site.ts';
import type { CampusOptions, CampusPersistence, FixtureContext } from '../runtime/types.ts';
import { guestAssignment, guestEpoch, linkedInvitation, roster, type GuestLinkAssignment, type GuestSessionReader } from './binding.ts';
import { seedMatchedItem } from './item.ts';
import type { OwnerReaders } from './owners.ts';
import { privacyEnabled } from './privacy-binding.ts';

export type VisitResources = Readonly<{
  parkingId?: string;
  parkingPayer?: Readonly<{ resourceId: string; parkingVersion: number; obligationId: string }>;
  claimId?: string;
  orderIds?: readonly string[];
}>;

export type PilotVisit = VisitResources & Readonly<{
  guestId?: string;
  visitId: string;
  memberId: string;
  entitlementId: string;
  invitationId: string;
  towerId: 'desk-a';
  state: 'EXPECTED' | 'ARRIVED';
  version: number;
  grantStartsAtMs: number;
  grantEndsAtMs: number;
  campusLabel: string;
  destinationLabel: string;
  staffedContact: string;
  route: Input<'getIndoorRoute'>;
  services: readonly ('FOOD' | 'FOOD_PAYMENT' | 'PARKING' | 'PARKING_PAYMENT')[];
  outletIds: readonly ['outlet-a'];
  eligibilityVersion: number;
  eligibilityExpiresAtMs: number;
  matchedItemId?: string;
}>;

const permission = 'visitors-and-parcels.lookupVisitBinding';
const host = assignment('employee', 'tower-a');
export const guest = 'pilot-visitor';
const desk = 'desk-a';
const ist = 330 * 60_000;
const day = 86_400_000;
type Owners = 'visitors-and-parcels' | 'workplace-services';
type Reader = {
  now(): number;
  read(): Promise<PilotVisit | undefined>;
  latest: number;
  closed: boolean;
  readers?: OwnerReaders;
  epoch?: string;
  activeSession?(): Promise<boolean>;
};

// Deserialising a browser projection never gives it a private writer binding.
const sources = new WeakMap<PilotVisit, Reader>();
export const directories = new WeakMap<CampusOptions['visitors-and-parcels'], OwnerReaders>();

export function liveVisit(visit?: PilotVisit): visit is PilotVisit {
  if (!visit) return false;
  const owner = sources.get(visit);
  if (!owner || owner.closed || owner.latest !== visit.version) return false;
  const now = owner.now();
  return visit.grantStartsAtMs <= now && now < visit.grantEndsAtMs;
}

export function readersFor(visit: PilotVisit) {
  return liveVisit(visit) ? sources.get(visit)?.readers : undefined;
}

export async function ifEligible<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof ServiceError && ['FORBIDDEN', 'EXPIRED', 'NOT_FOUND'].includes(error.code))) throw error;
  }
}

async function read(owner: Reader, withResources = false): Promise<PilotVisit | undefined> {
  if (owner.closed) return;
  let projection = await ifEligible(owner.read);
  if (!projection) {
    owner.closed = true;
    return;
  }
  // Never hold S05 while discovering IDs in another writer. The final read
  // prevents an intervening checkout from preserving an active projection.
  if (withResources && owner.readers) {
    const resources = await owner.readers.activeResources(projection);
    const current = await read(owner);
    if (!current || current.version !== projection.version) return;
    projection = Object.freeze({ ...current, ...resources });
  }
  if (owner.closed || owner.latest > projection.version) return;
  owner.latest = projection.version;
  sources.set(projection, owner);
  return projection;
}

export async function refreshVisitor(visit: PilotVisit, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const owner = sources.get(visit);
  if (!owner || owner.now() >= visit.grantEndsAtMs) return;
  const fresh = await read(owner, true);
  signal?.throwIfAborted();
  return fresh;
}

// Called inside other service transactions. Only S05 may be consulted here.
export async function visitorCurrent(visit: PilotVisit, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const owner = sources.get(visit);
  const fresh = owner && liveVisit(visit) && await read(owner);
  signal?.throwIfAborted();
  return !!fresh && fresh.version === visit.version && liveVisit(visit) &&
    (!owner.activeSession || await owner.activeSession());
}

/** The replay recovers identifiers only. A separate S05 worker reads the
 * original pilot member, current state and host, including on cold restart. */
export async function dailyInvitation(
  options: Pick<CampusOptions, Owners>, persistence: Pick<CampusPersistence, Owners>,
  assigned: FixtureContext['assigned'],
) {
  const policy = options['visitors-and-parcels'];
  const now = policy.now ?? Date.now;
  const start = Math.floor((now() + ist) / day) * day - ist;
  const end = start + day;
  const invitationId = 'headrun-pilot-visit-' + iso(start + ist).slice(0, 10);
  return seedInvitation(options, persistence, assigned, guest, invitationId, start, end);
}

const privacyVisits = new WeakMap<CampusOptions['visitors-and-parcels'], string>();
const privacyHolder = 'guest-250';

export function reservePrivacyGuest(policy: CampusOptions['visitors-and-parcels']) {
  const { resolveGuest } = policy;
  if (!privacyEnabled() || !resolveGuest) throw new Error('Guest privacy disabled');
  policy.resolveGuest = request => request.guestId === privacyHolder && privacyVisits.has(policy)
    ? 'INELIGIBLE' : resolveGuest(request);
}

// Only this dedicated, disposable campus reserves the last synthetic contact.
// The ordinary roster cannot reuse it, including on another invitation.
export async function privacySeed(
  options: Pick<CampusOptions, Owners>, persistence: Pick<CampusPersistence, Owners>,
  assigned: FixtureContext['assigned'],
) {
  const policy = options['visitors-and-parcels'];
  if (!privacyEnabled() || privacyVisits.has(policy)) return;
  const start = (policy.now ?? Date.now)() - 1000;
  const end = start + 10 * 60_000;
  const source = await seedInvitation(options, persistence, assigned, privacyHolder, 'privacy-' + randomUUID(), start, end);
  if (!source) return;
  const proof = await source.lookup();
  if (!proof || proof.state !== 'EXPECTED' || proof.version !== 1) return;
  privacyVisits.set(policy, proof.visitId);
  // The fixture host is the existing pilot employee, never a caller-supplied
  // UUID. Keep the public named-host schema and its validation unchanged.
  const schema = guestAssignment.safeExtend({
    hostId: z.literal(host.principal), guestId: z.literal(privacyHolder), memberVersion: z.literal(1),
    grantId: z.literal(host.grantId), grantVersion: z.literal(host.grantVersion), meetingPlaceId: z.literal('lobby-a'),
  });
  const link = Object.freeze(schema.parse({
    ...site, hostId: host.principal, grantId: host.grantId, grantVersion: host.grantVersion,
    guestId: proof.holder, visitId: proof.visitId, memberId: proof.memberId, memberVersion: proof.version,
    entitlementId: proof.entitlementId, meetingPlaceId: 'lobby-a', start, end,
  }));
  return { link, proof, lookup: source.lookup };
}

async function seedInvitation(
  options: Pick<CampusOptions, Owners>, persistence: Pick<CampusPersistence, Owners>,
  assigned: FixtureContext['assigned'], holder: string, invitationId: string, start: number, end: number,
) {
  const policy = options['visitors-and-parcels'];
  const now = policy.now ?? Date.now;
  const create = operations.createVisit.permission;
  const employee: Authority = { ...host, sessionId: 'seed-' + invitationId, permissions: [create] };
  const worker: Authority = {
    ...assignment('visit-worker', desk), sessionId: randomUUID(), permissions: [permission],
  };
  const active = (actor: Authority, action: string) => action === 'createVisit'
    && isDeepStrictEqual(actor, employee) && assigned(host, create);
  if (!active(employee, 'createVisit')) return;
  const service = createPostgresService({ ...policy, active }, {
    ...persistence['visitors-and-parcels'],
    verify: (actor, action) => action === create ? active(actor, 'createVisit')
      : action === permission && isDeepStrictEqual(actor, worker) && assigned(host, create),
  });
  const input: Input<'createVisit'> = {
    invitationId, meetingPlaceId: 'lobby-a', startsAt: iso(start), endsAt: iso(end),
    guests: [{ guestId: holder, channel: 'EMAIL' }],
  };
  // S05 queues an intent only. No invitation transport runs here.
  const created = operations.createVisit.output.parse(await service.dispatch({
    ...site, domain: 'visitors-and-parcels', operation: 'createVisit', authority: employee,
    input, operationId: 'invite-' + invitationId, correlationId: randomUUID(),
  }));
  const [member] = created.members;
  if (created.members.length !== 1 || member.guestId !== holder || member.state !== 'EXPECTED') return;
  const memberId = member.memberId;
  let entitlement: string | undefined;
  const lookup = async () => {
    const proof = await service.run(worker, permission, visits => visits.lookupPilotMember({
      ...site, memberId, visitId: created.id, guestId: holder,
    }));
    if (!atPilot(proof) || proof.holder !== holder || proof.visitId !== created.id
      || proof.memberId !== memberId || proof.resource !== desk || !proof.entitlementId
      || (entitlement && proof.entitlementId !== entitlement) || proof.version < member.version
      || proof.startsAt !== input.startsAt || proof.expiresAt !== input.endsAt || now() < start || now() >= end) return;
    entitlement = proof.entitlementId;
    return proof;
  };
  return { lookup, now, invitationId, start, end };
}

export async function seedOperations(
  options: Pick<CampusOptions, Owners>, persistence: Pick<CampusPersistence, Owners>,
  assigned: FixtureContext['assigned'], link?: GuestLinkAssignment, sessionId?: string,
  parking?: { epoch: string; current(): Promise<boolean> },
): Promise<PilotVisit | undefined> {
  if (link && !parking && !z.uuid().safeParse(sessionId).success) return;
  const binding = link ? linkedInvitation(options, persistence, assigned, link)
    : await dailyInvitation(options, persistence, assigned);
  if (!binding) return;
  const { now, invitationId, start, end, lookup } = binding;
  const destination = link?.meetingPlaceId ?? 'lobby-a';
  let matchedItemId: string | undefined;
  const owner: Reader = {
    now, latest: 0, closed: false,
    readers: parking ? undefined : directories.get(options['visitors-and-parcels']),
    epoch: parking?.epoch ?? (link && sessionId ? guestEpoch(sessionId) : undefined),
    activeSession: parking?.current,
    async read() {
      const proof = await lookup();
      if (!proof || (proof.state !== 'EXPECTED' && proof.state !== 'ARRIVED')) return;
      return Object.freeze({
        ...(link && { guestId: proof.holder }),
        visitId: proof.visitId, memberId: proof.memberId, invitationId, entitlementId: proof.entitlementId, towerId: desk,
        state: proof.state, version: proof.version, grantStartsAtMs: start, grantEndsAtMs: end, campusLabel: 'Headrun Pilot',
        destinationLabel: destination === 'cafe-a' ? 'Courtyard café' : 'Tower A · Lobby A',
        staffedContact: 'Pilot reception · Tower A lobby. For a real emergency, contact local emergency services directly.',
        route: Object.freeze({ fromLocationId: 'lift-a', toLocationId: destination, stepFree: true, mapVersion: 1 }),
        // S06 binds a cart to the original grant. Check-in rotates it, so
        // visitors may browse before reception and only order after arrival.
        services: Object.freeze([
          ...(!parking ? ['FOOD'] as const : []), ...(!parking && proof.state === 'ARRIVED' ? ['FOOD_PAYMENT'] as const : []),
          'PARKING' as const, ...(!parking ? ['PARKING_PAYMENT'] as const : []),
        ]),
        outletIds: Object.freeze(['outlet-a'] as const),
        eligibilityVersion: 1, eligibilityExpiresAtMs: end, ...(matchedItemId && { matchedItemId }),
      } satisfies PilotVisit);
    },
  };
  if (parking) return read(owner);
  if (!await read(owner)) return;
  // Linked invitations use a different opaque reference per member, even
  // when two members' sample contact labels coincide.
  matchedItemId = await seedMatchedItem(invitationId, options['workplace-services'], persistence['workplace-services'], assigned);
  return read(owner, true);
}

// The parking reader may present only a member reference. S05 selects the
// visit and the host writer confirms a current redeemed link for that member.
export async function readParkingGuest(
  options: Pick<CampusOptions, Owners>, persistence: Pick<CampusPersistence, Owners>,
  assigned: FixtureContext['assigned'], memberId: string, reader?: GuestSessionReader,
) {
  if (!reader || !z.uuid().safeParse(memberId).success) return;
  const operation = 'visitors-and-parcels.lookupVisitEntitlement';
  const actor = worker('visit-worker', desk, [operation]);
  const service = createPostgresService(options['visitors-and-parcels'],
    privateDb(persistence['visitors-and-parcels'], actor));
  return ifEligible(async () => {
    const found = await service.run(actor, operation,
      visits => visits.lookupVisitEntitlement({ ...site, memberId }));
    if (!atPilot(found) || found.resource !== desk || found.memberId !== memberId) return;
    const proof = await reader(found.visitId, memberId);
    if (!proof || proof.assignment.guestId !== found.holder ||
      proof.assignment.entitlementId !== found.entitlementId) return;
    return seedOperations(options, persistence, assigned, proof.assignment, undefined, {
      epoch: proof.epoch, current: async () => (await reader(found.visitId, memberId))?.epoch === proof.epoch,
    });
  });
}

// A request-local desk projection can validate a reader, never mint a pass.
// Keep the worker's S05 transaction outside the S03/S05 check-in locks.
export type ReceptionVisit = Readonly<Pick<PilotVisit, 'guestId' | 'memberId' | 'entitlementId' |
  'version' | 'grantStartsAtMs' | 'grantEndsAtMs' | 'towerId'>>;
type DeskProof = { epoch: string; arrivalFrom?: number; observed: boolean; current(): boolean; activeSession(): Promise<boolean> };
const verified = new WeakMap<ReceptionVisit, DeskProof>();
export function visitEpoch(visit: ReceptionVisit) {
  return verified.get(visit)?.epoch ?? sources.get(visit as PilotVisit)?.epoch;
}
// A second reception reader can finish an in-flight check-in using the
// original, still-bound presentation. No other transition can qualify.
export function receiptVersion(visit: ReceptionVisit) {
  const proof = verified.get(visit);
  if (proof) return proof.arrivalFrom;
  const original = visit as PilotVisit;
  return sources.has(original) && original.state === 'ARRIVED' ? original.version - 1 : undefined;
}
export function liveReception(visit: ReceptionVisit) {
  const proof = verified.get(visit);
  if (!proof || !proof.current()) return false;
  proof.observed = true;
  return true;
}
// Called before commit while S03/S05 is locked. Only the isolated auth
// writer is queried here, and only for the exact observed presentation.
export async function receptionCurrent(rows: readonly ReceptionVisit[]) {
  for (const visit of rows) {
    const proof = verified.get(visit);
    if (!proof || proof.observed && (!proof.current() || !await proof.activeSession())) return false;
  }
  return true;
}

export async function receptionVisits(
  options: Pick<CampusOptions, 'visitors-and-parcels'>,
  persistence: Pick<CampusPersistence, 'visitors-and-parcels'>,
  actor: Authority, assigned: FixtureContext['assigned'], reader?: GuestSessionReader,
): Promise<readonly ReceptionVisit[]> {
  const gate = process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1' &&
    actor.role === 'guard' && actor.resource === 'gate-a';
  const current = () => atPilot(actor) && !!actor.shiftId && assigned(actor, operations.validateCampusPass.permission)
    && (gate ? assigned(actor, operations.resolveVisitorScan.permission) :
      actor.role === 'reception' && actor.resource === desk && assigned(actor, operations.listExpectedVisitors.permission));
  if (!reader || !current()) return [];
  const policy = options['visitors-and-parcels'];
  const now = policy.now ?? Date.now;
  const instant = now();
  const targets = new Map<string, { memberId: string; guestId: string; visitId: string }>();
  if (gate) {
    // The gate can validate a presentation. It has no public roster permission.
    const action = 'visitors-and-parcels.readerTargets';
    const source: Authority = { ...assignment('visit-worker', desk), sessionId: randomUUID(), permissions: [action] };
    const index = createPostgresService(policy, {
      ...persistence['visitors-and-parcels'],
      verify: (candidate, requested) => requested === action && isDeepStrictEqual(candidate, source) && current(),
    });
    const rows = await index.run(source, action, visits => visits.readerTargets());
    for (const row of rows) if (row.guestId !== guest) targets.set(row.memberId, row);
  } else {
    const list = roster(options, persistence, actor, assigned);
    let cursor: string | undefined;
    do {
      const page = await list(instant, instant + 1, undefined, cursor);
      for (const visit of page.visits) {
        if (visit.hostId === host.principal && privacyVisits.get(policy) !== visit.id) continue;
        for (const member of visit.members) {
          if (member.state === 'EXPECTED' || member.state === 'ARRIVED') {
            targets.set(member.memberId, { memberId: member.memberId, guestId: member.guestId, visitId: visit.id });
          }
        }
      }
      cursor = page.nextCursor;
    } while (cursor && current());
  }
  if (!targets.size || !current()) return [];
  const worker: Authority = {
    ...assignment('visit-worker', desk), sessionId: randomUUID(), permissions: [permission],
  };
  const service = createPostgresService(policy, {
    ...persistence['visitors-and-parcels'],
    verify: (candidate, action) => action === permission && isDeepStrictEqual(candidate, worker) && current(),
  });
  const result = await service.run(worker, permission, visits => {
    const active: (ReceptionVisit & { arrived: boolean })[] = [];
    for (const target of targets.values()) {
      try {
        const proof = visits.lookupPilotMember({ ...site, ...target });
        if (proof.state !== 'EXPECTED' && proof.state !== 'ARRIVED') continue;
        const visit = Object.freeze({
          guestId: proof.holder, memberId: proof.memberId, entitlementId: proof.entitlementId, arrived: proof.state === 'ARRIVED',
          version: proof.version, grantStartsAtMs: Date.parse(proof.startsAt),
          grantEndsAtMs: Date.parse(proof.expiresAt), towerId: desk,
        });
        active.push(visit);
      } catch (error) {
        if (!(error instanceof ServiceError && ['FORBIDDEN', 'EXPIRED', 'NOT_FOUND'].includes(error.code))) throw error;
      }
    }
    return active;
  });
  if (!current()) return [];
  // The durable reader clones its return value at the transaction boundary.
  // Only these committed rows may satisfy a reader's synchronous eligibility check.
  const bound: ReceptionVisit[] = [];
  for (const visit of result) {
    if (!current()) return [];
    const target = targets.get(visit.memberId)!;
    const session = await reader(target.visitId, target.memberId);
    if (!session || session.assignment.guestId !== visit.guestId ||
        session.assignment.entitlementId !== visit.entitlementId ||
        session.assignment.memberVersion > visit.version ||
        visit.version > session.assignment.memberVersion + 1) continue;
    Object.freeze(visit);
    verified.set(visit, {
      epoch: session.epoch, observed: false,
      arrivalFrom: visit.arrived && session.assignment.memberVersion === visit.version - 1
        ? session.assignment.memberVersion : undefined,
      current: () => current() && visit.grantStartsAtMs <= now() && now() < visit.grantEndsAtMs,
      activeSession: async () => (await reader(target.visitId, target.memberId))?.epoch === session.epoch,
    });
    bound.push(visit);
  }
  return Object.freeze(bound);
}
