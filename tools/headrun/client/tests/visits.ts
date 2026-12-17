import { operations } from '@rmz/contracts';
import { grants, remainingGrants } from '../../runtime/grants.ts';
import type { PilotOutstanding, PilotVisit } from '../../visits/index.ts';

const expiresAtMs = Date.now() + 3_600_000;
const identity = {
  visitId: 'visit-1', memberId: 'guest-1', invitationId: 'invitation-1', entitlementId: 'entitlement-1',
  towerId: 'desk-a', grantStartsAtMs: 1, grantEndsAtMs: expiresAtMs,
} as const;
const active = { grantActive: true, sessionActive: true, sessionExpiresAtMs: expiresAtMs };
function envelope(sessionId: string) {
  return {
    sessionId, portal: 'visitor', mfaVerified: false, expiresAtMs, expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

export function activeVisit(sessionId = 'test-guest', version = 1) {
  const login = envelope(sessionId);
  const parkingPayer = { resourceId: 'parking-ticket', obligationId: 'fee-a', parkingVersion: 7 };
  const visit = {
    ...identity, version, state: version === 1 ? 'EXPECTED' : 'ARRIVED',
    campusLabel: 'Test campus', destinationLabel: 'Test lobby', staffedContact: 'Reception',
    services: version === 1 ? ['FOOD', 'PARKING', 'PARKING_PAYMENT']
      : ['FOOD', 'FOOD_PAYMENT', 'PARKING', 'PARKING_PAYMENT'],
    outletIds: ['outlet-a'],
    eligibilityVersion: 1, eligibilityExpiresAtMs: expiresAtMs, route: operations.getIndoorRoute.example.input,
    parkingPayer, parkingId: parkingPayer.resourceId,
  } as const satisfies PilotVisit;
  const authorities = grants(login, visit).map(row => row.authority);
  const [member, desk, payer] = authorities;
  const visitor = {
    ...visit, ...active, grantId: member.grantId, parentGrantId: member.grantId, towerGrantId: desk.grantId,
    parkingPayer: { ...parkingPayer, grantId: payer.grantId, parentGrantId: member.grantId },
  };
  return { ...login, authorities, visitor };
}

export function checkedOut(sessionId = 'test-guest') {
  const login = envelope(sessionId);
  const resources = ['ORDER', 'CLAIM', 'PARKING_PAYMENT', 'RETURN'] as const;
  const authorities: ReturnType<typeof remainingGrants>[number]['authority'][] = [];
  const outstandingVisitor = resources.map((kind, index) => {
    const proof: PilotOutstanding = {
      ...identity, kind, tenant: 'headrun', campus: 'headrun-pilot', guestId: 'pilot-visitor', resource: identity.towerId,
      resourceId: 'resource-' + index, version: index + 1, openedAt: new Date(1).toISOString(),
      checkedOutAt: new Date(2).toISOString(), expiresAt: login.expiresAt,
    };
    const grants = remainingGrants(login, proof).map(row => row.authority);
    authorities.push(...grants);
    return { ...identity, ...active, kind, resourceId: proof.resourceId, version: proof.version,
      grantId: grants[0].grantId, ...(grants[1] && { towerGrantId: grants[1].grantId }) };
  });
  return { ...login, authorities, outstandingVisitor };
}
