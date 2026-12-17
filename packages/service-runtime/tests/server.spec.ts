import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { domains, failure, isBootstrap, operations, type Authority, type Domain } from '@rmz/contracts';
import { domain as identity } from '@rmz/contracts/identity-and-tenancy';
import { domain as visitors } from '@rmz/contracts/visitors-and-parcels';
import {
  buildServiceServer, defineService, ServiceError, type GatewayCall, type ServiceServerOptions,
} from '../src/index.ts';

const apps = new Set<ReturnType<typeof buildServiceServer>>();
afterEach(async () => {
  await Promise.all([...apps].map(app => app.close()));
  apps.clear();
});
const traceparent = '00-182bd1750ab74d32ada6917212316c91-297efc067a32435d-01';
const headers = {
  authorization: 'Bearer synthetic-workload', 'x-rmz-delegation': 'opaque-reference',
  'x-tenant-id': 'tenant-a', 'x-campus-id': 'campus-a', 'x-correlation-id': 'trace-a', traceparent,
};
const scan = {
  method: 'POST', url: '/internal/v1/checkInVisitor',
  headers: { ...headers, 'idempotency-key': randomUUID() },
  payload: visitors.operations.checkInVisitor.example.input,
} as const;
const read = {
  method: 'POST', url: '/internal/v1/resolveVisitorScan', headers,
  payload: visitors.operations.resolveVisitorScan.example.input,
} as const;
const grant: Authority = {
  principal: 'operator-a', sessionId: 'session-a', grantId: 'grant-a', grantVersion: 4,
  tenant: 'tenant-a', campus: 'campus-a', role: 'reception', resource: 'desk-a', shiftId: 'day-shift',
  permissions: [visitors.operations.checkInVisitor.permission, visitors.operations.resolveVisitorScan.permission],
};

function setup(overrides: Partial<ServiceServerOptions> = {}) {
  const domain: Domain = overrides.domain ?? visitors;
  const dispatch = vi.fn(async (call: GatewayCall) => domain.operations[call.operation].example.output);
  const authenticateCaller = vi.fn<ServiceServerOptions['authenticateCaller']>(
    async (bearer, audience) => bearer === 'synthetic-workload' && audience === domain.name ? 'gateway' : null,
  );
  const authorize = vi.fn<ServiceServerOptions['authorize']>(async () => grant);
  const ready = vi.fn<ServiceServerOptions['ready']>(async () => true);
  const app = buildServiceServer({
    domain, service: { dispatch }, authenticateCaller, authorize, ready, ...overrides,
  });
  apps.add(app);
  return { app, dispatch, authenticateCaller, authorize, ready };
}

it('binds every real domain to its own operation set without opening a listener', async () => {
  const contracts: readonly Domain[] = domains;
  const checked: string[] = [];
  for (const domain of contracts) {
    const { app, dispatch, authorize } = setup({ domain });
    expect(app.server.listening).toBe(false);
    for (const [operation, spec] of Object.entries(domain.operations)) {
      const bootstrap = isBootstrap(domain.name, operation, spec);
      const command = spec.method === 'POST';
      const key = randomUUID();
      const actor = { ...grant, permissions: [spec.permission] };
      authorize.mockResolvedValueOnce(bootstrap ? 'bootstrap' : actor);
      const result = await app.inject({
        method: 'POST', url: '/internal/v1/' + operation,
        headers: { ...headers, ...(command ? { 'idempotency-key': key } : {}), 'content-type': 'application/json' },
        payload: JSON.stringify(spec.example.input),
      });
      expect(result.statusCode, operation).toBe(200);
      expect(result.json()).toEqual(spec.example.output);
      expect(result.headers['x-correlation-id']).toBe('trace-a');
      expect(result.headers['cache-control']).toBe('private, no-store');
      const call = dispatch.mock.calls.at(-1)?.[0];
      expect(call).toEqual({
        domain: domain.name, operation, tenant: grant.tenant, campus: grant.campus,
        input: spec.example.input, correlationId: 'trace-a', traceparent,
        ...(command ? { operationId: key } : {}), ...(bootstrap ? {} : { authority: actor }),
      });
      expect(authorize.mock.calls.at(-1)?.[0]).toMatchObject({
        caller: 'gateway', domain: domain.name, operation, permission: spec.permission,
        tenant: grant.tenant, campus: grant.campus, input: spec.example.input, delegation: 'opaque-reference',
      });
      checked.push(operation);
    }
    await app.close();
    apps.delete(app);
  }
  expect(checked.sort()).toEqual(Object.keys(operations).sort());
});

