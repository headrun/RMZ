// No UI runtime or remote service. Exercise the public shared session interfaces
// with a synthetic employee grant, in-memory signing keys and an injected transport.
import { generateKeyPairSync, randomUUID } from 'node:crypto';

import { operations, type Authority } from '@rmz/contracts';
import { expect, test } from 'vitest';

import { createApiClient, type ApiResponse } from '../../../../packages/api-clients/src/index.ts';
import { createAuthorizer, createTokenIssuer, type GrantRecord } from '../../../../packages/auth-rbac/src/index.ts';
import { createQuerySession, InactiveSessionError } from '../../../../packages/query-hooks/src/index.ts';

function employee(overrides: Partial<Authority> = {}): Authority {
  return {
    principal: 'P1', tenant: 'T1', campus: 'C1', role: 'employee', resource: 'employment-1',
    sessionId: 'session-1', grantId: 'grant-1', grantVersion: 3,
    permissions: [
      operations.issueCampusCredential.permission, operations.getConsentChoices.permission,
      operations.createIncident.permission, operations.getAccessOperationStatus.permission,
    ],
    ...overrides,
  };
}

test('A01-01/02 denies individual scope substitutions, staff actions and stale positive cache hits', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const now = () => Date.UTC(2026, 11, 16);
  const realm = { issuer: 'identity-test', audience: 'employee-test', now };
  const window = { kid: 'test', notBeforeMs: now() - 1000, signUntilMs: now() + 60_000, verifyUntilMs: now() + 90_000 };
  const issue = createTokenIssuer({ ...realm, key: { ...window, privateKey } });
  const grant = (authority: Authority): GrantRecord => ({
    authority, grantActive: true, sessionActive: true, level: 2, mfaVerified: false,
    grantStartsAtMs: now() - 60_000, sessionExpiresAtMs: now() + 90_000,
  });
  const current = grant(employee());
  const control = grant(employee({ principal: 'P2', tenant: 'T2', campus: 'C2', resource: 'employment-2',
    sessionId: 'session-2', grantId: 'grant-2' }));
  const authorize = createAuthorizer({
    ...realm, keys: [{ ...window, publicKey }], cache: async () => 3,
    writer: async binding => binding.grantId === current.authority.grantId ? current : control,
  });
  const token = issue(current);
  const request = { tenant: 'T1', campus: 'C1', permission: operations.issueCampusCredential.permission };
  await expect(authorize(token, request)).resolves.toEqual(current.authority);
  for (const change of [
    { principal: 'P2' }, { tenant: 'T2' }, { campus: 'C2' }, { role: 'guard' }, { role: 'tenant-admin' },
    { resource: 'employment-2' }, { grantVersion: 4 }, { permission: operations.checkInVisitor.permission },
    { permission: operations.acceptIncident.permission }, { permission: operations.offboardEmployee.permission },
  ]) {
    await expect(authorize(token, { ...request, ...change })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
  current.grantActive = false;
  await expect(authorize(token, request)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(authorize(issue(control), { ...request, tenant: 'T2', campus: 'C2' })).resolves.toEqual(control.authority);
});

test('A01-03 retiring a session blocks late consent responses and former notification callbacks', async () => {
  const authority = employee();
  let release!: (response: ApiResponse) => void;
  const pending = new Promise<ApiResponse>(resolve => { release = resolve; });
  const signals: AbortSignal[] = [];
  const api = createApiClient({
    authority, correlationId: () => 'corr-1',
    transport: ({ signal }) => { signals.push(signal); return pending; },
  });
  const old = createQuerySession(authority, api);
  const callback = old.guard(() => 'former notice');
  const response = old.read('getConsentChoices', {});
  old.close();
  expect(signals).toHaveLength(1);
  expect(signals[0].aborted).toBe(true);
  const next = employee({ principal: 'P2', grantId: 'grant-2', sessionId: 'session-2', resource: 'employment-2' });
  const active = createQuerySession(next, createApiClient({
    authority: next,
    transport: async ({ headers }) => ({ status: 200, headers, body: { choices: [] } }),
  }));
  release({ status: 200, headers: { 'x-correlation-id': 'corr-1' }, body: operations.getConsentChoices.example.output });
  await expect(response).rejects.toBeInstanceOf(InactiveSessionError);
  expect(callback()).toBeUndefined();
  await expect(active.read('getConsentChoices', {})).resolves.toEqual({ choices: [] });
  active.close();
});

test('A01-04 PRD-30 a lost SOS acknowledgement prompts a lookup without a second dispatch', async () => {
  const authority = employee();
  const operationId = randomUUID();
  const requests: { method: string; path: string; key?: string }[] = [];
  const api = createApiClient({
    authority,
    transport: async ({ method, path, headers }) => {
      requests.push({ method, path, key: headers['idempotency-key'] });
      if (method === 'POST') throw new Error('Simulated interrupted response');
      return { status: 200, headers, body: { operationId, status: 'COMMITTED', resultId: 'incident-1', version: 1 } };
    },
  });
  const session = createQuerySession(authority, api);
  await expect(session.submit('createIncident', { input: { signalId: 'signal-1' }, idempotencyKey: operationId }))
    .rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', retry: 'LOOKUP' });
  session.suspend();
  await session.resume(async () => authority);
  const status = await session.read('getAccessOperationStatus', { id: operationId });
  expect(status).toMatchObject({ operationId, status: 'COMMITTED', resultId: 'incident-1' });
  expect(requests).toEqual([
    { method: 'POST', path: operations.createIncident.path, key: operationId },
    { method: 'GET', path: operations.getAccessOperationStatus.path.replace('{id}', operationId), key: undefined },
  ]);
  session.close();
});

test('A01-05 an old consent validator cannot cross into a different grant on resume', async () => {
  const authority = employee();
  const tags: (string | undefined)[] = [];
  const api = createApiClient({
    authority,
    transport: async ({ headers }) => {
      tags.push(headers['if-none-match']);
      const responseHeaders = { ...headers, etag: '"choices-1"' };
      if (tags.length === 2) return { status: 304, headers: responseHeaders };
      return { status: 200, headers: responseHeaders, body: operations.getConsentChoices.example.output };
    },
  });
  const session = createQuerySession(authority, api);
  const first = await session.read('getConsentChoices', {});
  await expect(session.read('getConsentChoices', {})).resolves.toEqual(first);
  session.suspend();
  await expect(session.resume(async () => employee({ grantVersion: 4 })))
    .rejects.toBeInstanceOf(InactiveSessionError);
  expect(() => session.read).toThrow(InactiveSessionError);
  expect(tags).toEqual([undefined, '"choices-1"']);
  session.close();
});
