import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { guestStore } from '../visits/guest-store.ts';
import { createPilotStore, type ExpectedSession, type PilotAuthOptions, type PilotSession } from './store.ts';

export type { CodeMessage, IdentityFactor, MemberIdentity, PilotAuthOptions, PilotSession } from './store.ts';

export function pilotCsrf(secret: string, session: Pick<PilotSession, 'portal' | 'sessionId'>) {
  return createHmac('sha256', secret)
    .update('pilot-csrf-v1\0' + session.portal + '\0' + session.sessionId).digest('base64url');
}

const canonical = 'https://rmz.headrun.ai';
const requested = z.strictObject({
  email: z.string().min(1).max(254).refine(value => !!value.trim()),
  intent: z.enum(['register', 'login']),
  companyCode: z.string().max(32).optional(),
});
const proof = z.strictObject({
  code: z.string().regex(/^\d{6}$/),
  totp: z.string().regex(/^\d{8}$/).optional(),
  password: z.string().min(1).max(512).optional(),
});
const empty = z.strictObject({});
const issueCode = z.strictObject({ operationId: z.uuid(), employmentId: z.uuid().optional(), totp: z.string().regex(/^\d{8}$/) });
const redeemCode = domain.operations.issueLoginCode.output.pick({ code: true });

function readCookie(request: FastifyRequest, name: string) {
  const values = request.headers.cookie?.split(';').map(value => value.trim())
    .filter(value => value.startsWith(name + '='));
  if (values?.length !== 1) return;
  const value = values[0].slice(name.length + 1);
  if (/^(?:[\w-]{43}|[\w-]{123})$/.test(value)) return value;
}

function reject(reply: FastifyReply, status = 401) {
  return reply.code(status).send({ ok: false });
}

