import { randomUUID } from 'node:crypto';
import { failure, statusByCode, type Domain, type ErrorCode } from '@rmz/contracts/core';
import { domain as identity } from '@rmz/contracts/identity-and-tenancy';
import { ServiceError, type GatewayCall } from '@rmz/service-runtime';
import { afterEach, expect, it, vi } from 'vitest';
import { buildGateway, type GatewayOptions } from '../src/index.ts';

const apps: ReturnType<typeof buildGateway>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });

const { getIdentitySession, setConsentChoice, verifySignIn, requestOtp, getEmployeeImport, importEmployees } = identity.operations;
const domain: Domain = {
  ...identity, operations: { getIdentitySession, setConsentChoice, verifySignIn, requestOtp, getEmployeeImport, importEmployees },
};
const context = { 'x-tenant-id': 't1', 'x-campus-id': 'c1', 'x-correlation-id': 'trace-a' };
const auth = { authorization: 'Bearer native-credential' };
const command = { ...context, 'idempotency-key': randomUUID() };
const read = { method: 'GET', url: getIdentitySession.path, headers: { ...context, ...auth } } as const;
const { id: purpose, ...payload } = setConsentChoice.example.input;
const write = {
  method: 'POST', url: '/api/v1/consents/' + purpose, headers: { ...command, ...auth }, payload,
} as const;
const bootstrap = { method: 'POST', url: requestOtp.path, headers: command, payload: requestOtp.example.input } as const;

function setup(overrides: Partial<GatewayOptions> = {}) {
  const dispatch = vi.fn(async (call: GatewayCall) => domain.operations[call.operation].example.output);
  const verify = vi.fn<GatewayOptions['verify']>(async (_token, request) => ({
    tenant: 't1', campus: 'c1', role: 'employee', resource: 'dept', principal: 'alice',
    sessionId: 'session', grantId: 'grant', grantVersion: 1, permissions: [request.permission],
  }));
  const app = buildGateway({
    domains: [domain], verify, authorizeResource: async () => true,
    dispatch: { [domain.name]: dispatch }, ...overrides,
  });
  apps.push(app);
  return { app, dispatch, verify };
}

it('prevents route and bootstrap permission confusion at startup', () => {
  const invalid: Pick<Domain, 'name' | 'operations'>[] = [
    { name: 'other-service', operations: { requestOtp } },
    { name: domain.name, operations: { requestOtp: { ...requestOtp, path: '/api/v1/auth/*' as const } } },
    { name: domain.name, operations: { other: requestOtp } },
    { name: domain.name, operations: { bootstrap: requestOtp } },
    { name: domain.name, operations: { requestOtp: { ...requestOtp, method: 'GET' as const } } },
  ];
  for (const { name, operations } of invalid) {
    expect(() => setup({
      domains: [{ ...domain, name, operations }], dispatch: { [name]: async () => ({}) },
    })).toThrow('Invalid gateway operation');
  }
  expect(() => setup({ dispatch: Object.create({ [domain.name]: async () => ({}) }) })).toThrow('Missing dispatcher');
  expect(() => setup({ timeoutMs: 0 })).toThrow('Invalid gateway timeout');
  expect(() => setup({ domains: [domain, domain] })).toThrow('Invalid gateway operation');
  expect(() => setup({
    browser: { origin: 'null', resolveSession: async () => undefined, verifyBootstrap: async () => false },
  })).toThrow('HTTPS browser origin');
});

it('rejects missing, duplicate, conflicting, reserved and forged context before invoking a service', async () => {
  const { app, dispatch } = setup();
  const badHeaders: Record<string, string | string[]>[] = [
    { ...auth }, { ...read.headers, 'x-tenant-id': ['t1', 't2'] },
    { ...read.headers, 'x-campus-id': 'one,two' }, { ...read.headers, 'x-correlation-id': 'secret trace' },
    { ...read.headers, 'x-role': 'site-admin' }, { ...read.headers, 'x-resource-id': 'new-resource' },
    { ...read.headers, 'x-principal': 'another-person' }, { ...read.headers, 'x-shift-id': 'unverified' },
    { ...read.headers, 'idempotency-key': randomUUID() }, { ...read.headers, traceparent: 'invalid' },
    { ...read.headers, 'if-none-match': '*' }, { ...read.headers, upgrade: 'websocket' },
    { ...read.headers, authorization: ['Bearer one', 'Bearer two'] },
  ];
  for (const headers of badHeaders) {
    const reply = await app.inject({ ...read, headers });
    expect(reply.statusCode).toBe(400);
    expect(failure.parse(reply.json()).correlationId).toBe(reply.headers['x-correlation-id']);
    expect(reply.body).not.toContain('secret trace');
  }
  for (const field of ['x-tenant-id', 'x-campus-id']) {
    const reply = await app.inject({ ...bootstrap, headers: { ...command, [field]: 'identity-vault' } });
    expect(reply.statusCode).toBe(403);
  }
  for (const headers of [
    read.headers, { ...write.headers, 'idempotency-key': 'short' },
    { ...write.headers, 'if-none-match': '"snapshot"' },
  ]) {
    expect((await app.inject({ ...write, headers })).statusCode).toBe(400);
  }
  expect(dispatch).not.toHaveBeenCalled();
});

