import { id, operations, type Authority } from '@rmz/contracts';
import { fetch as expoFetch } from 'expo/fetch';
import { Platform } from 'react-native';
import { z } from 'zod';
import { ApiError, createFetchTransport } from '../../../packages/api-clients/src/index.ts';
import type { BrowserJournalOptions } from '../../../packages/api-clients/src/browser-journal.ts';
import { parseContext } from '../client/context.ts';
import { parseGuestResult, type GuestLinkAccess } from '../visits/guest-client.ts';

export const mobileApps = {
  customer: 'Employee', security: 'Security', 'parking-valet': 'Parking & Valet',
  'front-office': 'Front Office', facilities: 'Facilities', 'delivery-runner': 'Delivery Runner',
} as const;
export type MobilePortal = keyof typeof mobileApps;
const origin = 'https://rmz.headrun.ai';
const unavailable = () => new ApiError('UNAVAILABLE', 'pilot');
const denied = () => new ApiError('FORBIDDEN', 'pilot');
const invalid = () => new ApiError('INVALID_INPUT', 'pilot');
const ok = z.strictObject({ ok: z.literal(true) });
const review = z.strictObject({ state: z.literal('REVIEW'), caseId: z.uuid() });

function slug(portal: string) {
  if (!Object.hasOwn(mobileApps, portal)) throw denied();
  return portal;
}

// Expo's iOS and Android clients manage the host-only HttpOnly cookie jar.
// Never read Set-Cookie or expose a raw response to a view. No relative URL,
// configurable base, browser fallback, or automatic redirect is allowed.
async function send(path: string, options: RequestInit): Promise<Response> {
  const url = origin + path;
  if ((Platform.OS !== 'ios' && Platform.OS !== 'android') || options.signal?.aborted) throw denied();
  const headers = new Headers(options.headers);
  headers.set('origin', origin);
  headers.set('accept', 'application/json');
  headers.set('cache-control', 'no-store');
  let response: Response;
  try {
    response = await expoFetch(url, {
      headers, method: options.method, body: options.body, signal: options.signal,
      credentials: 'include', redirect: 'error',
    });
  } catch {
    throw unavailable();
  }
  if (response.url !== url || response.redirected || options.signal?.aborted) throw unavailable();
  return response;
}

async function json(path: string, options: RequestInit, status = 200) {
  const deadline = AbortSignal.timeout(15_000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const response = await send(path, { ...options, signal });
  if (response.status === 401) throw new ApiError('UNAUTHENTICATED', 'pilot');
  if (response.status === 403) throw denied();
  if (response.status === 429) throw new ApiError('RATE_LIMITED', 'pilot');
  if (response.status !== status || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    throw unavailable();
  }
  try {
    const body: unknown = await response.json();
    if (signal.aborted) throw unavailable();
    return { body, csrf: response.headers.get('x-csrf-token') };
  } catch {
    throw unavailable();
  }
}

function auth(portal: string, route: string, body: object, signal?: AbortSignal, sessionId?: string) {
  return json('/_auth/' + slug(portal) + '/' + route, {
    signal, method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(sessionId && { 'x-rmz-session-id': sessionId }) },
  }, route === 'request' ? 202 : 200);
}

const request = z.strictObject({
  email: z.string().trim().max(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/),
  intent: z.enum(['register', 'login']),
  companyCode: z.string().trim().min(1).max(32).optional(),
});
export type MailRequest = z.input<typeof request>;
export async function requestNativeCode(portal: MobilePortal, input: MailRequest, signal: AbortSignal) {
  const parsed = request.safeParse(input);
  if (!parsed.success || (parsed.data.intent === 'register' && portal !== 'customer') ||
      (parsed.data.intent !== 'register' && parsed.data.companyCode !== undefined)) throw invalid();
  const { body } = await auth(portal, 'request', parsed.data, signal);
  if (!ok.safeParse(body).success) throw unavailable();
}

export async function verifyNativeCode(portal: MobilePortal, method: 'email' | 'employer', code: string, signal: AbortSignal) {
  if (method === 'employer') {
    if (portal !== 'customer' || !operations.issueLoginCode.output.shape.code.safeParse(code).success) throw invalid();
  } else if (method !== 'email' || !/^\d{6}$/.test(code)) throw invalid();
  const { body } = await auth(portal, method === 'email' ? 'verify' : 'employer-code', { code }, signal);
  if (ok.safeParse(body).success) return { state: 'VERIFIED' } as const;
  const pending = review.safeParse(body);
  if (portal === 'customer' && method === 'email' && pending.success) return pending.data;
  throw unavailable();
}

// Coalesce the shift controller's revocation with the login boundary's. Every
// retry includes the *original* session precondition, even after a restart.
const revoking = new Map<string, Promise<void>>();
export async function logoutNative(portal: string, sessionId: string): Promise<void> {
  const key = slug(portal) + '/' + sessionId;
  if (!z.uuid().safeParse(sessionId).success) throw denied();
  const pending = revoking.get(key);
  if (pending) return pending;
  const attempt = auth(portal, 'logout', {}, undefined, sessionId).then(({ body }) => {
    if (!ok.safeParse(body).success) throw unavailable();
  }).finally(() => revoking.delete(key));
  revoking.set(key, attempt);
  return attempt;
}

