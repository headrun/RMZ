import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { id } from '@rmz/contracts/core';
import { importReview } from '@rmz/contracts/identity-and-tenancy';
import { ServiceError } from '@rmz/service-runtime';
import { pilotCsrf, registerPilotAuth, type PilotAuthOptions, type PilotSession } from '../auth/index.ts';
import { renderLaunchpad, renderSignIn, entryCss } from '../entry/index.ts';
import { registerStaffRoutes } from '../staff/index.ts';
import { registerGuestLinks } from '../visits/links.ts';
import { registerRepairMedia } from '../media/server.ts';
import type { loadSite } from '../assets/index.ts';
import type { createCampusRuntime } from '../runtime/index.ts';

export const portals = Object.freeze({
  customer: 'employee', security: 'guard', 'parking-valet': 'parking',
  'delivery-runner': 'runner', facilities: 'facilities', 'front-office': 'reception',
  admin: 'site-admin', tenant: 'tenant-admin', partner: 'outlet', visitor: 'visitor',
});
export const publicOrigin = 'https://rmz.headrun.ai';
type BoundCampus = Awaited<ReturnType<typeof createCampusRuntime>>;
type BoundSite = Awaited<ReturnType<typeof loadSite>>;
export interface HostOptions {
  auth: Omit<PilotAuthOptions, 'portals' | 'identity'>;
  campus: Pick<BoundCampus, 'identity' | 'context' | 'request' | 'outcome'> &
    Partial<Pick<BoundCampus, 'guestLinks' | 'requestImportReview' | 'listImportReviews' | 'acceptImportReview'>>;
  site: Pick<BoundSite, 'send'>;
  loginScript: Buffer;
  campusPhoto: Buffer;
  edgeSecret?: string;
}
const reject = (reply: FastifyReply, status = 403) => reply.code(status).send({ ok: false });
const same = (provided: unknown, expected: string) => typeof provided === 'string'
  && Buffer.byteLength(provided) === Buffer.byteLength(expected)
  && timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
const policy = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "font-src 'self'",
  "img-src 'self' data:", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'",
].join('; ');
const interactive = (p: string) => p === 'admin' || p === 'tenant';
type Params = { portal: string; '*': string };
type Routes = { Params: Params };
const forwarded = ['x-rmz-grant-id', 'x-rmz-session-id', 'x-tenant-id', 'x-campus-id', 'x-correlation-id',
  'if-none-match', 'idempotency-key', 'content-type', 'traceparent'];