it('requires a verified workload before parsing request data or allowing a dependency probe', async () => {
  const { app, ready, authorize, dispatch, authenticateCaller } = setup();
  const health = { method: 'GET', url: '/readyz', headers: { authorization: headers.authorization } } as const;
  expect((await app.inject({ ...health, headers: {} })).statusCode).toBe(401);
  const unauthenticated = await app.inject({
    ...scan, headers: { ...scan.headers, authorization: 'Bearer another', 'content-type': 'application/json' },
    payload: 'private-invalid-json',
  });
  expect(unauthenticated.statusCode).toBe(401);
  expect(ready).not.toHaveBeenCalled();
  expect((await app.inject({ ...health, headers: scan.headers })).statusCode).toBe(400);
  expect((await app.inject(health)).json()).toEqual({ ready: true });
  ready.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('private database details'));
  expect((await app.inject(health)).statusCode).toBe(503);
  const unavailable = await app.inject(scan);
  expect(unavailable.statusCode).toBe(503);
  expect(unavailable.body).not.toContain('private');
  authenticateCaller.mockRejectedValueOnce(new Error('private identity fault'));
  expect((await app.inject(scan)).json().code).toBe('UNAVAILABLE');
  expect(dispatch).not.toHaveBeenCalled();
  expect(authorize).not.toHaveBeenCalled();
});

