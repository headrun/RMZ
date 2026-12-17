import { randomBytes } from 'node:crypto';
import type { ActiveParking, Options, VisitorAssignment, VisitorEligibility, VisitorEvidence } from '../src/index.ts';

export const guestSite = { tenant: 'guest-tenant', campus: 'guest-campus' };
export const guestId = 'guest-overlap';
export const signal = new AbortController().signal;
export const at = (ms: number) => new Date(ms).toISOString();
export const memberA = { memberId: 'member-a', visitId: 'visit-a', entitlementId: 'entitlement-a', towerId: 'tower-a' };
export const memberB = { memberId: 'member-b', visitId: 'visit-b', entitlementId: 'entitlement-b', towerId: 'tower-b' };
export const parkingProof: ActiveParking = {
  ...guestSite, guestId, visitId: memberA.visitId, memberId: memberA.memberId, entitlementId: memberA.entitlementId,
  resource: memberA.towerId, resourceId: 'parking-ticket', obligationId: 'parking-obligation',
  openedAt: at(30000), version: 3, expiresAt: at(210000),
};
export const parkingPolicy: VisitorEligibility = {
  ...guestSite, guestId, ...memberA, services: ['PARKING', 'PARKING_PAYMENT'], version: 2, expiresAt: at(400000),
};

export function guestSource() {
  let now = 59000;
  const visitors: NonNullable<Options['visitors']> = [];
  const evidence = new Map<string, VisitorEvidence | boolean>();
  function invite(invitationId: string, assignment: VisitorAssignment) {
    const proof = randomBytes(32).toString('base64url');
    const { memberId, visitId, entitlementId, towerId } = assignment;
    visitors.push({ ...guestSite, uid: guestId, proof, invitationId, expiresAt: 700000, assignment });
    const current = { ...guestSite, visitId, memberId, entitlementId, resource: towerId, version: 1, expiresAt: at(610000) };
    evidence.set(invitationId, assignment.kind === 'VISIT'
      ? { ...current, kind: 'VISITOR', holder: guestId, startsAt: at(10000) }
      : { ...current, kind: assignment.kind, guestId, openedAt: at(35000), checkedOutAt: at(55000),
        resourceId: assignment.kind === 'CLAIM' ? assignment.claimId : assignment.resourceId });
    return { proof: { kind: 'VISITOR', invitationId, proof } } as const;
  }
  function offer(id: string, eligibility?: VisitorEligibility) {
    const current = evidence.get(id);
    if (!current || current === true || current.kind !== 'VISITOR') throw new Error('No active membership');
    evidence.set(id, { ...current, eligibility });
  }
  const first = invite('first', { ...memberA, kind: 'VISIT' });
  const second = invite('second', { ...memberB, kind: 'VISIT' });
  const options: Options = {
    visitors, clock: () => now, visitorActive: request => evidence.get(request.invitationId),
    accounts: [{ uid: guestId, grants: [memberA, memberB].map(({ memberId }) => ({
      tenantId: guestSite.tenant, campusId: guestSite.campus, resourceId: memberId, role: 'visitor', level: 1,
      // Ignore unscoped account powers. A specific assignment controls every guest permission.
      permissions: ['payments-and-finance.createRefund', 'workplace-services.createItemClaim'],
    })) }],
  };
  return { first, second, invite, offer, evidence, options, advance: (ms: number) => { now += ms; } };
}