export function registerPilotAuth(app: FastifyInstance, options: PilotAuthOptions) {
  const origin = options.origin ?? canonical;
  const url = new URL(origin);
  if (origin !== canonical && !(url.origin === origin && url.protocol === 'http:'
    && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) throw new Error('Invalid pilot origin');
  const secure = url.protocol === 'https:';
  const prefix = secure ? '__Host-rmz-' : 'rmz-local-';
  const session = (portal: string) => prefix + 'session-' + portal;
  const challenge = (portal: string) => prefix + 'challenge-' + portal;
  const cookie = (name: string, value: string, seconds: number) =>
    name + '=' + value + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + seconds + (secure ? '; Secure' : '');
  const store = createPilotStore(options, origin);
  const guests = guestStore(options, origin);
  function credentials(request: FastifyRequest) {
    const presented = new Map<string, string>();
    for (const portal of store.portals) {
      const value = readCookie(request, session(portal));
      if (value) presented.set(portal, value);
    }
    return presented;
  }

  async function current(request: FastifyRequest, portal: string, touch = true, discoverPortals = false):
    Promise<PilotSession | null> {
    if (!store.portals.includes(portal)) return null;
    const credential = readCookie(request, session(portal));
    const expected = request.headers['x-rmz-session-id'];
    if (expected !== undefined && typeof expected !== 'string') return null;
    if (!credential) return null;
    const presented = credentials(request);
    if (portal === 'visitor' && credential.length === 123)
      return presented.size === 1 ? guests.current(credential, touch, expected) : null;
    return store.current(portal, credential, touch, expected, presented, discoverPortals);
  }

  async function currentAny(request: FastifyRequest) {
    for (const portal of store.portals) {
      const active = await current(request, portal, false, true);
      if (active) return active;
    }
    return null;
  }

  async function currentBySessionId(sessionId: string, signal?: AbortSignal, expected?: ExpectedSession) {
    if (expected?.guestLink) return expected.portal === 'visitor' && guests.byId(sessionId, expected, signal);
    return store.byId(sessionId, signal, expected);
  }

  async function verifyStepUp(request: FastifyRequest, portal: string, totp: string, signal?: AbortSignal) {
    if (!store.portals.includes(portal) || !/^\d{8}$/.test(totp)) return false;
    const credential = readCookie(request, session(portal));
    const expected = request.headers['x-rmz-session-id'];
    if (expected !== undefined && typeof expected !== 'string') return false;
    return !!credential && !!await current(request, portal, false) && store.stepUp(portal, credential, totp, signal, expected);
  }

  // Encapsulate hooks to keep the pilot's private browser endpoints separate
  // from public service contracts. No credentials, factors or request bodies
  // are included in error responses, URLs or application logs.
  app.register(async routes => {
    routes.addHook('onRequest', async (request, reply) => {
      reply.header('cache-control', 'private, no-store').header('x-content-type-options', 'nosniff');
      if (request.url.includes('?')) return reject(reply, 400);
      if (request.method === 'POST') {
        const media = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
        const site = request.headers['sec-fetch-site'];
        if (request.headers.origin !== origin || (site && site !== 'same-origin') || media !== 'application/json')
          return reject(reply, 403);
      }
    });
    routes.setErrorHandler((error, _request, reply) => {
      const status = typeof error === 'object' && error && 'statusCode' in error ? error.statusCode : undefined;
      return reject(reply, status === 400 || status === 413 || status === 415 ? status : 503);
    });

    const endpoint = { bodyLimit: 2048 } as const;
    const signedIn = (reply: FastifyReply, portal: string, credential: string) =>
      reply.header('set-cookie', [
        cookie(challenge(portal), '', 0), cookie(session(portal), credential, 8 * 3600),
      ]).send({ ok: true });

    // The form can select an employment reference. Only the S01 writer can
    // resolve the eligible employee and current version under an MFA issuer.
    routes.post('/_auth/tenant/employer-code', endpoint, async (request, reply) => {
      const input = issueCode.safeParse(request.body);
      if (!input.success) return reject(reply, 400);
      const expected = request.headers['x-rmz-session-id'];
      if (!z.uuid().safeParse(expected).success) return reject(reply);
      const active = await current(request, 'tenant', false);
      if (!active?.mfaVerified || active.role !== 'tenant-admin' || active.sessionId !== expected) return reject(reply);
      const csrf = request.headers['x-csrf-token'];
      if (typeof csrf !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(csrf) ||
        !timingSafeEqual(Buffer.from(csrf), Buffer.from(pilotCsrf(options.secret, active)))) return reject(reply, 403);
      const signal = AbortSignal.timeout(15_000);
      if (!await verifyStepUp(request, 'tenant', input.data.totp, signal)) return reject(reply, 403);
      const result = await store.issueEmployerCode(active, input.data.operationId, signal, input.data.employmentId);
      return result ? reply.send(result) : reject(reply, 429);
    });

    routes.post('/_auth/customer/employer-code', endpoint, async (request, reply) => {
      const input = redeemCode.safeParse(request.body);
      if (!input.success) return reject(reply);
      const credential = await store.verifyEmployerCode(input.data.code, request.ip, AbortSignal.timeout(15_000),
        credentials(request));
      if (credential && typeof credential !== 'string') return reject(reply, 409);
      return credential ? signedIn(reply, 'customer', credential) : reject(reply);
    });

    routes.post<{ Params: { portal: string } }>('/_auth/:portal/request', endpoint, async (request, reply) => {
      const { portal } = request.params;
      const body = requested.safeParse(request.body);
      if (!body.success || !/^[a-z][a-z0-9-]{0,47}$/.test(portal)) return reject(reply, 400);
      const earliest = performance.now() + 1000 + randomInt(500);
      const previous = readCookie(request, challenge(portal));
      const { browser, deliver } = store.portals.includes(portal)
        ? await store.reserve(portal, body.data.email, body.data.intent, previous, request.ip, body.data.companyCode)
        : { browser: randomBytes(32).toString('base64url'), deliver: undefined };
      // Request-scoped compute can stop as soon as the reply leaves. Finish
      // delivery before replying, and mask ordinary timing differences between
      // eligibility, throttling, provider refusal and a successful dispatch.
      if (deliver) {
        try { await deliver(); } catch { routes.log.warn('Pilot code delivery unconfirmed'); }
      }
      const wait = earliest - performance.now();
      if (wait > 0) await delay(wait);
      return reply.header('set-cookie', cookie(challenge(portal), browser, 300))
        .code(202).send({ ok: true });
    });

    routes.post<{ Params: { portal: string } }>('/_auth/:portal/verify', endpoint, async (request, reply) => {
      const { portal } = request.params;
      const browser = readCookie(request, challenge(portal));
      const body = proof.safeParse(request.body);
      if (!body.success || !browser || !store.portals.includes(portal)) return reject(reply);
      const result = await store.verify(portal, browser, body.data, request.ip, credentials(request));
      if (!result) return reject(reply);
      if (typeof result === 'string') return signedIn(reply, portal, result);
      if (result.state === 'CONFLICT') return reject(reply, 409);
      return reply.header('set-cookie', cookie(challenge(portal), '', 0)).send(result);
    });

    function view(active: PilotSession | null) {
      if (!active) return { authenticated: false };
      const { staff: _staff, guestLink: _guest, ...visible } = active;
      return { authenticated: true, ...visible };
    }
    routes.get('/_auth/session', async request => view(await currentAny(request)));
    routes.get<{ Params: { portal: string } }>('/_auth/:portal/session', async request =>
      view(await current(request, request.params.portal, false, true)));

    async function logout(request: FastifyRequest, reply: FastifyReply, target?: string) {
      const expected = request.headers['x-rmz-session-id'];
      if (!empty.safeParse(request.body).success || (target && !store.portals.includes(target))
        || (expected !== undefined && (!target || !z.uuid().safeParse(expected).success))) return reject(reply, 400);
      const cleared: string[] = [];
      let incomplete = false;
      for (const portal of target ? [target] : store.portals) {
        const credential = readCookie(request, session(portal));
        const browser = readCookie(request, challenge(portal));
        if (!credential && !browser && !expected) continue;
        try {
          const result = portal === 'visitor' && credential?.length === 123
            ? await guests.logout(credential, expected as string | undefined)
            : await store.logout(portal, credential, browser, expected as string | undefined);
          if (result === 'conflict') return reject(reply, 409);
          if (result === 'cleared') cleared.push(cookie(session(portal), '', 0), cookie(challenge(portal), '', 0));
        } catch {
          // Keep the failed binding for a retry, but still revoke every other
          // portal presented in this browser, even after an upstream outage.
          incomplete = true;
        }
      }
      if (cleared.length) reply.header('set-cookie', cleared);
      return incomplete ? reject(reply, 503) : reply.send({ ok: true });
    }
    routes.post('/_auth/logout', endpoint, (request, reply) => logout(request, reply));
    routes.post<{ Params: { portal: string } }>('/_auth/:portal/logout', endpoint,
      (request, reply) => logout(request, reply, request.params.portal));
  });
  return { current, currentAny, currentBySessionId, bindDuty: store.bindDuty, verifyStepUp };
}
