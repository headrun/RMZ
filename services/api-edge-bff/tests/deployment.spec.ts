import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { AuthError, createAuthorizer, createTokenIssuer, type GrantRecord } from '@rmz/auth-rbac';
import { domain as access } from '@rmz/contracts/access-and-safety';
import { guidance } from '@rmz/contracts/core';
import { defineService, ServiceError } from '@rmz/service-runtime';
import { afterEach, expect, it, vi } from 'vitest';
import { buildDeploymentGateway, startGateway, type DeploymentGatewayOptions } from '../src/index.ts';
import { privateServers, providers, response } from './providers.ts';

const { createIncident, getAccessOperationStatus } = access.operations;
const operationId = randomUUID();
const context = {
  'x-tenant-id': 'tenant-a', 'x-campus-id': 'campus-a', 'x-correlation-id': 'trace-a',
  authorization: 'Bearer device-subject',
};
const command = {
  method: 'POST', url: createIncident.path, payload: createIncident.example.input,
  headers: { ...context, 'idempotency-key': operationId },
} as const;
const lookup = {
  method: 'GET', url: getAccessOperationStatus.path.replace('{id}', operationId), headers: context,
} as const;
const apps: { close(): Promise<unknown> }[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });

function setup(options: DeploymentGatewayOptions) {
  const app = buildDeploymentGateway(options);
  apps.push(app);
  return app;
}

it('requires trusted providers and a complete map of distinct HTTPS targets and audiences before binding', async () => {
  const options = providers();
  for (const key of ['workloadToken', 'exchangeActor', 'verify', 'authorizeResource', 'transport', 'services']) {
    expect(() => buildDeploymentGateway({ ...options, [key]: undefined })).toThrow();
  }
  const { services } = options;
  const target = services[access.name];
  for (const change of [
    { origin: 'http://insecure.invalid' }, { origin: 'https://user:secret@private.invalid' },
    { origin: 'https://private.invalid/extra' }, { origin: services.events.origin },
    { audience: services.events.audience }, { audience: '' }, { audience: 'broken\r\n' },
  ]) {
    expect(() => buildDeploymentGateway({
      ...options, services: { ...services, [access.name]: { ...target, ...change } },
    })).toThrow('Invalid service endpoint or audience');
  }
  await expect(startGateway(options, { host: '', port: -1 })).rejects.toThrow('Invalid gateway listener');
  const app = await startGateway(options, { host: '127.0.0.1', port: 0 });
  apps.push(app);
  expect(app.server.listening).toBe(true);
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback');
  await expect(startGateway(options, { host: '127.0.0.1', port: address.port })).rejects.toThrow('could not bind');
  await app.close();
  expect(app.server.listening).toBe(false);
  expect(options.transport).not.toHaveBeenCalled();
});

it('reconciles a lost committed command by scoped status and preserves the original receipt across traces', async () => {
  const options = providers();
  const effect = vi.fn(async () => createIncident.example.output);
  const service = defineService(access, {
    createIncident: effect,
    getAccessOperationStatus: ({ id }) => ({
      operationId: id, status: 'COMMITTED', resultId: createIncident.example.output.incidentId, version: 1,
    }),
  });
  const privateApp = privateServers([access], service.dispatch);
  apps.push(privateApp);
  options.transport.mockImplementation(privateApp.transport).mockImplementationOnce(async request => {
    await privateApp.transport(request);
    throw new ServiceError('FORBIDDEN'); // An exception cannot establish an authenticated service refusal.
  });
  const app = setup(options);
  const unknown = await app.inject(command);
  expect(unknown.json()).toMatchObject({ code: 'UNKNOWN_OUTCOME', retry: 'LOOKUP' });
  expect(options.transport).toHaveBeenCalledTimes(1);
  expect(effect).toHaveBeenCalledTimes(1);
  const status = await app.inject(lookup);
  expect(status.json()).toMatchObject({ operationId, status: 'COMMITTED', resultId: 'sos1' });
  expect(options.transport.mock.lastCall![0].headers.has('idempotency-key')).toBe(false);
  options.authorizeResource.mockResolvedValueOnce(false);
  expect((await app.inject(lookup)).statusCode).toBe(403);
  expect(options.transport).toHaveBeenCalledTimes(2);
  const same = await app.inject({ ...command, headers: { ...command.headers, 'x-correlation-id': 'trace-b' } });
  expect(same.json()).toEqual(createIncident.example.output);
  const conflict = await app.inject({ ...command, payload: { signalId: 'changed' } });
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json()).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', retry: 'NEVER' });
  expect(effect).toHaveBeenCalledTimes(1);
  options.exchangeActor.mockResolvedValueOnce('wrong-service-delegation');
  expect((await app.inject(command)).statusCode).toBe(403);
  options.workloadToken.mockResolvedValueOnce('wrong-service-workload');
  expect((await app.inject(lookup)).statusCode).toBe(401);
  expect(effect).toHaveBeenCalledTimes(1);
});

