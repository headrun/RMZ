import { randomBytes, randomUUID } from 'node:crypto';
import { AuthError } from '@rmz/auth-rbac';
import { domains, isBootstrap, operations, type Authority, type OperationName } from '@rmz/contracts';
import type { Pool } from '@rmz/db-core';
import type { FastifyInstance } from 'fastify';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  checkServicePool, createServiceApp, isServiceName, runService, serviceNames, startService,
  type Deployment, type ServiceName,
} from '../src/index.ts';
import { main, stopOnSignals } from '../src/main.ts';
import { requiredCallbacks } from '../src/registry.ts';

const workplace = 'workplace-services';
const actor: Authority = {
  principal: 'manager', tenant: 'tenant-a', campus: 'campus-a', resource: 'tower-a', role: 'tenant-admin',
  sessionId: 'session-a', grantId: 'grant-a', grantVersion: 1, permissions: [operations.getServiceRequest.permission],
};

// Only the login probe is simulated. Every durable dispatch has to reach the
// transaction policy, which refuses access before any business SQL runs.
function fixture(service: ServiceName = workplace, owner: ServiceName = service) {
  const lease = {
    getTransactionStatus: vi.fn(() => 'I'), release: vi.fn(),
    query: vi.fn(async () => ({ rowCount: 1, rows: [{ service_id: owner }] })),
  };
  const pool = { connect: vi.fn(async () => lease), end: vi.fn(async () => {}) };
  const disabled = vi.fn(() => { throw new Error('unexpected provider call'); });
  const options = Object.fromEntries(requiredCallbacks[service].map(key => [key, disabled]));
  if (service === 'identity-and-tenancy') Object.assign(options, { employeeResources: () => [], visitorActive: () => false });
  if (service === 'mobility') Object.assign(options, { visitorAccess: () => undefined });
  if (service === 'food-ordering') Object.assign(options, { visit: () => null });
  if (service === 'payments-and-finance') Object.assign(options, { source: () => undefined, visitorPayment: () => undefined });
  if (service === 'reporting') Object.assign(options, {
    maximumBytesBilled: 1000, maxSnapshotAgeMs: 30_000, bigQuery: { read: disabled },
  });
  const ready = vi.fn(async () => true);
  const close = vi.fn(async () => {});
  const verify = vi.fn(async () => false);
  const verifyDelegation = vi.fn<Deployment['verifyDelegation']>(async (_proof, { permission }) =>
    ({ ...actor, permissions: [permission] }));
  const authorizeResource = vi.fn<Deployment['authorizeResource']>(async () => true);
  const authorizeBootstrap = vi.fn(async () => true);
  const config = {
    service, pool: pool as unknown as Pool, key: randomBytes(32), options, ready, close, verify,
    verifyDelegation, authorizeResource,
    authenticateCaller: async (value: string, audience: string) =>
      value === 'gateway' && audience === service ? 'edge' : null,
    ...(service === 'identity-and-tenancy' ? { authorizeBootstrap } : {}),
  } as unknown as Deployment; // Dynamic, deliberately unusable provider stubs in this negative test.
  return { config, lease, pool, disabled, ready, verify, verifyDelegation, authorizeResource, authorizeBootstrap, close };
}

function send(app: FastifyInstance, name: OperationName, proof: boolean) {
  const spec = operations[name];
  return app.inject({
    method: 'POST', url: '/internal/v1/' + name, payload: JSON.stringify(spec.example.input),
    headers: {
      authorization: 'Bearer gateway', 'x-tenant-id': actor.tenant, 'x-campus-id': actor.campus,
      'x-correlation-id': randomUUID(), 'content-type': 'application/json',
      ...(proof && { 'x-rmz-delegation': 'test-proof' }),
      ...(spec.method === 'POST' && { 'idempotency-key': randomUUID() }),
    },
  });
}

