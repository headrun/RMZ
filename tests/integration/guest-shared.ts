import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority } from '@rmz/contracts';
import { domain as identity } from '@rmz/contracts/identity-and-tenancy';
import { domain as visits } from '@rmz/contracts/visitors-and-parcels';
import type { Domain } from '@rmz/contracts/core';
import { domain as access } from '@rmz/contracts/access-and-safety';
import { createApiClient, type ApiClient } from '../../packages/api-clients/src/index.ts';
import {
  createAuthorizer, createTokenIssuer, type GrantBinding, type GrantRecord,
} from '../../packages/auth-rbac/src/index.ts';
import { ServiceError, type GatewayCall } from '../../packages/service-runtime/src/index.ts';
import { buildGateway } from '../../services/api-edge-bff/src/index.ts';
import {
  createPostgresService as createIdentity, isVisitorGrant, type Options, type VisitorAssignment,
  type VisitorEvidence, type VisitorGrant,
} from '../../services/identity-and-tenancy/src/index.ts';
import { localClient } from '../journeys/local-sdk.ts';
import { owners, site, type Databases } from './guest-claim-owners.ts';

type Services = ReturnType<typeof owners>;
export type Visit = Awaited<ReturnType<Services['active']>>;
export type Link = NonNullable<Options['visitors']>[number];
export type GuestAccess = { actor: Authority; proof: VisitorEvidence; grant: VisitorGrant };
export type GuestBindings = {
  domains: readonly Domain[];
  authorize: (call: GatewayCall, access: GuestAccess) => boolean | Promise<boolean>;
  dispatch: (call: GatewayCall, access: GuestAccess, services: Services) => Promise<unknown>;
};
type Policy = GuestBindings & {
  resolveOutstanding?: Parameters<typeof owners>[2];
  proof: (row: Link, services: Services) => Promise<VisitorEvidence | false>;
};
const signal = new AbortController().signal;
export const command = () => ({ idempotencyKey: randomUUID() });