it('accepts canonical typed inputs only and sanitises Fastify and router failures', async () => {
  const { app, dispatch } = setup();
  for (const q of ['limit=01', 'limit=1e1', 'limit=3.1', 'limit=1&limit=1', 'limit=101', 'role=admin']) {
    const reply = await app.inject({ ...read, url: read.url + '?' + q });
    expect(reply.statusCode).toBe(400);
  }
  const bad = [
    { ...write, payload: { ...payload, id: purpose } },
    { ...write, payload: { ...payload, principal: 'alice' } },
    { ...write, payload: [payload] },
    { ...write, headers: { ...write.headers, 'content-type': 'text/plain' }, payload: 'secret-body' },
    { ...write, headers: { ...write.headers, 'content-type': 'application/json' }, payload: '{"secret-body' },
    { ...write, url: write.url + '?role=admin' },
    { ...read, url: '/api/v1/employees/imports/batch-a?id=batch-b' },
    { ...write, url: '/api/v1/consents/secret-body%zz' },
    { ...write, url: '/api/v1/consents/' + 'b'.repeat(129) },
    { ...bootstrap, url: bootstrap.url + '?unexpected=secret-body' },
  ];
  for (const request of bad) {
    const reply = await app.inject(request);
    expect(reply.statusCode).toBe(400);
    expect(failure.parse(reply.json()).code).toBe('INVALID_INPUT');
    expect(reply.body).not.toContain('secret-body');
  }
  for (const url of ['/api/v1/auth', '/api/v1/auth/verify/extra', '/api/v1/private/secret-body']) {
    const reply = await app.inject({ ...bootstrap, url });
    expect(reply.statusCode).toBe(404);
    expect(reply.body).not.toContain('secret-body');
  }
  expect(dispatch).not.toHaveBeenCalled();
});

it('transports the W-08 4,000-row import above the ordinary body limit', async () => {
  const { app, dispatch } = setup();
  const rows = Array.from({ length: 4000 }, (_, i) => ({
    employeeNumber: 'synthetic-employee-' + i, name: 'A'.repeat(128), workEmail: i + '@' + 'x'.repeat(55) + '.example.invalid',
  }));
  const body = { batchRef: 'bulk-a', source: { kind: 'BULK', rows } };
  expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(1024 * 1024);
  const reply = await app.inject({ ...write, url: importEmployees.path, payload: body });
  expect(reply.statusCode).toBe(200);
  expect(dispatch.mock.calls[0][0].input).toEqual(body);
});

it('denies a verifier response for the wrong scope, role or permission before sending data downstream', async () => {
  const { app, verify, dispatch } = setup();
  const scoped = {
    tenant: 't1', campus: 'c1', role: 'employee', resource: 'dept', principal: 'alice',
    sessionId: 'session', grantId: 'grant', grantVersion: 1, permissions: [getIdentitySession.permission],
  };
  for (const change of [{ tenant: 't2' }, { campus: 'c2' }, { role: 'bootstrap' }, { permissions: [] }]) {
    verify.mockResolvedValueOnce({ ...scoped, ...change });
    expect((await app.inject(read)).statusCode).toBe(403);
  }
  expect(dispatch).not.toHaveBeenCalled();
});

