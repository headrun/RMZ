import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import { ServiceError } from '@rmz/service-runtime';
import { afterEach, expect, it, vi } from 'vitest';
import {
  buildDeploymentGateway, type BrowserAttachment, type DeploymentBrowser,
} from '../src/index.ts';
import { privateServers, providers } from './providers.ts';

const { verifySignIn, revokeIdentitySession, getIdentitySession } = domain.operations;
const host = 'admin.example.invalid';
const origin = 'https://' + host;
const metadata = { host, 'x-tenant-id': 'tenant-a', 'x-campus-id': 'campus-a', 'x-correlation-id': 'trace-a' };
const login = {
  method: 'POST', url: verifySignIn.path, payload: verifySignIn.example.input,
  headers: { ...metadata, origin, 'x-csrf-token': 'bootstrap-proof', 'idempotency-key': randomUUID() },
} as const;
const apps: { close(): Promise<unknown> }[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });

function browserProvider() {
  const sessions = new Map<string, string>();
  const handoffs = new Map<string, BrowserAttachment['completion']>();
  const browser = {
    origin,
    verifyBootstrap: vi.fn<DeploymentBrowser['verifyBootstrap']>(async csrf => csrf === 'bootstrap-proof'),
    resolveSession: vi.fn<DeploymentBrowser['resolveSession']>(async (session, proof) =>
      sessions.has(session) && (!proof || sessions.get(session) === proof) ? 'server-access' : undefined),
    attachSession: vi.fn<DeploymentBrowser['attachSession']>(async binding => {
      const { completion, previousSession, session, csrfToken } = binding;
      if (!isDeepStrictEqual(handoffs.get(completion.operationId), completion)) return false;
      handoffs.delete(completion.operationId);
      if (previousSession) sessions.delete(previousSession);
      sessions.set(session, csrfToken);
      return true;
    }),
    clearSession: vi.fn<DeploymentBrowser['clearSession']>(async session => sessions.delete(session)),
  };
  return { browser, handoffs, sessions };
}

function setup() {
  const options = providers();
  const { browser, handoffs, sessions } = browserProvider();
  const signedIn = { ...verifySignIn.example.output.result, expiresAt: new Date(Date.now() + 120_000).toISOString() };
  const server = privateServers([domain], async call => {
    if (call.operation === 'verifySignIn') return { result: signedIn };
    if (call.operation === 'getIdentitySession') return getIdentitySession.example.output;
    if (call.operation === 'revokeIdentitySession') return { ...revokeIdentitySession.example.output, sessionId: call.input.id };
    throw new ServiceError('FORBIDDEN');
  });
  options.transport.mockImplementation(server.transport);
  const app = buildDeploymentGateway({ ...options, browser: [browser] });
  apps.push(server, app);
  function confirm(operationId = login.headers['idempotency-key']) {
    handoffs.set(operationId, {
      tenant: 'tenant-a', campus: 'campus-a', operationId, correlationId: 'trace-a', result: { ...signedIn },
    });
  }
  return { options, browser, app, sessions, confirm, signedIn };
}

it('requires unique HTTPS application hosts and the complete browser binding interface', () => {
  const options = providers();
  const { browser } = browserProvider();
  for (const config of [[browser, browser], { ...browser, origin: 'http://' + host }, { ...browser, origin: origin + '/' }]) {
    expect(() => buildDeploymentGateway({ ...options, browser: config })).toThrow('Invalid browser session');
  }
  expect(() => buildDeploymentGateway({
    ...options, browser: { ...browser, attachSession: undefined } as unknown as DeploymentBrowser,
  })).toThrow('Invalid browser session');
});