it('checks the private audience and current duty again after exchanging a signed gateway credential', async () => {
  const options = providers();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const window = { kid: 'synthetic', notBeforeMs: 0, signUntilMs: 60_000, verifyUntilMs: 90_000 };
  const record: GrantRecord = {
    authority: {
      principal: 'operator', tenant: 'tenant-a', campus: 'campus-a', role: 'guard', shiftId: 'day',
      sessionId: 'active', resource: 'gate', grantId: 'grant', grantVersion: 5,
      permissions: [getAccessOperationStatus.permission],
    },
    level: 2, grantActive: true, sessionActive: true, mfaVerified: false,
    sessionExpiresAtMs: 50_000, grantStartsAtMs: 0, grantEndsAtMs: 40_000,
  };
  const realm = { issuer: 'test-identity', now: () => 10_000 };
  const issue = (audience: string) => createTokenIssuer({ ...realm, audience, key: { ...window, privateKey } })(record);
  const forAudience = (audience: string) => createAuthorizer({
    ...realm, audience, keys: [{ ...window, publicKey }], writer: async () => record,
  });
  const verifyPrivate = forAudience(options.services[access.name].audience);
  const dispatch = vi.fn(async () => ({ ...getAccessOperationStatus.example.output, operationId }));
  const service = privateServers([access], dispatch, async ({ delegation, tenant, campus, permission }, signal) => {
    if (!delegation) return null;
    try { return await verifyPrivate(delegation, { tenant, campus, permission, signal }); }
    catch (error) { throw new ServiceError(error instanceof AuthError ? error.code : 'UNAVAILABLE'); }
  });
  apps.push(service);
  options.transport.mockImplementation(service.transport);
  options.exchangeActor.mockImplementation(async ({ target }) => issue(target.audience));
  const app = setup({ ...options, verify: forAudience('edge') });
  const read = { ...lookup, headers: { ...context, authorization: 'Bearer ' + issue('edge') } };
  expect((await app.inject(read)).statusCode).toBe(200);
  options.exchangeActor.mockResolvedValueOnce(issue(options.services.events.audience));
  expect((await app.inject(read)).statusCode).toBe(401);
  options.transport.mockImplementationOnce(async request => {
    record.authority.shiftId = 'night';
    return service.transport(request);
  });
  expect((await app.inject(read)).statusCode).toBe(403);
  expect((await app.inject(read)).statusCode).toBe(403);
  expect(options.transport).toHaveBeenCalledTimes(3);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it('fails before dispatch on credential reuse, provider faults, bad scope and late exchange', async () => {
  const options = providers();
  const app = setup({ ...options, timeoutMs: 75 });
  const fail = async () => {
    const reply = await app.inject(command);
    expect(reply.json()).toMatchObject({ code: 'UNAVAILABLE' });
    expect(reply.body).not.toMatch(/secret|device-subject|workload/);
  };
  options.workloadToken.mockResolvedValueOnce('device-subject');
  await fail();
  options.exchangeActor.mockResolvedValueOnce('device-subject');
  await fail();
  options.exchangeActor.mockResolvedValueOnce('workload-internal-' + access.name);
  await fail();
  options.exchangeActor.mockResolvedValueOnce('secret\r\n');
  await fail();
  options.exchangeActor.mockRejectedValueOnce(new Error('secret'));
  await fail();
  const wrongSite = await app.inject({ ...command, headers: { ...command.headers, 'x-campus-id': 'campus-b' } });
  expect(wrongSite.statusCode).toBe(403);
  expect((await app.inject({ ...command, headers: {
    ...command.headers, 'x-rmz-delegation': 'forged',
  } })).statusCode).toBe(400);
  let release!: (value: string) => void;
  options.exchangeActor.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  await fail();
  expect(options.exchangeActor.mock.lastCall![1].aborted).toBe(true);
  release('after-timeout');
  await new Promise(resolve => setImmediate(resolve));
  expect(options.transport).not.toHaveBeenCalled();
  options.transport.mockReturnValueOnce(new Promise(() => {}));
  expect((await app.inject(command)).json().code).toBe('UNKNOWN_OUTCOME');
  expect(options.transport.mock.lastCall![0].signal.aborted).toBe(true);
  expect(options.transport).toHaveBeenCalledTimes(1);
});

it('treats wrong-peer, redirected, uncorrelated, malformed and server failures as uncertain after send', async () => {
  const options = providers();
  const app = setup(options);
  const refusal = { code: 'FORBIDDEN', message: guidance.FORBIDDEN[0], retry: 'NEVER', correlationId: 'trace-a' };
  const faults: ((request: Request) => Response)[] = [
    req => response(new Request(req.url + '/other'), refusal, 403),
    req => Object.defineProperty(response(req, refusal, 403), 'redirected', { value: true }),
    req => {
      const res = response(req, refusal, 403);
      res.headers.set('x-correlation-id', 'other');
      return res;
    },
    req => response(req, { ...refusal, correlationId: 'other' }, 403),
    req => response(req, { ...refusal, message: 'secret' }, 403),
    req => response(req, { ...refusal, retry: 'BACKOFF' }, 403),
    req => response(req, refusal, 401),
    req => response(req, { ...refusal, code: 'INTERNAL', message: guidance.INTERNAL[0] }, 500),
    req => response(req, { ...createIncident.example.output, private: 'secret' }),
    req => response(req, { debug: 'secret' }, 503),
  ];
  for (const fault of faults) {
    options.transport.mockImplementationOnce(async req => fault(req));
    const reply = await app.inject(command);
    expect(reply.json()).toMatchObject({ code: 'UNKNOWN_OUTCOME', retry: 'LOOKUP' });
    expect(reply.body).not.toContain('secret');
    expect(reply.headers['set-cookie']).toBeUndefined();
  }
  options.transport.mockRejectedValueOnce(new ServiceError('FORBIDDEN'));
  expect((await app.inject(lookup)).json().code).toBe('UNAVAILABLE');
  expect(options.transport).toHaveBeenCalledTimes(faults.length + 1);
});
