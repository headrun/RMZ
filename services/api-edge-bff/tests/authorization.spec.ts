import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createAuthorizer, createTokenIssuer, type GrantRecord } from '@rmz/auth-rbac';
import { domain as visitors } from '@rmz/contracts/visitors-and-parcels';
import { domain as workplace } from '@rmz/contracts/workplace-services';
import { defineService } from '@rmz/service-runtime';
import { afterEach, expect, it, vi } from 'vitest';
import { buildGateway } from '../src/index.ts';

const apps: ReturnType<typeof buildGateway>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });

const location = { 'x-tenant-id': 'tenant-a', 'x-campus-id': 'campus-a', 'x-correlation-id': 'trace-a' };
const { checkInVisitor } = visitors.operations;
const { getIndoorRoute } = workplace.operations;
const { id: visit, ...scan } = checkInVisitor.example.input;

function setup(role = 'reception') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const realm = { issuer: 'test-identity', audience: 'test-gateway', now: () => 10_000 };
  const window = { kid: 'key-a', notBeforeMs: 0, signUntilMs: 100_000, verifyUntilMs: 200_000 };
  const issue = createTokenIssuer({ ...realm, key: { ...window, privateKey } });
  const record: GrantRecord = {
    authority: {
      principal: 'actor-a', tenant: 'tenant-a', campus: 'campus-a', role,
      resource: 'tower-a', sessionId: 'session-a', grantId: 'grant-a', grantVersion: 7,
      ...(role === 'reception' ? { shiftId: 'morning' } : {}),
      permissions: [getIndoorRoute.permission, checkInVisitor.permission],
    },
    level: 3, grantActive: true, mfaVerified: true, sessionActive: true,
    sessionExpiresAtMs: 80_000, grantStartsAtMs: 1_000, grantEndsAtMs: 50_000,
  };
  const headers = () => ({ ...location, authorization: 'Bearer ' + issue(record) });
  const writer = vi.fn(async () => record);
  const verify = createAuthorizer({
    ...realm, keys: [{ ...window, publicKey }], writer, cache: async () => 7,
  });
  const read = vi.fn(async () => getIndoorRoute.output.parse(getIndoorRoute.example.output));
  const checkIn = vi.fn(async () => checkInVisitor.example.output);
  const authorizeResource = vi.fn(async () => true);
  const app = buildGateway({
    domains: [visitors, workplace], verify, authorizeResource,
    dispatch: {
      [visitors.name]: defineService(visitors, { checkInVisitor: checkIn }).dispatch,
      [workplace.name]: defineService(workplace, { getIndoorRoute: read }).dispatch,
    },
  });
  apps.push(app);
  const original = headers();
  const operationId = randomUUID();
  const post = (body: Record<string, unknown> = scan, extra = {}) => app.inject({
    method: 'POST', url: '/api/v1/visits/' + visit + '/check-ins',
    headers: { ...original, 'idempotency-key': operationId, ...extra }, payload: body,
  });
  const get = (extra = {}, to = 'room-6b') => app.inject({
    method: 'GET', url: '/api/v1/routes?fromLocationId=lobby-a&toLocationId=' + to + '&stepFree=true&mapVersion=4',
    headers: { ...original, ...extra },
  });
  return { record, writer, get, post, headers, read, checkIn, authorizeResource };
}

it('rechecks writer, permission and resource before conditional reads, even with a positive cache', async () => {
  const { get, record, writer, read, authorizeResource } = setup('employee');
  const first = await get();
  expect(first.statusCode).toBe(200);
  const conditional = { 'if-none-match': first.headers.etag, 'x-correlation-id': 'trace-b' };
  const response = await get(conditional);
  expect(response.statusCode).toBe(304);
  expect(response.body).toBe('');
  expect(response.headers.etag).toBe(first.headers.etag);
  expect(response.headers['x-correlation-id']).toBe('trace-b');
  expect(read).toHaveBeenCalledTimes(2);
  expect(authorizeResource).toHaveBeenCalledTimes(2);

  authorizeResource.mockResolvedValueOnce(false);
  expect((await get(conditional)).statusCode).toBe(403);
  writer.mockRejectedValueOnce(new Error('private writer details'));
  const unavailable = await get(conditional);
  expect(unavailable.statusCode).toBe(503);
  expect(unavailable.body).not.toContain('private');
  const permissions = record.authority.permissions;
  record.authority.permissions = [];
  expect((await get(conditional)).statusCode).toBe(403);
  record.authority.permissions = permissions;
  record.authority.grantVersion++;
  const revoked = await get(conditional);
  expect(revoked.statusCode).toBe(403);
  expect(revoked.headers.etag).toBeUndefined();
  expect(writer).toHaveBeenCalledTimes(6);
  expect(read).toHaveBeenCalledTimes(2);
});

it('binds validators to session, employee or guest, operation input, resource, grant and representation', async () => {
  const { get, record, headers, read } = setup('visitor');
  const tag = (await get()).headers.etag;
  const conditional = { 'if-none-match': tag };
  expect((await get(conditional, 'another-place')).statusCode).toBe(200);
  read.mockResolvedValueOnce({ ...getIndoorRoute.output.parse(getIndoorRoute.example.output), mapVersion: 5 });
  const changed = await get(conditional);
  expect(changed.statusCode).toBe(200);
  expect(changed.headers.etag).not.toBe(tag);
  const original = { ...record.authority };
  for (const change of [
    { sessionId: 'another-session' }, { principal: 'another-visitor' }, { resource: 'another-tower' },
    { grantId: 'another-grant' }, { grantVersion: 8 }, { role: 'employee' }, { shiftId: 'another-shift' },
  ]) {
    record.authority = { ...original, ...change };
    const next = await get({ ...headers(), ...conditional });
    expect(next.statusCode).toBe(200);
    expect(next.headers.etag).not.toBe(tag);
  }
});

it('rechecks duty and resource for every replay, with one reception effect for concurrent scans', async () => {
  const { post, record, checkIn, authorizeResource, writer } = setup();
  const attempts = await Promise.all([post(), post(scan, { 'x-correlation-id': 'trace-b' })]);
  expect(attempts.map(reply => reply.statusCode)).toEqual([200, 200]);
  expect(attempts[0].json()).toEqual(attempts[1].json());
  const conflict = await post({ ...scan, expectedVersion: 2 });
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json().code).toBe('IDEMPOTENCY_CONFLICT');
  authorizeResource.mockResolvedValueOnce(false);
  expect((await post()).statusCode).toBe(403);
  record.authority.shiftId = 'afternoon';
  expect((await post()).statusCode).toBe(403);
  record.authority.shiftId = 'morning';
  record.grantEndsAtMs = 10_000;
  expect((await post()).statusCode).toBe(403);
  record.sessionActive = false;
  expect((await post()).statusCode).toBe(401);
  expect(checkIn).toHaveBeenCalledTimes(1);
  expect(writer).toHaveBeenCalledTimes(7);
});

it.each(['site-admin', 'tenant-admin'])('blocks cross-campus and cross-tenant access and stale %s MFA', async role => {
  const { get, record, read } = setup(role);
  expect((await get()).statusCode).toBe(200);
  expect((await get({ 'x-tenant-id': 'tenant-b' })).statusCode).toBe(403);
  expect((await get({ 'x-campus-id': 'campus-b' })).statusCode).toBe(403);
  expect((await get({ authorization: 'Bearer forged-token' })).statusCode).toBe(401);
  record.mfaVerified = false;
  expect((await get()).statusCode).toBe(403);
  expect(read).toHaveBeenCalledTimes(1);
});
