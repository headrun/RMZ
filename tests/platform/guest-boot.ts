import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority } from '@rmz/contracts';
import type { Pool } from '../../packages/db-core/src/index.ts';
import type { Deployment } from '../../packages/platform-runtime/src/index.ts';

const probes = {
  'identity-and-tenancy': 'verifySignIn',
  mobility: 'getParkingSession',
  'food-ordering': 'getOutletMenu',
  'payments-and-finance': 'createPaymentIntent',
} as const;
type GuestService = keyof typeof probes;

export function hasGuestProbe(service: string): service is GuestService {
  return Object.hasOwn(probes, service);
}

// Exercise the real HTTP and PostgreSQL paths with valid synthetic workload
// and guest grants but no owner evidence. No provider may be reached.
export async function checkGuestBoot(service: GuestService, pool: Pool) {
  const { createServiceApp } = await import('../../packages/platform-runtime/src/index.ts');
  const { createAuthorizer, createTokenIssuer } = await import('../../packages/auth-rbac/src/index.ts');
  const now = Date.parse('2026-12-16T10:00:00Z');
  const operation = probes[service];
  const { permission, method } = operations[operation];
  const site = { tenant: 'tenant-a', campus: 'campus-a' };
  const visit = { towerId: 'tower-a', memberId: 'member-a', visitId: 'visit-a', entitlementId: 'entry-a' };
  const guest: Authority = {
    ...site, principal: 'guest-a', role: 'visitor', resource: visit.memberId,
    sessionId: 'session-a', grantId: 'grant-a', grantVersion: 1, permissions: [permission],
  };
  const invitationId = randomUUID();
  const proof = randomBytes(32).toString('base64url');
  const requests = {
    verifySignIn: { proof: { kind: 'VISITOR', invitationId, proof } },
    getParkingSession: { id: 'parking-a' },
    getOutletMenu: { id: 'outlet-a' },
    createPaymentIntent: { sourceType: 'FOOD', sourceId: 'order-a' },
  };
  const bootstrap = operation === 'verifySignIn';
  const record = {
    authority: guest, level: 1 as const, mfaVerified: false, sessionActive: true, grantActive: true,
    grantStartsAtMs: now - 10_000, sessionExpiresAtMs: now + 300_000,
  };
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const realm = { audience: service, issuer: 'synthetic-identity', now: () => now };
  const lifetime = { kid: 'guest', notBeforeMs: now, signUntilMs: now + 60_000, verifyUntilMs: now + 600_000 };
  const delegation = bootstrap ? undefined : createTokenIssuer({ ...realm, key: { ...lifetime, privateKey } })(record);
  const current = (actor: Authority) => isDeepStrictEqual(actor, guest);
  const adapters = {
    pool, key: randomBytes(32), ready: async () => true,
    authenticateCaller: async (token: string, audience: string) =>
      token === 'synthetic-edge' && audience === service ? 'edge' : null,
    verifyDelegation: createAuthorizer({ ...realm, keys: [{ ...lifetime, publicKey }], writer: async () => record }),
    authorizeResource: async (request: { caller: string }, actor: Authority) => request.caller === 'edge' && current(actor),
    verify: (actor: Authority, action: string) => action === permission && (bootstrap ?
      actor.role === 'bootstrap' && actor.tenant === site.tenant && actor.campus === site.campus : current(actor)),
  };
  const checks: unknown[] = [];
  const unexpected = (): never => { throw new Error('Unexpected external effect'); };
  const deny = (actor: Authority) => { checks.push(actor); return undefined; };
  function deployment(): Deployment<GuestService> {
    switch (service) {
      case 'identity-and-tenancy':
        return {
          ...adapters, service,
          authorizeBootstrap: async req => req.caller === 'edge' && req.operation === operation &&
            req.tenant === site.tenant && req.campus === site.campus,
          options: {
            clock: realm.now, employeeResources: () => [], sendOtp: unexpected, onSession: unexpected,
            accounts: [{ uid: guest.principal, grants: [{
              tenantId: site.tenant, campusId: site.campus, resourceId: guest.resource, role: 'visitor', level: 1,
            }] }],
            visitors: [{ ...site, uid: guest.principal, invitationId, proof, expiresAt: now + 60_000,
              assignment: { ...visit, kind: 'VISIT' } }],
            visitorActive: row => { checks.push(row); return false; },
          },
        };
      case 'mobility':
        return { ...adapters, service, options: {
          now: realm.now, current, visitorAccess: deny, eligible: unexpected, identify: unexpected,
          assignment: unexpected, deliverPin: unexpected, quote: unexpected, slotAvailable: unexpected,
          meter: unexpected, canRecover: unexpected, verifiedMissing: unexpected,
        } };
      case 'food-ordering':
        return { ...adapters, service, options: {
          clock: () => new Date(now).toISOString(), isCurrent: current, allowedOutlets: unexpected,
          visit: async actor => { checks.push(actor); return null; }, destinationAllowed: unexpected,
          eligible: unexpected, getFunding: unexpected, recordFundingDecision: unexpected,
          verifyDelivery: unexpected, offboardedGrants: unexpected, canReconcile: unexpected,
        } };
      case 'payments-and-finance':
        return { ...adapters, service, options: {
          clock: realm.now,
          source: (scope, ref) => scope.tenant === site.tenant && scope.campus === site.campus &&
            ref.sourceType === 'FOOD' && ref.sourceId === 'order-a' ? {
              ...site, ...ref, visit, payerId: guest.principal, payerRole: 'visitor', resourceId: guest.resource,
              accountId: 'account-a', partnerId: 'outlet-a', grossPaise: 100, methods: ['UPI'],
            } : undefined,
          visitorPayment: async (actor, request) => {
            assert.equal(request.guestId, guest.principal);
            assert.equal(request.resource, visit.towerId);
            assert.equal(request.resourceId, 'order-a');
            return deny(actor);
          },
          approveVoucher: unexpected, onSchedule: unexpected, approveTerms: unexpected, refundDue: unexpected,
          verifySuccessor: unexpected, verifyDay: unexpected, verifyEvidence: unexpected, checkoutHandle: unexpected,
        } };
    }
  }
  const app = await createServiceApp(deployment());
  try {
    const probe = (campus: string) => app.inject({
      method: 'POST', url: '/internal/v1/' + operation, payload: requests[operation],
      headers: {
        authorization: 'Bearer synthetic-edge', 'x-tenant-id': site.tenant, 'x-campus-id': campus,
        'x-correlation-id': randomUUID(), 'content-type': 'application/json',
        ...(delegation && { 'x-rmz-delegation': delegation }),
        ...(method === 'POST' && { 'idempotency-key': randomUUID() }),
      },
    });
    assert.equal((await probe('other-campus')).statusCode, 403);
    assert.equal(checks.length, 0);
    const response = await probe(site.campus);
    assert.equal(response.statusCode, bootstrap ? 401 : 403, service + ': ' + response.json().code);
    assert.ok(checks.length > 0, 'No owner check for ' + service);
    for (const checked of checks) assert.deepEqual(checked, bootstrap ? {
      ...site, uid: guest.principal, invitationId, assignment: { ...visit, kind: 'VISIT' },
    } : guest);
  } finally { await app.close(); }
}
