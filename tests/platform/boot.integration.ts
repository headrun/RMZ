import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority } from '@rmz/contracts';
import { createApiClient } from '../../packages/api-clients/src/index.ts';
import type { GrantRecord } from '../../packages/auth-rbac/src/index.ts';
import type { Pool } from '../../packages/db-core/src/index.ts';
import { checkServicePool, serviceNames, type Deployment } from '../../packages/platform-runtime/src/index.ts';
import { buildDeploymentGateway, type DeploymentGatewayOptions } from '../../services/api-edge-bff/src/index.ts';
import { withDatabase } from '../postgres/harness.ts';
import { checkGuestBoot, hasGuestProbe } from './guest-boot.ts';

// The two HTTP hops use Fastify injection. No external providers or credentials,
// listeners or inherited connection strings participate in this exercise.
const service = 'workplace-services';
const time = Date.parse('2026-12-16T10:00:00Z');
const now = () => time;

async function tenantPortal(pool: Pool, restart: () => Promise<Pool>) {
  // The test runner uses CommonJS at the repo root. Load the ESM server and
  // authorizer through the same loader as the lazy domain implementations.
  const { createServiceApp } = await import('../../packages/platform-runtime/src/index.ts');
  const { createAuthorizer, createTokenIssuer } = await import('../../packages/auth-rbac/src/index.ts');
  const actor: Authority = {
    principal: 'tenant-manager', tenant: 'tenant-a', campus: 'campus-a', resource: 'tower-a',
    role: 'tenant-admin', sessionId: 'session-a', grantId: 'grant-a', grantVersion: 1,
    permissions: [operations.createServiceRequest.permission, operations.getServiceRequest.permission],
  };
  const record: GrantRecord = {
    authority: actor, level: 3, mfaVerified: true, grantActive: true, sessionActive: true,
    grantStartsAtMs: time - 60_000, sessionExpiresAtMs: time + 300_000,
  };
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const lifetime = { kid: 'boot', notBeforeMs: time, signUntilMs: time + 600_000, verifyUntilMs: time + 900_000 };
  function credentials(audience: string) {
    const realm = { issuer: 'synthetic-identity', audience, now };
    return {
      issue: createTokenIssuer({ ...realm, key: { ...lifetime, privateKey } }),
      verify: createAuthorizer({ ...realm, keys: [{ ...lifetime, publicKey }], writer: async () => record }),
    };
  }
  const edge = credentials('edge');
  const delegated = credentials(service);
  const subject = edge.issue(record);
  const key = randomBytes(32);
  const current = (a: Authority) => record.grantActive && isDeepStrictEqual(a, record.authority);
  let active = true;
  let checks = 0;
  let denyAt = -1;
  const deployment = (pool: Pool): Deployment<typeof service> => ({
    service, pool, key, ready: async () => active,
    authenticateCaller: async (token, audience) => token === 'gateway-token' && audience === service ? 'edge' : null,
    verifyDelegation: delegated.verify,
    authorizeResource: async (request, actor) => request.caller === 'edge' && current(actor),
    verify: (actor, permission) => ++checks !== denyAt && current(actor) && actor.permissions.includes(permission),
    options: {
      now, isCurrent: current, targetMinutes: () => 30, offboardedGrants: () => [],
      approvedMap: a => current(a) ? {
        tenant: a.tenant, campus: a.campus, resource: a.resource, version: 1, edges: [],
        locations: [{ id: 'entrance', kind: 'LANDMARK', buildingId: a.resource, floorId: 'ground', label: 'Entry' }],
      } : undefined,
      visitorAccess: () => undefined, eligibleStaff: () => false, evidence: () => false, matchedItem: () => false,
    },
  });
  let app = await createServiceApp(deployment(pool));
  const services = Object.fromEntries(serviceNames.map(name => [
    name, { origin: 'https://' + name + '.invalid', audience: 'workload-' + name },
  ])) as DeploymentGatewayOptions['services'];
  let wrongScope = false;
  let wrongAudience = false;
  const gateway = buildDeploymentGateway({
    services, verify: edge.verify, authorizeResource: async call => current(call.authority),
    workloadToken: async target => target.audience === services[service].audience ? 'gateway-token' : '',
    exchangeActor: async ({ target, subjectToken, authority, permission }) => {
      assert.equal(target.service, service);
      assert.equal(subjectToken, subject);
      assert.ok(current(authority) && authority.permissions.includes(permission));
      return (wrongAudience ? credentials('events') : delegated).issue(record);
    },
    transport: async request => {
      const url = new URL(request.url);
      assert.equal(url.origin, services[service].origin);
      const headers = Object.fromEntries(request.headers.entries());
      if (wrongScope) headers['x-campus-id'] = 'campus-b';
      const result = await app.inject({ method: 'POST', url: url.pathname, headers, payload: await request.text() });
      const response = new Response(result.body, { status: result.statusCode, headers: {
        'x-correlation-id': String(result.headers['x-correlation-id']),
        'content-type': String(result.headers['content-type']),
      } });
      return Object.defineProperty(response, 'url', { value: request.url });
    },
  });
  const client = createApiClient({
    authority: actor, correlationId: randomUUID,
    transport: async request => {
      const reply = await gateway.inject({
        method: request.method, url: request.path, payload: request.body,
        headers: { ...request.headers, authorization: 'Bearer ' + subject },
      });
      return { status: reply.statusCode,
        headers: { 'x-correlation-id': String(reply.headers['x-correlation-id']), etag: reply.headers.etag },
        ...(reply.body && { body: reply.json() }),
      };
    },
  });
  try {
    assert.equal(app.server.listening || gateway.server.listening, false);
    const input = { title: 'Leaking tap', details: 'Tap below stairs', locationId: 'entrance', requestRef: 'request-a' };
    const mutation = { idempotencyKey: randomUUID() };
    const create = () => client.call('createServiceRequest', input, mutation);

    // Revoke at the last writer check. A leaked business key, replay receipt or
    // committed job would prevent the subsequent legitimate submission.
    denyAt = 3;
    await assert.rejects(client.call('createServiceRequest', { ...input, details: 'Rolled back' }, mutation),
      { code: 'FORBIDDEN' });
    assert.equal(checks, 3);
    const opened = await create();
    assert.equal(opened.state, 'OPEN');
    assert.equal(opened.towerId, actor.resource);
    assert.equal(checks, 6);
    const read = () => client.call('getServiceRequest', { id: opened.id });
    assert.equal((await read()).details, input.details);

    // Discard the connection pool and the scoped service. Boot a fresh instance
    // with only the original private database, bindings and key.
    const fresh = await restart();
    await app.close();
    app = await createServiceApp(deployment(fresh));
    assert.deepEqual(await create(), opened);
    assert.equal((await read()).details, input.details);
    await assert.rejects(client.call('createServiceRequest', { ...input, details: 'Changed' }, mutation),
      { code: 'IDEMPOTENCY_CONFLICT' });
    const beforeDenials = checks;
    wrongScope = true;
    await assert.rejects(read(), { code: 'FORBIDDEN' });
    wrongScope = false;
    active = false;
    await assert.rejects(read(), { code: 'UNAVAILABLE' });
    active = true;
    wrongAudience = true;
    await assert.rejects(read(), { code: 'UNAUTHENTICATED' });
    assert.equal(checks, beforeDenials);
  } finally {
    client.close();
    await gateway.close();
    await app.close();
  }
}

async function exercise() {
  assert.equal(serviceNames.length, 13);
  assert.equal(Object.keys(operations).length, 226);
  assert.equal(Object.values(operations).filter(op => op.method === 'GET').length, 105);
  assert.equal(operations.getOutletStock.method, 'GET');
  assert.equal(operations.getOutletBenefits.method, 'GET');
  for (const owner of [service, ...serviceNames.filter(name => name !== service)]) {
    await withDatabase(owner, async (pool, restart) => {
      for (const candidate of serviceNames) {
        assert.equal(await checkServicePool(pool, candidate), candidate === owner, owner + ' vs ' + candidate);
      }
      if (owner === service) await tenantPortal(pool, restart);
      if (hasGuestProbe(owner)) await checkGuestBoot(owner, pool);
    });
  }
  console.log('Platform boot verified 13 PostgreSQL 16 pools, 156 foreign service denials, 4 guest owner denials and tenant portal recovery.');
}

void exercise();
