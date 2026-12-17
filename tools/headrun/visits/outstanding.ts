import { isDeepStrictEqual } from 'node:util';
import { operations, type Input } from '@rmz/contracts';
import { createPostgresService, type OutstandingVisitEntitlement } from '../../../services/visitors-and-parcels/src/index.ts';
import { desk, privateDb, worker } from '../options/commerce/common.ts';
import { assignment, site } from '../options/operations/site.ts';
import type { FixtureContext } from '../runtime/types.ts';
import { linkedInvitation, linkHost, type GuestLinkAssignment } from './binding.ts';
import { ownerReaders, type Options, type OwnerReaders, type Stores } from './owners.ts';
import { dailyInvitation, directories, ifEligible } from './proof.ts';

type Lookup = Input<'getOutstandingVisitService'>;
export type PilotOutstanding = Readonly<OutstandingVisitEntitlement & {
  invitationId: string; towerId: 'desk-a'; grantStartsAtMs: number; grantEndsAtMs: number;
}>;

type Binding = {
  now(): number;
  read(): Promise<OutstandingVisitEntitlement | undefined>;
  readers: OwnerReaders;
};
const bindings = new WeakMap<PilotOutstanding, Binding>();

export function outstandingReaders(proof?: PilotOutstanding) {
  if (!proof) return;
  const binding = bindings.get(proof);
  if (!binding || binding.now() < proof.grantStartsAtMs || binding.now() >= proof.grantEndsAtMs) return;
  return binding.readers;
}

export async function outstandingCurrent(proof: PilotOutstanding, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const binding = bindings.get(proof);
  if (!binding || !outstandingReaders(proof)) return false;
  const value = await binding.read();
  signal?.throwIfAborted();
  const { invitationId: _invitation, towerId: _tower, grantStartsAtMs: _start, grantEndsAtMs: _end, ...expected } = proof;
  if (value && isDeepStrictEqual(value, expected) && outstandingReaders(proof)) return true;
  bindings.delete(proof);
  return false;
}

/** Per-host owner routes. A checked-out member is only a search key. S05
 * verifies each exact open resource against its owner before minting a grant. */
export function visitorServices(options: Options, db: Stores, assigned: FixtureContext['assigned']) {
  const policy = options['visitors-and-parcels'];
  const readers = ownerReaders(options, db);
  directories.set(policy, readers);
  const now = policy.now ?? Date.now;
  const permission = 'visitors-and-parcels.lookupOutstandingVisitEntitlement';
  const actor = worker('visit-worker', desk, [permission]);
  const service = createPostgresService({ ...policy, resolveOutstanding: readers.resolveOutstanding },
    privateDb(db['visitors-and-parcels'], actor));
  const host = assignment('employee', 'tower-a');
  let reference: Awaited<ReturnType<typeof dailyInvitation>>;

  async function outstandingVisits(signal?: AbortSignal, link?: GuestLinkAssignment): Promise<readonly PilotOutstanding[]> {
    signal?.throwIfAborted();
    if (!link && (!reference || reference.end <= now() || now() < reference.start)) {
      reference = await ifEligible(() => dailyInvitation(options, db, assigned));
    }
    const day = link ? linkedInvitation(options, db, assigned, link) : reference;
    if (!day) return [];
    const member = await ifEligible(day.lookup);
    if (!member || member.state !== 'CHECKED_OUT' || !member.checkedOutAt) return [];
    signal?.throwIfAborted();
    const { claimIds, orderIds, sessions } = await readers.candidates({ ...member, guestId: link?.guestId });
    const { visitId: id, memberId, entitlementId } = member;
    const requests: Lookup[] = [];
    for (const resourceId of claimIds) requests.push({ id, memberId, kind: 'CLAIM', resourceId });
    for (const resourceId of orderIds) requests.push({ id, memberId, kind: 'ORDER', resourceId });
    for (const { id: resourceId } of sessions) {
      requests.push({ id, memberId, kind: 'PARKING_PAYMENT', resourceId }, { id, memberId, kind: 'RETURN', resourceId });
    }
    const proofs: PilotOutstanding[] = [];
    for (const request of requests) {
      signal?.throwIfAborted();
      const read = async () => {
        if (!assigned(link ? linkHost(link) : host, operations.createVisit.permission) || now() < day.start || now() >= day.end) return;
        return ifEligible(() => service.run(actor, permission, s => s.lookupOutstandingVisitEntitlement({
          ...site, ...request, guestId: member.holder,
        })));
      };
      const evidence = await read();
      if (!evidence || evidence.entitlementId !== entitlementId || evidence.checkedOutAt !== member.checkedOutAt
        || evidence.resource !== desk || evidence.memberId !== memberId || evidence.visitId !== id) continue;
      const proof = Object.freeze({
        ...evidence, invitationId: day.invitationId, towerId: desk, grantStartsAtMs: Date.parse(evidence.checkedOutAt),
        grantEndsAtMs: Math.min(day.end, Date.parse(evidence.expiresAt)),
      });
      bindings.set(proof, { read, now, readers });
      if (outstandingReaders(proof)) proofs.push(proof);
    }
    signal?.throwIfAborted();
    return proofs;
  }
  return { outstandingVisits, resolveOutstanding: readers.resolveOutstanding };
}
