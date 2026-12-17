import { isDeepStrictEqual } from 'node:util';
import { matches, type GrantRecord } from '../../../packages/auth-rbac/src/grant.ts';
import type { PilotAuthOptions } from '../auth/store.ts';
import type { CampusSession } from '../runtime/types.ts';
import type { GuestLinkAssignment } from './binding.ts';
import type { PilotVisit } from './proof.ts';

// Server memory only. No payload, guest label, or serialised link can supply
// this attestation. The auth store re-attaches it only to its own exact row.
type Pool = PilotAuthOptions['pool'];
type Binding = {
  origin: string;
  link: GuestLinkAssignment;
  exchange(current: () => Promise<boolean>): Promise<string | undefined>;
  grant(visit: PilotVisit): GrantRecord | undefined;
};
const exchanges = new WeakMap<Pool, Binding>();
const sessions = new WeakMap<GuestLinkAssignment, Binding['grant']>();

export function privacyEnabled() {
  return process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1' &&
    process.env.RMZ_E2E_PRIVACY_GUEST === '1';
}

export function attachPrivacyLink(pool: Pool, binding: Binding) {
  if (!privacyEnabled() || !/^http:\/\/127\.0\.0\.1:\d+$/.test(binding.origin) ||
    exchanges.has(pool)) throw new Error('Invalid guest privacy fixture');
  exchanges.set(pool, binding);
  sessions.set(binding.link, binding.grant);
}

export function privacyLink(pool: Pool, origin: string, row: unknown) {
  const binding = exchanges.get(pool);
  if (binding && privacyEnabled() && binding.origin === origin && isDeepStrictEqual(row, binding.link)) return binding;
}

export function matchesPrivacyVisit(link: GuestLinkAssignment, visit: PilotVisit) {
  return visit.state === 'EXPECTED' && visit.version === link.memberVersion && visit.guestId === link.guestId &&
    visit.memberId === link.memberId && visit.invitationId === link.memberId && visit.visitId === link.visitId &&
    visit.entitlementId === link.entitlementId && visit.towerId === 'desk-a' &&
    visit.grantStartsAtMs === link.start && visit.grantEndsAtMs === link.end;
}

export function privacyGrant(session: CampusSession, visit: PilotVisit, member: GrantRecord) {
  const link = session.guestLink;
  const row = link && sessions.get(link)?.(visit);
  if (link && row && privacyEnabled() && matches(row.authority, member.authority) &&
    session.principal === link.guestId && session.expiresAtMs === link.end && matchesPrivacyVisit(link, visit)) return row;
}