it('requires trusted ownership of each named target under a valid operation permission', async () => {
  const publishedTo = new Map([[purpose, 'dept'], ['restricted', 'other-dept']]);
  const { app, dispatch } = setup({
    authorizeResource: async call => call.operation === 'setConsentChoice'
      && publishedTo.get(String(call.input.id)) === call.authority.resource,
  });
  expect((await app.inject(write)).statusCode).toBe(200);
  const other = await app.inject({ ...write, url: '/api/v1/consents/restricted' });
  expect(other.statusCode).toBe(403);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it('allows cookie sessions only via server resolution, trusted origin and POST anti-forgery checks', async () => {
  const origin = 'https://visitor.example.invalid';
  const cookie = 'other=value; __Host-rmz-session=browser-ref';
  const csrf = { 'x-csrf-token': 'one-time-proof' };
  const resolveSession = vi.fn(async (session: string, proof?: string) =>
    session === 'browser-ref' && (!proof || proof === csrf['x-csrf-token']) ? 'private-access' : undefined);
  const verifyBootstrap = vi.fn(async (proof: string) => proof === csrf['x-csrf-token']);
  const { app, verify, dispatch } = setup({ browser: { origin, resolveSession, verifyBootstrap } });
  const post = { ...command, cookie, origin, ...csrf };
  expect((await app.inject({ ...bootstrap, headers: post })).statusCode).toBe(200);
  expect(verifyBootstrap).toHaveBeenCalledWith('one-time-proof', 'browser-ref');
  expect(verify).not.toHaveBeenCalled();
  expect((await app.inject({ ...read, headers: { ...context, cookie } })).statusCode).toBe(200);
  expect((await app.inject({ ...write, headers: post })).statusCode).toBe(200);
  expect(resolveSession).toHaveBeenLastCalledWith('browser-ref', 'one-time-proof');
  expect(verify).toHaveBeenLastCalledWith('private-access', expect.objectContaining({
    tenant: 't1', campus: 'c1', permission: setConsentChoice.permission,
  }));
  for (const headers of [
    { ...post, origin: 'https://other.example.invalid' }, { ...post, ...auth },
    { ...post, 'sec-fetch-site': 'cross-site' }, { ...command, origin, cookie },
    { ...command, cookie, ...csrf }, { ...post, 'x-csrf-token': 'wrong' },
  ]) {
    expect((await app.inject({ ...bootstrap, headers })).statusCode).toBe(403);
    expect([401, 403]).toContain((await app.inject({ ...write, headers })).statusCode);
  }
  expect((await app.inject({ ...read, headers: { ...context, cookie: cookie + '; ' + cookie } })).statusCode).toBe(401);
  expect((await app.inject({ ...read, headers: { ...context, cookie: 'other=only' } })).statusCode).toBe(401);
  expect(dispatch).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(dispatch.mock.calls)).not.toMatch(/private-access|browser-ref|one-time-proof/);
});

it('uses only contract status, safe messages and retry guidance for typed service failures', async () => {
  const { app, dispatch } = setup();
  for (const [code, status] of Object.entries(statusByCode)) {
    const error = new ServiceError(code as ErrorCode);
    error.message = 'private database exception';
    dispatch.mockRejectedValueOnce(error);
    const reply = await app.inject(write);
    expect(reply.statusCode).toBe(status);
    expect(failure.parse(reply.json())).toMatchObject({ code, correlationId: 'trace-a' });
    expect(reply.body).not.toContain('private');
  }
});

it('fails closed on adapter or response faults and sends uncertain commands to lookup without replay', async () => {
  const { app, dispatch, verify } = setup();
  verify.mockRejectedValueOnce(new Error('private writer details'));
  expect((await app.inject(write)).json().code).toBe('UNAVAILABLE');
  expect(dispatch).not.toHaveBeenCalled();
  dispatch.mockRejectedValueOnce(new Error('private wire details'));
  expect((await app.inject(read)).json().code).toBe('UNAVAILABLE');
  const privateResponse = { ...getIdentitySession.example.output, private: 'credential' };
  dispatch.mockResolvedValueOnce(privateResponse);
  expect((await app.inject(read)).json().code).toBe('INTERNAL');
  dispatch.mockRejectedValueOnce(new Error('private after commit')).mockResolvedValueOnce(privateResponse);
  for (const request of [write, bootstrap]) {
    const reply = await app.inject(request);
    expect(reply.statusCode).toBe(503);
    expect(reply.json()).toMatchObject({ code: 'UNKNOWN_OUTCOME', retry: 'LOOKUP' });
    expect(reply.body).not.toMatch(/private|credential/);
  }
  expect(dispatch).toHaveBeenCalledTimes(4);
});

it('blocks late authority decisions and distinguishes a timeout after dispatch', async () => {
  let release!: (result: boolean) => void;
  const check = new Promise<boolean>(resolve => { release = resolve; });
  const authorizeResource = vi.fn(async () => true).mockReturnValueOnce(check);
  const { app, dispatch } = setup({ timeoutMs: 30, authorizeResource });
  expect((await app.inject(write)).json().code).toBe('UNAVAILABLE');
  release(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(dispatch).not.toHaveBeenCalled();
  dispatch.mockReturnValueOnce(new Promise(() => {}));
  expect((await app.inject(write)).json().code).toBe('UNKNOWN_OUTCOME');
  expect(dispatch).toHaveBeenCalledTimes(1);
});