const responses = new Set(['x-correlation-id', 'content-type', 'etag', 'retry-after', 'cache-control', 'vary']);
export function createHost(options: HostOptions) {
  const origin = options.auth.origin ?? publicOrigin;
  const hosted = origin === publicOrigin;
  const edgeSecret = options.edgeSecret;
  if (hosted && (!edgeSecret || !/^[\w-]{43,128}$/.test(edgeSecret))) throw Error('Edge verification key required');
  if (process.env.NODE_ENV === 'production' && !hosted) throw Error('Deployment requires the pilot origin');
  const app = Fastify({ logger: false, bodyLimit: 4_194_304, requestTimeout: 30_000, trustProxy: false });
  const csrf = (s: PilotSession) => pilotCsrf(options.auth.secret, s);
  app.setErrorHandler((err, _req, reply) => {
    const code = (err as { statusCode?: number }).statusCode;
    return reject(reply, [400, 401, 403, 404, 413, 415, 429].includes(code ?? 0) ? code : 503);
  });
  app.setNotFoundHandler((_req, reply) => reject(reply, 404));
  app.addHook('onRequest', async (request, reply) => {
    reply.header('cache-control', 'private, no-store').header('x-content-type-options', 'nosniff')
      .header('x-robots-tag', 'noindex, nofollow, noarchive').header('referrer-policy', 'no-referrer')
      .header('x-frame-options', 'DENY').header('content-security-policy', policy)
      .header('permissions-policy', 'microphone=(), geolocation=(), camera=(self)');
    if (hosted) {
      if (!same(request.headers['x-rmz-origin-secret'], edgeSecret!)) return reject(reply, 404);
      const address = request.headers['x-rmz-client-ip'];
      if (typeof address !== 'string' || !isIP(address)) return reject(reply);
      // Only the authenticated edge's own client address is trusted for rate limiting.
      Object.defineProperty(request, 'ip', { value: address });
    }
    if (request.method === 'POST' && request.headers.origin !== origin) return reject(reply);
    if (request.headers.origin && request.headers.origin !== origin) return reject(reply);
    if (request.url.startsWith('/_') && request.headers['sec-fetch-site'] === 'cross-site') return reject(reply);
  });
  const auth = registerPilotAuth(app, { ...options.auth, portals, identity: options.campus.identity });
  registerStaffRoutes(app, auth, { ...options.auth, portals, identity: options.campus.identity });
  app.get('/_entry/style.css', (_r, reply) => reply.type('text/css; charset=utf-8').send(entryCss));
  app.get('/_entry/login.js', (_r, reply) => reply.type('text/javascript').send(options.loginScript));
  app.get('/_entry/campus.jpg', (_r, reply) => reply.type('image/png').send(options.campusPhoto));
  app.get('/favicon.ico', (_r, reply) => reply.code(204).send());
  app.get('/robots.txt', (_r, reply) => reply.type('text/plain').send('User-agent: *\nDisallow: /\n'));
  app.get('/', async (request, reply) => {
    const session = await auth.currentAny(request);
    return reply.type('text/html; charset=utf-8').send(session ? renderLaunchpad(session.portals, session.evaluator === true)
      : renderSignIn('customer'));
  });
  async function portalPage(req: FastifyRequest<Routes>, reply: FastifyReply) {
    const { portal } = req.params;
    if (!Object.hasOwn(portals, portal)) return reject(reply, 404);
    const path = req.params['*'] ?? '';
    if (path === 'index.html') return reply.redirect('/' + portal);
    if (!await auth.current(req, portal, !path)) {
      if (path) return reject(reply, 401);
      return reply.type('text/html; charset=utf-8').send(renderSignIn(portal, interactive(portal)));
    }
    await options.site.send(portal, path, reply);
    return reply;
  }
  app.get<Routes>('/:portal', portalPage);
  app.get<Routes>('/:portal/*', portalPage);
  app.get<Routes>('/_pilot/:portal/context', async (request, reply) => {
    const { portal } = request.params;
    const session = await auth.current(request, portal);
    const previous = request.headers['x-rmz-session-id'];
    if (!session || (previous !== undefined && previous !== session.sessionId)) return reject(reply, 401);
    const context = await options.campus.context(session);
    if (!context.authorities.length) return reject(reply);
    return reply.header('x-csrf-token', csrf(session)).send({
      ...context, sessionId: session.sessionId, expiresAt: session.expiresAt, portal, mfaVerified: session.mfaVerified,
    });
  });
  async function authorize(req: FastifyRequest<Routes>) {
    const session = await auth.current(req, req.params.portal);
    if (!session || session.sessionId !== req.headers['x-rmz-session-id']) return;
    if (req.method === 'POST' && !same(req.headers['x-csrf-token'], csrf(session))) return;
    const grant = req.headers['x-rmz-grant-id'];
    if (typeof grant !== 'string' || !id.safeParse(grant).success) return;
    return { session, grant };
  }
  const shared = { pool: options.auth.pool, secret: options.auth.secret, campus: options.campus, authorize };
  registerGuestLinks(app, { ...shared, origin });
  const media = registerRepairMedia(app, shared);
  // Escalation is an explicit, CSRF-protected command. A read of /outcome
  // cannot open a case or transfer it, even after the browser deadline.
  app.route<Routes>({
    url: '/_pilot/:portal/import-reviews', method: ['GET', 'POST'], bodyLimit: 256,
    async handler(request, reply) {
      const valid = await authorize(request);
      if (!valid) return reject(reply, 401);
      const { session, grant } = valid;
      const { campus } = options;
      if (!session.mfaVerified || !interactive(session.portal) || session.portal !== request.params.portal) return reject(reply);
      if (request.url !== '/_pilot/' + session.portal + '/import-reviews') return reject(reply, 400);
      try {
        if (request.method === 'GET') {
          if (session.portal !== 'admin' || !campus.listImportReviews) return reject(reply);
          return importReview.queue.parse(await campus.listImportReviews(session, grant));
        }
        if (request.method !== 'POST' || !/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
          return reject(reply, 415);
        }
        if (session.portal === 'tenant' && campus.requestImportReview) {
          const input = importReview.request.safeParse(request.body);
          if (!input.success) return reject(reply, 400);
          const result = await campus.requestImportReview(session, grant, input.data.id);
          return importReview.requested.parse({ ...input.data, ...result });
        }
        if (session.portal !== 'admin' || !campus.acceptImportReview) return reject(reply);
        const input = importReview.handover.safeParse(request.body);
        if (!input.success) return reject(reply, 400);
        return importReview.handover.parse(await campus.acceptImportReview(session, grant, input.data.caseId));
      } catch (error) {
        if (error instanceof ServiceError && ['FORBIDDEN', 'NOT_FOUND'].includes(error.code)) return reject(reply);
        return reject(reply, 503);
      }
    },
  });
  app.get<Routes>('/_pilot/:portal/outcome', async (request, reply) => {
    const valid = await authorize(request);
    if (!valid) return reject(reply, 401);
    const query = request.query as Record<string, string>;
    if (Object.keys(query).length !== 2 || !id.safeParse(query.id).success || !id.safeParse(query.operation).success)
      return reject(reply, 400);
    return options.campus.outcome(valid.session, valid.grant, query.operation, query.id);
  });
  app.route<Routes>({
    url: '/_pilot/:portal/api/v1/*', method: ['GET', 'POST'],
    async handler(request, reply) {
      const valid = await authorize(request);
      if (!valid) return reject(reply, 401);
      const prefix = '/_pilot/' + valid.session.portal;
      if (!request.url.startsWith(prefix + '/api/v1/')) return reject(reply, 400);
      const headers: Record<string, string> = {};
      for (const header of forwarded) {
        const value = request.headers[header];
        if (typeof value === 'string') headers[header] = value;
      }
      const result = await media.request(valid.session, {
        method: request.method === 'POST' ? 'POST' : 'GET', path: request.url.slice(prefix.length), headers,
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
      });
      for (const [k, v] of Object.entries(result.headers)) if (responses.has(k.toLowerCase())) reply.header(k, v);
      return reply.code(result.status).send(result.body);
    },
  });
  return { app, auth };
}