describe('private service deployment', () => {
  it('binds each of the 226 operations to exactly its own durable implementation', async () => {
    expect(serviceNames).toHaveLength(13);
    expect(new Set(serviceNames).size).toBe(13);
    expect(isServiceName('__proto__')).toBe(false);
    expect(isServiceName('constructor')).toBe(false);
    expect(isServiceName(undefined)).toBe(false);
    const names = Object.keys(operations) as OperationName[];
    expect(names).toHaveLength(226);
    expect(names.filter(name => operations[name].method === 'GET')).toHaveLength(105);
    expect(operations.getOutletBenefits.method).toBe('GET');
    expect(operations.getOutletStock.method).toBe('GET');
    let calls = 0;
    for (const { name: service, operations: owned } of domains) {
      const { config, disabled, verify, verifyDelegation, authorizeBootstrap, close, pool } = fixture(service);
      const app = await createServiceApp(config);
      try {
        expect(app.server.listening).toBe(false);
        for (const name of names) {
          const has = app.hasRoute({ method: 'POST', url: '/internal/v1/' + name });
          expect(has, service + '/' + name).toBe(Object.hasOwn(owned, name));
          if (!has) continue;
          const boot = isBootstrap(service, name, operations[name]);
          const response = await send(app, name, !boot);
          expect(response.json().code, name).toBe('FORBIDDEN');
          expect(verify).toHaveBeenLastCalledWith(expect.objectContaining({
            role: boot ? 'bootstrap' : actor.role, tenant: actor.tenant, campus: actor.campus,
          }), operations[name].permission);
          calls++;
        }
        const count = Object.keys(owned).length;
        const bootCount = service === 'identity-and-tenancy' ? 2 : 0;
        expect(verify).toHaveBeenCalledTimes(count);
        expect(verifyDelegation).toHaveBeenCalledTimes(count - bootCount);
        expect(authorizeBootstrap).toHaveBeenCalledTimes(bootCount);
        expect(disabled).not.toHaveBeenCalled();
      } finally { await app.close(); }
      expect(close).toHaveBeenCalledOnce();
      expect(pool.end).toHaveBeenCalledOnce();
    }
    expect(calls).toBe(226);
  }, 30_000);

  it('checks workload identity and active writer before readiness and each operation', async () => {
    const { config, lease, ready, verifyDelegation } = fixture();
    const app = await createServiceApp(config);
    const probe = () => app.inject({ url: '/readyz', headers: { authorization: 'Bearer gateway' } });
    try {
      expect((await app.inject({ url: '/readyz', headers: { authorization: 'Bearer other' } })).statusCode).toBe(401);
      expect((await probe()).json()).toEqual({ ready: true });
      expect(lease.query).toHaveBeenCalledTimes(2);
      expect(lease.release).toHaveBeenLastCalledWith(false);
      ready.mockResolvedValue(false);
      expect((await probe()).statusCode).toBe(503);
      expect((await send(app, 'getServiceRequest', true)).statusCode).toBe(503);
      expect(verifyDelegation).not.toHaveBeenCalled();
      ready.mockResolvedValue(true);
      lease.query.mockRejectedValueOnce(new Error('private credentials'));
      const rejected = await probe();
      expect(rejected.statusCode).toBe(503);
      expect(rejected.body).not.toContain('private credentials');
      expect(lease.release).toHaveBeenLastCalledWith(true);
    } finally { await app.close(); }
  });

  it('refuses missing, stale, misbound and indeterminate proofs before persistence', async () => {
    const { config, verify, verifyDelegation, authorizeResource } = fixture();
    const app = await createServiceApp(config);
    const read = async (proof = true) => (await send(app, 'getServiceRequest', proof)).statusCode;
    try {
      expect(await read(false)).toBe(403);
      expect(verifyDelegation).not.toHaveBeenCalled();
      for (const override of [{ tenant: 'other' }, { campus: 'other' }, { permissions: [] }, { role: 'bootstrap' }]) {
        verifyDelegation.mockResolvedValueOnce({ ...actor, ...override });
        expect(await read()).toBe(403);
      }
      verifyDelegation.mockRejectedValueOnce(new AuthError('UNAUTHENTICATED'));
      expect(await read()).toBe(401);
      verifyDelegation.mockRejectedValueOnce(new Error('private detail'));
      expect(await read()).toBe(503);
      expect(authorizeResource).not.toHaveBeenCalled();
      authorizeResource.mockResolvedValueOnce(false);
      expect(await read()).toBe(403);
      expect(authorizeResource.mock.calls[0][0]).not.toHaveProperty('delegation');
      expect(verify).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('only permits explicit Identity bootstrap, with no delegated proof', async () => {
    const { config, authorizeBootstrap, verify } = fixture('identity-and-tenancy');
    const app = await createServiceApp(config);
    try {
      expect((await send(app, 'requestOtp', true)).statusCode).toBe(403);
      expect(authorizeBootstrap).not.toHaveBeenCalled();
      authorizeBootstrap.mockResolvedValueOnce(false);
      expect((await send(app, 'verifySignIn', false)).statusCode).toBe(403);
      expect(verify).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('requires an explicit synchronous employee entitlement resolver at Identity startup', async () => {
    type Resolve = Deployment<'identity-and-tenancy'>['options']['employeeResources'];
    expectTypeOf<Resolve>().toBeFunction();
    for (const invalid of [undefined, null, [], async () => [], function* () { yield []; }]) {
      const { config, pool, close } = fixture('identity-and-tenancy');
      if (invalid === undefined) Reflect.deleteProperty(config.options, 'employeeResources');
      else Object.assign(config.options, { employeeResources: invalid });
      await expect(createServiceApp(config)).rejects.toThrow('initialization failed');
      expect(pool.end).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
    }
    const scoped: Resolve = scope => scope.tenant === 'tenant-a' && scope.campus === 'campus-a'
      && scope.principal === 'employee-a' && scope.employmentId === 'employment-a' ? [{
        ...scope, kind: 'TOWER', resourceId: 'tower-a', entitlementId: 'assignment-a', version: 1,
        active: true, minimumLevel: 2, startsAt: 1, endsAt: 10_000,
        permissions: [operations.listWayfindingLocations.permission],
      }] : [];
    for (const resolver of [scoped, () => []]) {
      const { config } = fixture('identity-and-tenancy');
      const employeeResources = vi.fn<Resolve>(resolver);
      Object.assign(config.options, { employeeResources });
      const app = await createServiceApp(config);
      try {
        expect(app.server.listening).toBe(false);
        expect(employeeResources).not.toHaveBeenCalled();
      } finally { await app.close(); }
    }
  });

  it('requires all guest ownership decisions without querying an invented guest at startup', async () => {
    expectTypeOf<Deployment<'identity-and-tenancy'>['options']['visitorActive']>().toBeFunction();
    expectTypeOf<Deployment<'mobility'>['options']['visitorAccess']>().toBeFunction();
    expectTypeOf<Deployment<'food-ordering'>['options']['visit']>().toBeFunction();
    expectTypeOf<Deployment<'payments-and-finance'>['options']['visitorPayment']>().toBeFunction();
    expectTypeOf<Deployment<'payments-and-finance'>['options']['source']>().toBeFunction();
    for (const [service, callback, sync] of [
      ['identity-and-tenancy', 'visitorActive', true],
      ['mobility', 'visitorAccess', true],
      ['food-ordering', 'visit', false],
      ['payments-and-finance', 'visitorPayment', false],
      ['payments-and-finance', 'source', true],
      ['visitors-and-parcels', 'resolveOutstanding', false],
      ['workplace-services', 'visitorAccess', false],
    ] as const) {
      for (const invalid of [undefined, true, function* () { yield false; }, ...(sync ? [async () => false] : [])]) {
        const { config, pool, close } = fixture(service);
        if (invalid === undefined) Reflect.deleteProperty(config.options, callback);
        else Object.assign(config.options, { [callback]: invalid });
        await expect(createServiceApp(config), service + '.' + callback).rejects.toThrow('initialization failed');
        expect(pool.end).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalledOnce();
      }
      const { config } = fixture(service);
      const deny = vi.fn(() => callback === 'visit' ? null : undefined);
      Object.assign(config.options, { [callback]: sync ? deny : async () => deny() });
      const app = await createServiceApp(config);
      try {
        expect(app.server.listening).toBe(false);
        expect(deny).not.toHaveBeenCalled();
      } finally { await app.close(); }
    }
  });

  it('rejects unsafe pool leases, database mismatches and sharing a live pool', async () => {
    const { config, lease, pool } = fixture();
    lease.getTransactionStatus.mockReturnValueOnce('T');
    expect(await checkServicePool(config.pool, workplace)).toBe(false);
    expect(lease.release).toHaveBeenCalledWith(true);
    expect(lease.query).not.toHaveBeenCalled();
    const other = fixture('events', 'bookings');
    await expect(createServiceApp(other.config)).rejects.toThrow('initialization failed');
    expect(other.pool.end).toHaveBeenCalledOnce();
    const app = await createServiceApp(config);
    try {
      await expect(createServiceApp(config)).rejects.toThrow('dedicated');
      expect(pool.end).not.toHaveBeenCalled();
    } finally { await app.close(); }
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it('refuses missing capabilities, empty keys, unsafe reporting and stale deployments with cleanup', async () => {
    for (const name of serviceNames) {
      const { config } = fixture(name);
      Reflect.deleteProperty(config.options, requiredCallbacks[name][0]);
      await expect(createServiceApp(config)).rejects.toThrow('initialization failed');
    }
    for (const patch of [
      { verify: null }, { verifyDelegation: null }, { ready: null }, { authenticateCaller: null },
      { authorizeResource: null }, { key: randomBytes(31) }, { key: Buffer.alloc(32) }, { timeoutMs: 0 },
      { ready: async () => false }, { ready: async () => { throw new Error('private'); } },
      { close: false }, { service: 'unknown' }, { options: null },
    ]) {
      const { config, pool } = fixture();
      await expect(createServiceApp(Object.assign(config, patch))).rejects.toThrow('initialization failed');
      expect(pool.end).toHaveBeenCalledOnce();
    }
    for (const patch of [{ bigQuery: {} }, { maximumBytesBilled: 0 }, { maxSnapshotAgeMs: -1 }]) {
      const { config } = fixture('reporting');
      Object.assign(config.options, patch);
      await expect(createServiceApp(config)).rejects.toThrow('initialization failed');
    }
    const { config } = fixture('identity-and-tenancy');
    Reflect.deleteProperty(config, 'authorizeBootstrap');
    await expect(createServiceApp(config)).rejects.toThrow('initialization failed');
    const unsafe = fixture('bookings');
    Object.assign(unsafe.config.options, { syntheticDirectEntry: true });
    await expect(createServiceApp(unsafe.config)).rejects.toThrow('initialization failed');
  });

  it('validates CLI inputs and never binds on deployment mismatch', async () => {
    for (const env of [{}, { RMZ_SERVICE: 'events', RMZ_ADAPTER: './module', HOST: '127.0.0.1', PORT: '8080' }]) {
      await expect(main(env)).rejects.toThrow('settings');
    }
    const { config, close } = fixture();
    const adapter = { createDeployment: vi.fn(async () => config) };
    const address = { host: '127.0.0.1', port: 0 };
    await expect(runService(workplace, adapter, { ...address, port: 65536 })).rejects.toThrow('Invalid');
    expect(adapter.createDeployment).not.toHaveBeenCalled();
    await expect(runService('events', adapter, address)).rejects.toThrow('does not match');
    expect(close).toHaveBeenCalledOnce();
    const bad = fixture();
    await expect(startService(bad.config, { ...address, host: 'invalid' })).rejects.toThrow('bind address');
    expect(bad.close).toHaveBeenCalledOnce();
  });

  it('aborts stalled startup and ignores late readiness', async () => {
    const { config, close, pool } = fixture();
    let reply!: (value: boolean) => void;
    const decision = new Promise<boolean>(resolve => { reply = resolve; });
    let signal: AbortSignal | undefined;
    config.ready = async current => {
      signal = current;
      return decision;
    };
    config.timeoutMs = 10;
    await expect(createServiceApp(config)).rejects.toThrow('initialization failed');
    expect(signal?.aborted).toBe(true);
    reply(true);
    await decision;
    expect(close).toHaveBeenCalledOnce();
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('drains an explicitly requested loopback listener and releases resources on bind failure', async () => {
    const { config, close } = fixture();
    const host = '127.0.0.1';
    const app = await runService(workplace, { createDeployment: async () => config }, { host, port: 0 });
    const stop = stopOnSignals(app);
    try {
      expect(process.listeners('SIGTERM')).toContain(stop);
      expect(process.listeners('SIGINT')).toContain(stop);
      expect(app.server.listening).toBe(true);
      const address = app.server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a loopback listener');
      const { port } = address;
      const collision = fixture();
      await expect(startService(collision.config, { host, port })).rejects.toThrow('could not bind');
      expect(collision.close).toHaveBeenCalledOnce();
    } finally { await Promise.all([stop(), stop()]); }
    expect(process.listeners('SIGTERM')).not.toContain(stop);
    expect(process.listeners('SIGINT')).not.toContain(stop);
    expect(app.server.listening).toBe(false);
    expect(close).toHaveBeenCalledOnce();
  });
});