it('isolates simultaneous callers, delegated actors and tenant records on the same service', async () => {
  let started!: () => void;
  let release!: () => void;
  const firstStarted = new Promise<void>(resolve => { started = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const other = { ...grant, tenant: 'tenant-b', campus: 'campus-b', principal: 'operator-b', resource: 'desk-b' };
  const { app, dispatch } = setup({
    authenticateCaller: async bearer => bearer === 'synthetic-workload' ? 'edge-a' : 'edge-b',
    authorize: async request => {
      if (request.caller === 'edge-a' && request.delegation === 'opaque-reference') {
        started();
        await resume;
        return grant;
      }
      return request.caller === 'edge-b' && request.delegation === 'ref-b' ? other : null;
    },
  });
  const first = app.inject(read).then(reply => reply.statusCode);
  await firstStarted;
  const second = await app.inject({
    ...read, headers: {
      ...headers, authorization: 'Bearer secondary-workload', 'x-rmz-delegation': 'ref-b',
      'x-tenant-id': other.tenant, 'x-campus-id': other.campus, 'x-correlation-id': 'trace-b',
    },
  });
  release();
  expect(second.statusCode).toBe(200);
  expect(await first).toBe(200);
  expect(dispatch.mock.calls.map(([call]) => [call.correlationId, call.authority])).toEqual([
    ['trace-b', other], ['trace-a', grant],
  ]);
});

it('accepts the two exact bootstrap operations only after explicit caller authorisation', async () => {
  const { app, authorize, dispatch } = setup({ domain: identity });
  const otp = { ...scan, url: '/internal/v1/requestOtp', payload: identity.operations.requestOtp.example.input };
  expect((await app.inject(otp)).statusCode).toBe(403);
  authorize.mockResolvedValueOnce(null);
  expect((await app.inject(otp)).statusCode).toBe(403);
  authorize.mockResolvedValueOnce('bootstrap');
  const signedIn = await app.inject({ ...otp, url: '/internal/v1/verifySignIn', payload: identity.operations.verifySignIn.example.input });
  expect(signedIn.statusCode).toBe(200);
  expect(dispatch.mock.calls[0][0]).not.toHaveProperty('authority');
  authorize.mockResolvedValueOnce('bootstrap');
  expect((await app.inject({ ...read, url: '/internal/v1/getIdentitySession', payload: {} })).statusCode).toBe(403);
  for (const field of ['x-tenant-id', 'x-campus-id']) {
    const reply = await app.inject({ ...otp, headers: { ...otp.headers, [field]: 'identity-vault' } });
    expect(reply.statusCode).toBe(403);
  }
  expect(dispatch).toHaveBeenCalledTimes(1);
  const wrong = { ...identity, operations: { other: identity.operations.requestOtp } };
  expect(() => setup({ domain: wrong })).toThrow('Invalid internal operation');
  expect(() => setup({ timeoutMs: 0 })).toThrow('configuration');
});

it('rejects serialised authority, mixed credential modes, bad metadata, oversized input and unknown paths', async () => {
  const { app, dispatch, authorize } = setup();
  const invalid: Record<string, string | string[]>[] = [
    headers, { ...scan.headers, 'x-tenant-id': ['t1', 't2'] },
    { ...scan.headers, authorization: ['Bearer synthetic-workload', 'Bearer other'] },
    { ...scan.headers, 'x-rmz-delegation': JSON.stringify(grant) },
    { ...scan.headers, cookie: 'session=private' }, { ...scan.headers, 'x-authority': JSON.stringify(grant) },
    { ...scan.headers, 'x-role': 'site-admin' }, { ...scan.headers, 'idempotency-key': 'short' },
    { ...scan.headers, traceparent: 'not-a-trace' }, { ...scan.headers, 'x-correlation-id': 'private trace' },
  ];
  for (const h of invalid) {
    const response = await app.inject({ ...scan, headers: h });
    expect(response.statusCode).toBe(400);
    expect(failure.parse(response.json()).correlationId).toBe(response.headers['x-correlation-id']);
    expect(response.body).not.toContain('private');
  }
  for (const request of [
    { ...scan, payload: { ...scan.payload, authority: grant } },
    { ...scan, payload: { ...scan.payload, expectedVersion: '3' } },
    { ...scan, payload: { ...scan.payload, id: 'x'.repeat(1024 * 1024) } },
    { ...scan, headers: { ...scan.headers, 'content-type': 'application/json' }, payload: '{"private' },
    { ...scan, url: scan.url + '?role=admin' }, { ...read, headers: scan.headers },
  ]) {
    const response = await app.inject(request);
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('private');
  }
  for (const url of ['/api/v1/auth/verify', '/internal/v1/requestOtp', '/internal/v1/toString']) {
    expect((await app.inject({ ...scan, url })).statusCode).toBe(404);
  }
  expect(dispatch).not.toHaveBeenCalled();
  expect(authorize).not.toHaveBeenCalled();
});

it('checks current grant, resource and shift before returning a recorded reception result', async () => {
  const effect = vi.fn(async () => visitors.operations.checkInVisitor.example.output);
  const service = defineService(visitors, { checkInVisitor: effect });
  const { app, authorize } = setup({ service });
  const first = await app.inject(scan);
  expect(first.statusCode).toBe(200);
  for (const decision of [
    null, { ...grant, tenant: 'another' }, { ...grant, campus: 'another' }, { ...grant, role: 'bootstrap' },
    { ...grant, permissions: [] }, { ...grant, shiftId: 'changed' }, { ...grant, grantVersion: 5 },
  ]) {
    authorize.mockResolvedValueOnce(decision);
    expect((await app.inject(scan)).statusCode).toBe(403);
  }
  const replay = await app.inject({ ...scan, headers: { ...scan.headers, 'x-correlation-id': 'trace-b' } });
  expect(replay.json()).toEqual(first.json());
  expect(effect).toHaveBeenCalledTimes(1);
  expect(authorize).toHaveBeenCalledTimes(9);
  expect(effect.mock.calls[0]).toMatchObject([scan.payload, {
    authority: grant, operationId: scan.headers['idempotency-key'], traceparent,
  }]);
});

it('exposes only validated responses and safe errors, with lookup for lost command results', async () => {
  const { app, dispatch } = setup();
  const conflict = new ServiceError('VERSION_CONFLICT');
  conflict.message = 'private database trace';
  dispatch.mockRejectedValueOnce(conflict);
  const failed = await app.inject(scan);
  expect(failed.statusCode).toBe(409);
  expect(failed.json()).toMatchObject({ code: 'VERSION_CONFLICT', retry: 'NEVER' });
  expect(failed.body).not.toContain('private');
  const badOutput = { ...visitors.operations.checkInVisitor.example.output, secret: 'private' };
  dispatch.mockResolvedValueOnce(badOutput).mockRejectedValueOnce(new Error('private fault'));
  for (let i = 0; i < 2; i++) {
    const response = await app.inject(scan);
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ code: 'UNKNOWN_OUTCOME', retry: 'LOOKUP' });
    expect(response.body).not.toContain('private');
  }
  dispatch.mockResolvedValueOnce(badOutput);
  expect((await app.inject(read)).json().code).toBe('INTERNAL');
});

it('prevents late authorisation from starting work, and distinguishes an outstanding effect', async () => {
  const { app, dispatch, authorize } = setup({ timeoutMs: 50 });
  let release!: (value: Authority) => void;
  authorize.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  expect((await app.inject(scan)).json().code).toBe('UNAVAILABLE');
  release(grant);
  await new Promise(resolve => setImmediate(resolve));
  expect(dispatch).not.toHaveBeenCalled();
  dispatch.mockReturnValueOnce(new Promise(() => {}));
  const pending = await app.inject(scan);
  expect(pending.json()).toMatchObject({ code: 'UNKNOWN_OUTCOME', retry: 'LOOKUP' });
  expect(dispatch).toHaveBeenCalledTimes(1);
});
