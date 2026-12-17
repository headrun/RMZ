import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations } from '@rmz/contracts';
import { matches, type GrantRecord } from '../../../packages/auth-rbac/src/grant.ts';
import { createPostgresService, isVisitorGrant, type VisitorActive } from '../../../services/identity-and-tenancy/src/index.ts';
import type { PilotAuthOptions } from '../auth/store.ts';
import { atPilot, site } from '../options/operations/site.ts';
import { visitorGrantId } from '../runtime/grants.ts';
import type { CampusOptions, CampusPersistence, FixtureContext } from '../runtime/types.ts';
import { guestStore } from './guest-store.ts';
import { attachPrivacyLink, matchesPrivacyVisit, privacyEnabled } from './privacy-binding.ts';
import { liveVisit, privacySeed, reservePrivacyGuest } from './proof.ts';

const identity = 'identity-and-tenancy';
type Auth = Required<Pick<PilotAuthOptions, 'pool' | 'secret' | 'origin'>>;

// Loaded only for one isolated browser-stack case. The normal sign-in adapter
// still requires its exact employee/admin directory. A fresh S01 database
// provisions the single visit account at first use, before any other login.
export function guestPrivacy(options: CampusOptions, db: CampusPersistence, context: FixtureContext) {
  if (!privacyEnabled() || !context.testScenarios) throw new Error('Guest privacy disabled');
  reservePrivacyGuest(options['visitors-and-parcels']);
  let active: VisitorActive | undefined;
  options[identity].visitorActive = request => active?.(request);
  let issued = false;
  return async function privacyInvitation(auth: Auth) {
    if (issued || !privacyEnabled() || !/^http:\/\/127\.0\.0\.1:\d+$/.test(auth.origin)) {
      throw new Error('Guest privacy invitation unavailable');
    }
    issued = true;
    const seed = await privacySeed(options, db, context.assigned);
    if (!seed) throw new Error('No live S05 assignment');
    const { link, proof, lookup } = seed;
    const { memberId, visitId, entitlementId, resource: towerId } = proof;
    const grantId = visitorGrantId(proof);
    const visitor = { ...site, uid: proof.holder, invitationId: memberId,
      assignment: { kind: 'VISIT' as const, memberId, visitId, entitlementId, towerId } };
    const token = randomBytes(32).toString('base64url');
    let attached: GrantRecord | undefined;

    // Every public read and write must still pass the host's cookie check,
    // visitorCurrent at both hops and commit, and S01's own live session lookup.
    // The S01 grant version is 1. Arrival rotates the S05 grant and deliberately
    // retires privacy instead of mapping a new grant back to an older one.
    active = request => {
      const visit = context.visitor;
      const actor = context.visitorAuthority?.();
      if (privacyEnabled() && attached && isDeepStrictEqual(request, visitor) &&
        liveVisit(visit) && matchesPrivacyVisit(link, visit) && actor && matches(attached.authority, actor)) return proof;
    };

    async function exchange(current: () => Promise<boolean>) {
      const fresh = async () => privacyEnabled() && !attached && await current() &&
        isDeepStrictEqual(await lookup(), proof);
      if (!await fresh()) return;
      const correlationId = randomUUID();
      const operationId = randomUUID();
      const bootstrap = operations.verifySignIn.permission;
      let accepted: GrantRecord | undefined;
      const service = createPostgresService({
        ...options[identity],
        accounts: [...(options[identity].accounts ?? []), { uid: visitor.uid, grants: [{
          tenantId: site.tenant, campusId: site.campus, role: 'visitor', level: 1, grantId,
          resourceId: memberId, startsAt: link.start, endsAt: link.end,
        }] }],
        narrowSessionGrantIds: [grantId],
        visitors: [{ ...visitor, proof: token, expiresAt: link.end }],
        visitorActive: request => isDeepStrictEqual(request, visitor) ? proof : undefined,
        onSession(records, completion) {
          const { result } = completion;
          const row = records.find(item => item.authority.grantId === grantId);
          if (!atPilot(completion) || completion.correlationId !== correlationId || completion.operationId !== operationId ||
            result.uid !== visitor.uid || Date.parse(result.expiresAt) !== link.end ||
            !isVisitorGrant(row) || row.kind !== 'VISIT' || row.memberId !== memberId || row.visitId !== visitId ||
            row.entitlementId !== entitlementId || row.towerId !== towerId || row.invitationId !== memberId ||
            row.version !== proof.version || !row.sessionActive || !row.grantActive || row.mfaVerified ||
            row.adminAccount || row.level !== 1 || row.grantStartsAtMs !== link.start ||
            row.grantEndsAtMs !== link.end || row.sessionExpiresAtMs !== link.end) return;
          const a = row.authority;
          const permissions = [operations.getConsentChoices.permission, operations.setConsentChoice.permission,
            operations.getIdentityOperation.permission];
          if (atPilot(a) && a.sessionId === result.sessionId && a.principal === visitor.uid && !a.shiftId &&
            a.resource === memberId && a.grantVersion === proof.version &&
            permissions.every(permission => a.permissions.includes(permission))) {
            accepted = { ...row, authority: { ...a, permissions } };
          }
        },
      }, {
        ...db[identity],
        verify: (actor, permission) => permission === bootstrap && isDeepStrictEqual(actor, {
          ...site, role: 'bootstrap', principal: 'bootstrap', sessionId: 'bootstrap', resource: 'bootstrap',
          grantId: 'bootstrap', grantVersion: 0, permissions: [bootstrap],
        }) && fresh(),
      });
      const { result } = operations.verifySignIn.output.parse(await service.dispatch({
        ...site, domain: identity, operation: 'verifySignIn', correlationId, operationId,
        input: { proof: { kind: 'VISITOR', invitationId: memberId, proof: token } },
      }));
      if (!accepted || result.state !== 'SIGNED_IN' || result.sessionId !== accepted.authority.sessionId || !await fresh()) return;
      attached = accepted;
      return attached.authority.sessionId;
    }
    attachPrivacyLink(auth.pool, { origin: auth.origin, link, exchange, grant: visit => liveVisit(visit) ? attached : undefined });
    const invitation = await guestStore(auth, auth.origin).issue(link);
    if (!invitation) throw new Error('Guest privacy invitation unavailable');
    return invitation.url;
  };
}