// Keep just the opaque revocation reference across process death. The server
// still requires the original OS cookie to sign out a live session.
async function pendingLogin(portal: MobilePortal) {
  const key = 'pending-' + slug(portal);
  const secure = await import('expo-secure-store');
  const service = { keychainService: 'rmz.headrun.revocation.v1', keychainAccessible: secure.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
  return {
    read: () => secure.getItemAsync(key, service),
    write: (value: string) => secure.setItemAsync(key, value, service),
    clear: () => secure.deleteItemAsync(key, service),
  };
}

export async function rememberLogin(portal: MobilePortal, sessionId: string) {
  const pending = await pendingLogin(portal);
  if (!z.uuid().safeParse(sessionId).success || await pending.read() !== null) throw denied();
  await pending.write(sessionId);
  if (await pending.read() !== sessionId) throw unavailable();
}

// App restarts never resume an ambient mobile cookie. Also inspect the case
// where the server signed in but the app exited before saving its reference.
export async function retirePriorLogin(portal: MobilePortal, signal: AbortSignal) {
  const pending = await pendingLogin(portal);
  const sessionId = await pending.read();
  if (signal.aborted) throw unavailable();
  if (sessionId !== null) {
    await logoutNative(portal, sessionId);
    if (signal.aborted || await pending.read() !== sessionId) throw unavailable();
    await pending.clear();
    if (await pending.read() !== null) throw unavailable();
  }
  const { body } = await json('/_auth/' + slug(portal) + '/session', { signal });
  if (z.strictObject({ authenticated: z.literal(false) }).safeParse(body).success) return;
  const prior = z.object({
    authenticated: z.literal(true), portal: z.literal(portal), sessionId: z.uuid(),
    tenant: z.literal('headrun'), campus: z.literal('headrun-pilot'),
  }).safeParse(body);
  if (!prior.success || signal.aborted) throw unavailable();
  await logoutNative(portal, prior.data.sessionId);
}

export async function nativeContext(portal: MobilePortal, signal: AbortSignal, expected?: string) {
  const { body, csrf } = await json('/_pilot/' + slug(portal) + '/context', {
    signal, headers: expected ? { 'x-rmz-session-id': expected } : {},
  });
  if (!csrf || !/^[\w-]{43}$/.test(csrf)) throw denied();
  const actor = parseContext(portal, body);
  if (!z.uuid().safeParse(actor.sessionId).success || (expected && actor.sessionId !== expected) ||
      actor.authorities.some(grant => portal === 'customer' ? !!grant.shiftId : !grant.shiftId)) throw denied();
  return { actor, csrf };
}

const scopeHeaders = (grant: Authority) => ({
  'x-rmz-grant-id': grant.grantId, 'x-rmz-session-id': grant.sessionId,
});

export async function nativeGuestLink(grant: Authority, csrf: string, request: Parameters<GuestLinkAccess>[1], signal: AbortSignal) {
  const { body } = await json('/_pilot/customer/guest-link', {
    method: 'POST', signal, body: JSON.stringify(request),
    headers: { ...scopeHeaders(grant), 'x-csrf-token': csrf, 'content-type': 'application/json' },
  });
  return parseGuestResult(body, origin);
}

export function nativeApiTransport(portal: MobilePortal, grant: Authority, csrf: string, check: () => void) {
  const prefix = '/_pilot/' + slug(portal);
  return createFetchTransport({
    mode: 'browser', csrfToken: async () => { check(); return csrf; },
    send: async (path, init) => {
      check();
      if (typeof path !== 'string' || !path.startsWith('/api/v1/') ||
          /[#\\\r\n]/.test(path) || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(path.split('?')[0])) throw denied();
      const headers = new Headers(init?.headers);
      for (const [name, value] of Object.entries(scopeHeaders(grant))) headers.set(name, value);
      return send(prefix + path, { ...init, headers });
    },
  });
}

export function nativeLookup(portal: 'customer', grant: Authority): BrowserJournalOptions['lookup'] {
  return async (ref, signal) => {
    const query = 'operation=' + encodeURIComponent(ref.operation) + '&id=' + encodeURIComponent(ref.id);
    const { body } = await json('/_pilot/' + slug(portal) + '/outcome?' + query, {
      signal, headers: scopeHeaders(grant),
    });
    if (!body || typeof body !== 'object' || !('operation' in body) || body.operation !== ref.operation ||
        !('id' in body) || body.id !== ref.id || !('status' in body)) throw unavailable();
    const proof = { operation: ref.operation, id: ref.id };
    if (body.status === 'PENDING' || body.status === 'CONFIRMED' || body.status === 'REJECTED') {
      return { ...proof, status: body.status };
    }
    if (body.status === 'TRANSFERRED' && 'caseId' in body && typeof body.caseId === 'string' &&
        id.safeParse(body.caseId).success) return { ...proof, status: 'TRANSFERRED', caseId: body.caseId };
    throw unavailable();
  };
}