export async function guestShared(db: Databases, now: () => number, policy: Policy) {
  const start = now();
  const services = owners(db, now, policy.resolveOutstanding);
  const members = await services.invite();
  const key = randomBytes(32);
  const links: Link[] = [];
  const sessions = new Map<string, Link>();
  const completions = new Map<string, GrantRecord[]>();
  const accounts: Options['accounts'] = members.map(guest => ({
    uid: guest.holder, grants: [{ role: 'visitor', level: 1, tenantId: guest.tenant,
      campusId: guest.campus, resourceId: guest.memberId }],
  }));

  // The server distributes synthetic single-use links. The browser can submit only the opaque pair.
  function link(guest: Visit, assignment: VisitorAssignment) {
    const row: Link = {
      ...site, invitationId: randomUUID(), uid: guest.holder, proof: randomBytes(32).toString('base64url'),
      expiresAt: Date.parse(guest.expiresAt),
      assignment,
    };
    links.push(row);
    return row;
  }
  async function proofFor(row: Link): Promise<VisitorEvidence | false> {
    try {
      return await policy.proof(row, services);
    } catch (error) {
      if (error instanceof ServiceError && ['FORBIDDEN', 'EXPIRED', 'NOT_FOUND'].includes(error.code)) return false;
      throw error;
    }
  }

  // Re-read S05 and the requested service owner before each S01 exchange and writer call. No projection survives a request.
  async function directory(row: Link) {
    const proof = await proofFor(row);
    const service = createIdentity({
      clock: now, accounts, visitors: links,
      visitorActive: current => current.tenant === row.tenant && current.campus === row.campus &&
        current.invitationId === row.invitationId && current.uid === row.uid &&
        isDeepStrictEqual(current.assignment, row.assignment) ? proof : undefined,
      onSession: (grants, completion) => { completions.set(completion.result.sessionId, grants); },
    }, {
      pool: db[identity.name].pool, key,
      verify: (actor, permission) => actor.tenant === site.tenant && actor.campus === site.campus &&
        actor.permissions.includes(permission) && (actor.role === 'bootstrap'
          ? permission === operations.verifySignIn.permission : sessions.get(actor.sessionId) === row),
    });
    return { service, proof };
  }
  async function writer(binding: GrantBinding, abort = signal) {
    const row = sessions.get(binding.sessionId);
    if (!row) return null;
    return (await directory(row)).service.writer(binding, abort);
  }
  async function resolve(actor?: Authority) {
    const row = actor && sessions.get(actor.sessionId);
    if (!actor || !row) throw new ServiceError('FORBIDDEN');
    const { service, proof } = await directory(row);
    const current = await service.writer(actor, signal);
    if (!proof || !current || !isVisitorGrant(current) || !isDeepStrictEqual(current.authority, actor)) throw new ServiceError('FORBIDDEN');
    return { actor, proof, grant: current };
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const window = { kid: 'guest', notBeforeMs: start - 60_000, signUntilMs: start + 600_000, verifyUntilMs: start + 900_000 };
  const realm = { issuer: 'test-identity', audience: 'test-gateway', now };
  const sign = createTokenIssuer({ ...realm, key: { ...window, privateKey } });
  const extra: Record<string, (call: GatewayCall) => Promise<unknown>> = {};
  for (const domain of policy.domains) {
    assert(![identity.name, access.name, visits.name].some(name => name === domain.name) && !extra[domain.name]);
    extra[domain.name] = async call => policy.dispatch(call, await resolve(call.authority), services);
  }
  const app = buildGateway({
    domains: [identity, access, visits, ...policy.domains],
    verify: createAuthorizer({ ...realm, keys: [{ ...window, publicKey }], writer, cache: async () => 1 }),
    authorizeResource: async request => {
      const { domain, authority: actor, input } = request;
      const resolved = await resolve(actor);
      const { proof } = resolved;
      if (domain === visits.name) return proof.visitId === input.id && proof.memberId === input.memberId &&
        (proof.kind === 'VISITOR' || (proof.resourceId === input.resourceId && proof.kind === input.kind));
      if (domain === access.name || domain === identity.name) return proof.kind === 'VISITOR' && actor.resource === proof.memberId;
      return policy.authorize(request, resolved);
    },
    dispatch: {
      [identity.name]: async call => {
        let row = call.authority && sessions.get(call.authority.sessionId);
        if (!call.authority) {
          const { proof } = operations.verifySignIn.input.parse(call.input);
          if (proof.kind === 'VISITOR') row = links.find(candidate => candidate.invitationId === proof.invitationId);
        }
        if (!row) throw new ServiceError('UNAUTHENTICATED');
        return (await directory(row)).service.dispatch(call);
      },
      [access.name]: async call => services.access(await resolve(call.authority)).dispatch(call),
      [visits.name]: async call => services.visits(await resolve(call.authority)).dispatch(call),
      ...extra,
    },
  });
  const clients: ApiClient[] = [];
  const openBootstrap = () => createApiClient({
    bootstrap: site, transport: async ({ method, path, headers, body, bootstrap }) => {
      assert(bootstrap && !headers.authorization);
      const reply = await app.inject({ method, url: path, headers, payload: body });
      return { status: reply.statusCode, headers: { 'x-correlation-id': String(reply.headers['x-correlation-id']) },
        body: reply.json() };
    },
  });
  async function exchange(row: Link) {
    const { invitationId, proof } = row;
    const bootstrap = openBootstrap();
    const { result } = await bootstrap.call('verifySignIn', { proof: { kind: 'VISITOR', invitationId, proof } }, command())
      .finally(() => bootstrap.close());
    assert(result.state === 'SIGNED_IN' && result.uid === row.uid);
    const { sessionId } = result;
    const grants = completions.get(sessionId);
    completions.delete(sessionId);
    assert(grants && grants.length > 0 && row.assignment);
    sessions.set(sessionId, row);
    function bind(resource: string) {
      const grant = grants?.find(g => g.authority.resource === resource);
      assert(grant && isVisitorGrant(grant) && grant.authority.sessionId === sessionId && grant.authority.principal === row.uid);
      assert.equal(grant.authority.role, 'visitor');
      const api = localClient(app, grant.authority, sign(grant));
      clients.push(api);
      return { api, actor: grant.authority, grant };
    }
    return { bind, grants, assignment: row.assignment };
  }
  async function restart() {
    for (const database of Object.values(db)) {
      const old = database.pool;
      assert.notEqual(await database.restart(), old);
      assert(old.ended);
    }
  }
  return {
    services, members, link, exchange, writer, resolve, restart, now,
    async close() { clients.forEach(client => client.close()); await app.close(); },
  };
}
