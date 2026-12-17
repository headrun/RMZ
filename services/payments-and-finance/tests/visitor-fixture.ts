import type { Authority } from '@rmz/contracts';
import type { Source, VisitorPaymentEvidence } from '../src/index.ts';

export const member = {
  memberId: 'visit-member', visitId: 'visit-08', entitlementId: 'entry-id', towerId: 'tower-1',
};

// Independent writer snapshots. Requests never populate or amend these records.
export function proof(a: Authority, source: Source, now: number, outstanding = false): VisitorPaymentEvidence {
  const { tenant, campus, sourceId, grossPaise, payerId: guestId, obligationId } = source;
  const { memberId, visitId, entitlementId, towerId: resource } = source.visit!;
  const scope = { tenant, campus, resource, visitId, memberId, entitlementId };
  const stamp = (ms: number) => new Date(now + ms).toISOString();
  const startsAt = stamp(-10000), openedAt = stamp(-5000), expiresAt = stamp(60000);
  const grant = {
    authority: structuredClone(a), ...member, invitationId: 'invite', grantActive: true, sessionActive: true,
    version: 1, grantStartsAtMs: now - 10000, grantEndsAtMs: now + 60000, sessionExpiresAtMs: now + 60000,
  };
  const eligibility = { eligibilityVersion: 1, eligibilityExpiresAtMs: now + 30000 };
  const active = { ...scope, startsAt, expiresAt, kind: 'VISITOR' as const, holder: guestId, version: 1 };
  if (source.sourceType === 'FOOD') return {
    grant: { ...grant, ...eligibility, services: ['FOOD', 'FOOD_PAYMENT'], kind: 'VISIT', outletIds: [source.partnerId!] },
    entitlement: active,
    owner: { ...member, tenant, campus, guestId, grossPaise, expiresAt, version: 1, status: 'AWAITING_FUNDING',
      outletId: source.partnerId!, orderId: sourceId },
  };
  const ticket = { ...scope, resourceId: sourceId, guestId, openedAt, expiresAt, version: 1 };
  return {
    grant: outstanding ? { ...grant, kind: 'PARKING_PAYMENT', resourceId: sourceId } : {
      ...grant, ...eligibility, parentGrantId: 'parent', services: ['PARKING_PAYMENT'], kind: 'VISIT_PARKING_PAYMENT',
      resourceId: sourceId, obligationId, parkingVersion: 1,
    },
    entitlement: outstanding ? { ...ticket, kind: 'PARKING_PAYMENT', checkedOutAt: stamp(0) } : active,
    owner: { ...ticket, payer: 'VISITOR', obligationId: obligationId!, state: 'REQUESTED',
      feePaise: grossPaise, benefitPaise: 0, cashPaise: grossPaise },
  };
}