it('issues fresh host-only cookies after matching a one-use Identity handoff, then checks and clears only that session', async () => {
  const { options, browser, app, sessions, confirm, signedIn } = setup();
  confirm();
  const result = await app.inject(login);
  expect(result.json()).toEqual({ result: signedIn });
  const { session, csrfToken } = browser.attachSession.mock.lastCall![0];
  expect(session).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(session).not.toBe(csrfToken);
  const [privateCookie, publicCookie] = result.headers['set-cookie'] as string[];
  expect(privateCookie).toMatch(new RegExp('^__Host-rmz-session=' + session +
    '; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=[1-9][0-9]*$'));
  expect(publicCookie).toMatch(new RegExp('^__Host-rmz-csrf=' + csrfToken +
    '; Secure; SameSite=Strict; Path=/; Max-Age=[1-9][0-9]*$'));
  expect(result.body).not.toContain(session);
  expect(result.body).not.toContain(csrfToken);
  expect(options.exchangeActor).not.toHaveBeenCalled();
  const cookie = privateCookie.split(';')[0] + '; ' + publicCookie.split(';')[0];
  const read = { method: 'GET', url: getIdentitySession.path, headers: { ...metadata, cookie } } as const;
  expect((await app.inject(read)).statusCode).toBe(200);
  expect(options.exchangeActor.mock.lastCall![0].subjectToken).toBe('server-access');
  const logout = {
    method: 'POST', url: revokeIdentitySession.path.replace('{id}', 'session-a'), payload: { expectedVersion: 1 },
    headers: { ...metadata, origin, cookie, 'x-csrf-token': csrfToken, 'idempotency-key': randomUUID() },
  } as const;
  const fake = 'a'.repeat(43);
  for (const patch of [
    { cookie: privateCookie.split(';')[0] }, { 'x-csrf-token': fake },
    { cookie: cookie.replace(csrfToken, fake), 'x-csrf-token': fake },
    { cookie: cookie.replace(session, 'selected-by-client') }, { host: 'other.example.invalid' },
    { cookie: cookie + '; __Host-rmz-csrf=' + fake }, { 'sec-fetch-site': 'cross-site' },
  ]) {
    const denied = await app.inject({ ...logout, headers: { ...logout.headers, ...patch } });
    expect([401, 403]).toContain(denied.statusCode);
    expect(denied.headers['set-cookie']).toBeUndefined();
  }
  expect(options.transport).toHaveBeenCalledTimes(2);
  const other = await app.inject({ ...logout, url: logout.url.replace('session-a', 'session-b') });
  expect(other.statusCode).toBe(200);
  expect(other.headers['set-cookie']).toBeUndefined();
  expect(browser.clearSession).not.toHaveBeenCalled();
  const signedOut = await app.inject(logout);
  expect(signedOut.statusCode).toBe(200);
  expect(signedOut.headers['set-cookie']).toEqual([
    '__Host-rmz-session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0',
    '__Host-rmz-csrf=; Secure; SameSite=Strict; Path=/; Max-Age=0',
  ]);
  expect(sessions.size).toBe(0);
  expect((await app.inject(read)).statusCode).toBe(401);
  for (const [request] of options.transport.mock.calls) {
    const wire = JSON.stringify(Object.fromEntries(request.headers));
    for (const secret of ['server-access', session, csrfToken, 'bootstrap-proof', origin]) expect(wire).not.toContain(secret);
  }
});

it('never attaches expired, replayed, missing, wrong-scope, failed, review or native sign-ins', async () => {
  const { app, confirm, browser, options, signedIn } = setup();
  for (const patch of [
    { origin: 'https://other.example.invalid' }, { host: 'other.example.invalid', 'x-forwarded-host': host },
    { 'x-csrf-token': 'forged' }, { authorization: 'Bearer mixed' },
  ]) {
    expect((await app.inject({ ...login, headers: { ...login.headers, ...patch } })).statusCode).toBe(403);
  }
  expect(options.transport).not.toHaveBeenCalled();
  const noAttachment = async (headers: Record<string, string>, expected = 503) => {
    const reply = await app.inject({ ...login, headers });
    expect(reply.statusCode).toBe(expected);
    if (expected === 503) expect(reply.json().code).toBe('UNKNOWN_OUTCOME');
    expect(reply.headers['set-cookie']).toBeUndefined();
  };
  await noAttachment(login.headers);
  confirm();
  await noAttachment({ ...login.headers, 'x-campus-id': 'campus-b' });
  await noAttachment({ ...login.headers, 'x-correlation-id': 'another-trace' });
  await noAttachment({ ...login.headers, 'idempotency-key': randomUUID() });
  browser.attachSession.mockRejectedValueOnce(new ServiceError('FORBIDDEN'));
  await noAttachment(login.headers);
  expect((await app.inject(login)).statusCode).toBe(200);
  await noAttachment(login.headers);
  browser.attachSession.mockClear();
  await noAttachment({ ...metadata, 'idempotency-key': randomUUID() }, 200);
  const review = privateServers([domain], async () => ({ result: { state: 'REVIEW', caseId: 'review-a' } }));
  apps.push(review);
  options.transport.mockImplementationOnce(review.transport);
  await noAttachment(login.headers, 200);
  signedIn.expiresAt = '2000-01-01T00:00:00Z';
  await noAttachment(login.headers);
  expect(browser.attachSession).not.toHaveBeenCalled();
});

it.each(['before dispatch', 'after submission'])('rotates the browser handle and keeps sign-out final on failure %s', async stage => {
  const { app, confirm, sessions, browser, options } = setup();
  const previous = 'p'.repeat(43);
  sessions.set(previous, 'c'.repeat(43));
  confirm();
  const reply = await app.inject({ ...login, headers: { ...login.headers, cookie: '__Host-rmz-session=' + previous } });
  expect(reply.statusCode).toBe(200);
  expect(sessions.has(previous)).toBe(false);
  const { session, csrfToken } = browser.attachSession.mock.lastCall![0];
  expect(session).not.toBe(previous);
  const cookie = '__Host-rmz-session=' + session + '; __Host-rmz-csrf=' + csrfToken;
  const preflight = stage === 'before dispatch';
  if (preflight) options.workloadToken.mockRejectedValueOnce(new Error('issuer unavailable'));
  else options.transport.mockRejectedValueOnce(new Error('lost reply'));
  const logout = await app.inject({
    method: 'POST', url: revokeIdentitySession.path.replace('{id}', 'session-a'), payload: { expectedVersion: 1 },
    headers: { ...metadata, origin, cookie, 'x-csrf-token': csrfToken, 'idempotency-key': randomUUID() },
  });
  expect(logout.json().code).toBe(preflight ? 'UNAVAILABLE' : 'UNKNOWN_OUTCOME');
  expect(logout.headers['set-cookie']).toHaveLength(2);
  expect(sessions.size).toBe(0);
  expect(options.transport).toHaveBeenCalledTimes(preflight ? 1 : 2);
});
