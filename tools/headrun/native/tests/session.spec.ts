import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { operations, type Authority } from '@rmz/contracts';
import { grants } from '../../runtime/grants.ts';
import { signInNative, type NativePilotSession } from '../session';
import {
  logoutNative, mobileApps, nativeApiTransport, nativeContext, nativeLookup, requestNativeCode,
  retirePriorLogin, verifyNativeCode, type MobilePortal,
} from '../transport';

const fake = vi.hoisted(() => ({
  fetch: vi.fn<(url: string, init: RequestInit) => Promise<Response>>(),
  platform: { OS: 'android' }, rows: new Map<string, string>(),
}));
vi.mock('expo/fetch', () => ({ fetch: fake.fetch }));
vi.mock('react-native', () => ({ Platform: fake.platform }));
vi.mock('expo', () => ({ uuid: { v4: () => randomUUID(), v5: (binding: string) => binding, namespace: { url: 'url' } } }));
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 9, isAvailableAsync: async () => true,
  getItemAsync: async (key: string) => fake.rows.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => { fake.rows.set(key, value); },
  deleteItemAsync: async (key: string) => { fake.rows.delete(key); },
}));

const origin = 'https://rmz.headrun.ai';
const csrf = 'c'.repeat(43);
const signal = new AbortController().signal;
const sessions = new Set<NativePilotSession>();
function context(portal: MobilePortal = 'customer', sessionId: string = randomUUID()) {
  const session = { sessionId, portal, expiresAtMs: Date.now() + 600_000, mfaVerified: false };
  const authorities = grants(session).map(record => record.authority);
  return { ...session, authorities, expiresAt: new Date(session.expiresAtMs).toISOString() };
}
let envelope = context();
function reply(url: string, body: unknown, status = 200, headers: Record<string, string> = {}) {
  return Object.defineProperty(Response.json(body, { status, headers }), 'url', { value: url });
}
function delayedReply() {
  let resolve!: (value: Response) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<Response>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function serve(url: string, init: RequestInit) {
  const path = new URL(url).pathname;
  if (path.endsWith('/request')) return reply(url, { ok: true }, 202);
  if (path.endsWith('/context')) return reply(url, envelope, 200, { 'x-csrf-token': csrf });
  if (path.startsWith('/_auth/') && path.endsWith('/session')) return reply(url, { authenticated: false });
  if (path.endsWith('/auth/session')) return reply(url, operations.getIdentitySession.example.output, 200,
    { 'x-correlation-id': new Headers(init.headers).get('x-correlation-id')! });
  return reply(url, { ok: true });
}
async function login(portal: MobilePortal = 'customer') {
  const result = await signInNative(portal, 'email', '003927', signal);
  if (result.state !== 'READY') throw new Error('Missing test session');
  sessions.add(result.session);
  return result.session;
}
beforeEach(() => {
  fake.platform.OS = 'android';
  fake.rows.clear();
  fake.fetch.mockReset().mockImplementation(async (url, init) => serve(url, init));
  envelope = context();
});
afterEach(() => {
  for (const session of sessions) session.close();
  sessions.clear();
  vi.useRealTimers();
});

it('sends approved JSON to the fixed HTTPS origin and lets Expo manage cookies for all six apps', async () => {
  for (const portal of Object.keys(mobileApps) as MobilePortal[]) {
    envelope = context(portal);
    await requestNativeCode(portal, { email: ' test@example.invalid ', intent: 'login' }, signal);
    const session = await login(portal);
    const [[requestUrl, request], [verifyUrl, proof], [contextUrl]] = fake.fetch.mock.calls.slice(-3);
    expect(requestUrl).toBe(origin + '/_auth/' + portal + '/request');
    expect(JSON.parse(String(request.body))).toEqual({ intent: 'login', email: 'test@example.invalid' });
    expect(verifyUrl).toBe(origin + '/_auth/' + portal + '/verify');
    expect(JSON.parse(String(proof.body))).toEqual({ code: '003927' });
    expect(contextUrl).toBe(origin + '/_pilot/' + portal + '/context');
    expect(session.authorities).toEqual(envelope.authorities);
    expect(Object.isFrozen(session.authorities[0].permissions)).toBe(true);
    expect(session.newId()).toMatch(/^[0-9a-f-]{36}$/);
    expect(fake.rows.get('pending-' + portal)).toBe(session.sessionId);
    expect(JSON.stringify(session)).not.toContain(csrf);
  }
  for (const [url, init] of fake.fetch.mock.calls) {
    const headers = new Headers(init.headers);
    expect(url).toMatch(/^https:\/\/rmz\.headrun\.ai\//);
    expect(init).toMatchObject({ credentials: 'include', redirect: 'error' });
    expect(headers.get('origin')).toBe(origin);
    expect(headers.get('cache-control')).toBe('no-store');
    expect(headers.has('cookie') || headers.has('authorization')).toBe(false);
  }
});

it('keeps registration and employer codes customer-only and does not bootstrap from a review', async () => {
  fake.platform.OS = 'ios';
  const form = { intent: 'register', email: 'worker@example.invalid', companyCode: ' headrun ' } as const;
  await expect(requestNativeCode('facilities', form, signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  await expect(requestNativeCode('customer', { ...form, intent: 'login' }, signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  await expect(verifyNativeCode('security', 'employer', 'a'.repeat(43), signal)).rejects.toThrow();
  await expect(verifyNativeCode('customer', 'email', '0001', signal)).rejects.toThrow();
  expect(fake.fetch).not.toHaveBeenCalled();
  await requestNativeCode('customer', form, signal);
  expect(JSON.parse(String(fake.fetch.mock.calls[0][1].body))).toEqual({ ...form, companyCode: 'headrun' });
  const pending = { state: 'REVIEW', caseId: randomUUID() };
  fake.fetch.mockImplementationOnce(async url => reply(url, pending));
  await expect(signInNative('customer', 'email', '002600', signal)).resolves.toEqual(pending);
  expect(fake.fetch).toHaveBeenCalledTimes(2);
  expect(fake.rows.size).toBe(0);
  fake.fetch.mockImplementationOnce(async url => reply(url, { ...pending, caseId: 'wrong' }));
  await expect(verifyNativeCode('customer', 'email', '123456', signal)).rejects.toThrow();
  await expect(verifyNativeCode('customer', 'employer', 'b'.repeat(43), signal)).resolves.toEqual({ state: 'VERIFIED' });
  expect(fake.fetch.mock.calls.at(-1)![0]).toBe(origin + '/_auth/customer/employer-code');
});

it('rejects web execution, other portals, redirects, stale grants, malformed success and leaked errors', async () => {
  fake.platform.OS = 'web';
  await expect(login()).rejects.toThrow();
  fake.platform.OS = 'ios';
  await expect(logoutNative('admin', randomUUID())).rejects.toThrow();
  await expect(logoutNative('../customer', randomUUID())).rejects.toThrow();
  await expect(logoutNative('customer', 'malformed')).rejects.toThrow();
  expect(fake.fetch).not.toHaveBeenCalled();
  fake.fetch.mockImplementationOnce(async () => reply('https://other.invalid/', { ok: true }));
  await expect(login()).rejects.toThrow();
  fake.fetch.mockImplementationOnce(async url => reply(url, { ok: true, secret: 'unsafe' }));
  await expect(login()).rejects.toThrow();
  fake.fetch.mockRejectedValueOnce(new Error('sensitive detail'));
  await expect(login()).rejects.not.toThrow('sensitive detail');
  fake.fetch.mockImplementationOnce(async url => reply(url, envelope));
  await expect(nativeContext('customer', signal)).rejects.toThrow();
  await expect(nativeContext('customer', signal, randomUUID())).rejects.toThrow();
  envelope.authorities[0].campus = 'wrong';
  await expect(login()).rejects.toThrow();
  expect(fake.rows.size).toBe(0);
});

it('binds every API request to its exact session and grant and retires siblings on 401', async () => {
  const session = await login();
  const [grant, other] = session.authorities;
  const first = session.createClient(grant);
  const second = session.createClient(other);
  for (const changed of [{ principal: 'other' }, { role: 'guard' }, { tenant: 'other' }, { campus: 'other' },
    { sessionId: randomUUID() }, { resource: 'other' }, { permissions: [] }, { grantVersion: 2 }]) {
    expect(() => session.createClient({ ...grant, ...changed })).toThrow();
  }
  await expect(first.call('issueLoginCode', operations.issueLoginCode.example.input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(session.tenant(grant)).rejects.toThrow();
  await expect(session.journal(other, first)).rejects.toThrow();
  await expect(first.call('getIdentitySession', {})).resolves.toBeDefined();
  const [url, init] = fake.fetch.mock.calls.at(-1)!;
  expect(url).toBe(origin + '/_pilot/customer/api/v1/auth/session');
  const headers = new Headers(init.headers);
  expect(headers.get('x-rmz-session-id')).toBe(session.sessionId);
  expect(headers.get('x-rmz-grant-id')).toBe(grant.grantId);
  expect(headers.has('x-csrf-token')).toBe(false);
  fake.fetch.mockImplementationOnce(async url => reply(url, {}, 401));
  await expect(first.call('getIdentitySession', {})).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  expect(session.signal.aborted).toBe(true);
  expect(second.matches(other)).toBe(false);
  await expect(second.call('getIdentitySession', {})).rejects.toThrow();
});

it('locks operational selection, rejects stale contexts and cancels only the requested check', async () => {
  envelope = context('parking-valet');
  const session = await login('parking-valet');
  const [first, second] = session.authorities;
  session.createClient(first).close();
  expect(() => session.createClient(second)).toThrow();
  await expect(session.journal(first, session.createClient(first))).rejects.toThrow();
  expect(await session.revalidate(AbortSignal.abort())).toBe(false);
  expect(await session.revalidate()).toBe(true);
  expect(new Headers(fake.fetch.mock.calls.at(-1)![1].headers).get('x-rmz-session-id')).toBe(session.sessionId);
  envelope.authorities[0].grantVersion++;
  expect(await session.revalidate()).toBe(false);
  expect(session.signal.aborted).toBe(true);
});

it('blocks path traversal and preserves CSRF, idempotency and unknown outcomes without replaying', async () => {
  const session = await login();
  const [actor] = session.authorities;
  const transport = nativeApiTransport('customer', actor, csrf, () => {});
  await expect(transport({ method: 'GET', signal, bootstrap: false, headers: {},
    path: '/api/v1/%2E%2E/auth' })).rejects.toThrow();
  const api = session.createClient(actor);
  const idempotencyKey = randomUUID();
  fake.fetch.mockRejectedValueOnce(new Error('disconnected after write'));
  await expect(api.call('requestAccessReview', operations.requestAccessReview.example.input, { idempotencyKey }))
    .rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
  const sends = fake.fetch.mock.calls.filter(([, init]) => new Headers(init.headers).has('idempotency-key'));
  expect(sends).toHaveLength(1);
  const headers = new Headers(sends[0][1].headers);
  expect(headers.get('x-csrf-token')).toBe(csrf);
  expect(headers.get('idempotency-key')).toBe(idempotencyKey);
  expect(fake.fetch.mock.calls.at(-1)![0]).toMatch(/\/context$/);
});

it('reconciles only a matching operation reference under a fresh grant and closes the journal on lock', async () => {
  const session = await login();
  const grant = session.authorities[0];
  const journal = await session.journal(grant, session.createClient(grant));
  const id = randomUUID();
  await journal.reserve(id, 'requestAccessReview');
  const lookup = nativeLookup('customer', grant);
  const ref = (await journal.pending())!;
  expect(ref.id).toBe(id);
  fake.fetch.mockImplementationOnce(async url => reply(url, { ...ref, status: 'CONFIRMED', id: randomUUID() }));
  await expect(lookup(ref, signal)).rejects.toThrow();
  fake.fetch.mockImplementationOnce(async url => reply(url, { ...ref, status: 'TRANSFERRED', caseId: 'case-a' }));
  await expect(lookup(ref, signal)).resolves.toMatchObject({ caseId: 'case-a' });
  fake.fetch.mockImplementation(async (url, init) => url.includes('/outcome?')
    ? reply(url, { id, operation: ref.operation, status: 'CONFIRMED' }) : serve(url, init));
  expect(await journal.review()).toBe('RESOLVED');
  expect(await journal.pending()).toBeUndefined();
  session.close();
  await expect(journal.pending()).rejects.toThrow();
});

it('hides expired content immediately and ignores a late read even if the native adapter ignores cancellation', async () => {
  vi.useFakeTimers();
  envelope.expiresAt = new Date(Date.now() + 500).toISOString();
  const session = await login();
  const api = session.createClient(session.authorities[0]);
  const delayed = delayedReply();
  fake.fetch.mockImplementationOnce(() => delayed.promise);
  const pending = api.call('getIdentitySession', {});
  vi.advanceTimersByTime(500);
  expect(session.signal.aborted).toBe(true);
  const [url, init] = fake.fetch.mock.calls.at(-1)!;
  delayed.resolve(serve(url, init));
  await expect(pending).rejects.toThrow();
  expect(api.matches(session.authorities[0])).toBe(false);
});

it('retains only an opaque ID after a lost sign-out, retries it across restart and cannot revoke another login', async () => {
  const session = await login();
  const failed = delayedReply();
  fake.fetch.mockImplementationOnce(() => failed.promise);
  const retiring = session.logout();
  expect(session.signal.aborted).toBe(true);
  const duplicate = logoutNative('customer', session.sessionId);
  failed.reject(new Error('offline'));
  await expect(retiring).rejects.toThrow();
  await expect(duplicate).rejects.toThrow();
  expect([...fake.rows.values()]).toEqual([session.sessionId]);
  await retirePriorLogin('customer', signal);
  expect(fake.rows.size).toBe(0);
  const calls = fake.fetch.mock.calls.filter(([url]) => url.endsWith('/logout'));
  expect(calls).toHaveLength(2);
  for (const [, init] of calls) {
    expect(new Headers(init.headers).get('x-rmz-session-id')).toBe(session.sessionId);
    expect(init.body).toBe('{}');
  }
  envelope = context();
  const fresh = await login();
  expect(() => fresh.createClient(session.authorities[0])).toThrow();
  await session.logout();
  expect(new Headers(fake.fetch.mock.calls.at(-1)![1].headers).get('x-rmz-session-id')).toBe(session.sessionId);
  expect(fresh.signal.aborted).toBe(false);
});

it('retires a cookie left between proof and local storage, refusing malformed session responses', async () => {
  fake.fetch.mockImplementationOnce(async url => reply(url, { authenticated: true, portal: 'customer',
    sessionId: envelope.sessionId, tenant: 'headrun', campus: 'headrun-pilot' }));
  await retirePriorLogin('customer', signal);
  expect(new Headers(fake.fetch.mock.calls.at(-1)![1].headers).get('x-rmz-session-id')).toBe(envelope.sessionId);
  fake.fetch.mockImplementationOnce(async url => reply(url, { authenticated: true, portal: 'admin' }));
  await expect(retirePriorLogin('customer', signal)).rejects.toThrow();
});

it('issues a guest link only under the verified employee host grant and never returns a foreign link', async () => {
  const principal = randomUUID();
  envelope.authorities = envelope.authorities.map(actor => ({ ...actor, principal }));
  const session = await login();
  const grant = session.authorities.find(actor => actor.resource === 'tower-a') as Authority;
  const input = { id: randomUUID(), memberId: randomUUID() };
  await expect(session.issueGuestLink!(session.authorities[0], input, signal)).rejects.toThrow();
  const link = { url: origin + '/invitation#' + 'a'.repeat(123), expiresAt: session.expiresAt };
  fake.fetch.mockImplementationOnce(async url => reply(url, { ...link, url: 'https://other.invalid/' }));
  await expect(session.issueGuestLink!(grant, input, signal)).rejects.toThrow();
  fake.fetch.mockImplementationOnce(async url => reply(url, link));
  await expect(session.issueGuestLink!(grant, input, signal)).resolves.toEqual(link);
  expect(fake.fetch.mock.calls.at(-1)![0]).toBe(origin + '/_pilot/customer/guest-link');
  session.close();
  await expect(session.issueGuestLink!(grant, input, signal)).rejects.toThrow();
});
