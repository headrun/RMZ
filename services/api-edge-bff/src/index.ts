import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import fastify, { type FastifyReply } from 'fastify';
import { AuthError, type Authorizer } from '@rmz/auth-rbac';
import {
  authority, failure, guidance, id, isBootstrap, isTemporaryCredential, statusByCode,
  type Authority, type Domain, type ErrorCode,
} from '@rmz/contracts/core';
import { role } from '@rmz/contracts/identity-and-tenancy';
import { ServiceError, type GatewayCall } from '@rmz/service-runtime';
import { attachBrowser, credentials, detachBrowser, type BrowserSessions, type SelectedBrowser } from './credentials.ts';
import { deployment, type DeploymentGatewayOptions, type PrepareDispatch } from './deployment.ts';
import { compileRoute } from './wire.ts';

export type { BrowserSessions, BrowserAttachment, DeploymentBrowser } from './credentials.ts';
export type { ActorExchange, DeploymentGatewayOptions, ServiceName, ServiceTarget } from './deployment.ts';

type Dispatch = (call: GatewayCall, signal: AbortSignal) => Promise<unknown>;

export interface GatewayOptions {
  domains: readonly Domain[];
  /** Identity authorizer backed by the active writer. No gateway permission cache. */
  verify: Authorizer;
  /** Resolve resource ownership using trusted records, including for list and status operations. */
  authorizeResource: (call: GatewayCall & { authority: Authority }, signal: AbortSignal) => Promise<boolean>;
  dispatch: Readonly<Record<string, Dispatch>>;
  browser?: BrowserSessions;
  timeoutMs?: number;
}

function respond(reply: FastifyReply, code: ErrorCode) {
  const [message, retry] = guidance[code];
  const correlationId = reply.request.id;
  return reply.header('cache-control', 'private, no-store').header('x-correlation-id', correlationId)
    .code(statusByCode[code]).send(failure.parse({ code, message, retry, correlationId }));
}

function isPublicError(error: unknown): error is ServiceError | AuthError {
  return (error instanceof ServiceError || error instanceof AuthError)
    && typeof error.code === 'string' && Object.hasOwn(statusByCode, error.code);
}

// Bound non-cooperative adapters too. An abandoned check must never resume dispatch.
async function bounded<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    const result = await Promise.race([run(), cancelled]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function authorize(
  token: string | undefined, call: GatewayCall, permission: string,
  bootstrap: boolean, options: Runtime, signal: AbortSignal,
): Promise<GatewayCall> {
  if (bootstrap) return call;
  if (!token) throw new AuthError('UNAUTHENTICATED');
  const { tenant, campus } = call;
  const current = authority.safeParse(await bounded(signal,
    () => options.verify(token, { tenant, campus, permission, signal })));
  if (!current.success || current.data.tenant !== tenant || current.data.campus !== campus
    || !role.safeParse(current.data.role).success || !current.data.permissions.includes(permission)) {
    throw new AuthError('FORBIDDEN');
  }

  const protectedCall = { ...call, authority: current.data };
  if (await bounded(signal, () => options.authorizeResource(structuredClone(protectedCall), signal)) !== true) {
    throw new AuthError('FORBIDDEN');
  }
  return protectedCall;
}

interface Runtime extends Pick<GatewayOptions, 'domains' | 'verify' | 'authorizeResource' | 'timeoutMs'> {
  bind(domain: Domain): PrepareDispatch;
  selectBrowser(host: string): SelectedBrowser | undefined;
}

export function buildGateway(options: GatewayOptions) {
  if (options.browser) {
    const { origin } = options.browser;
    if (!origin.startsWith('https://') || new URL(origin).origin !== origin) {
      throw new TypeError('Expected a trusted HTTPS browser origin');
    }
  }
  return configure({
    ...options, selectBrowser: () => options.browser ? { provider: options.browser } : undefined,
    bind(domain) {
      const dispatch = options.dispatch[domain.name];
      if (!Object.hasOwn(options.dispatch, domain.name) || typeof dispatch !== 'function') {
        throw new Error(`Missing dispatcher for ${domain.name}`);
      }
      return async (call, _token, signal) => () => dispatch(call, signal);
    },
  });
}

/** Deployment entrypoint. The host owns listener, readiness and provider shutdown. */
export function buildDeploymentGateway(options: DeploymentGatewayOptions) {
  return configure(deployment(options));
}

/** Optional standalone listener for an explicitly provisioned host. */
export async function startGateway(options: DeploymentGatewayOptions, listen: { host: string; port: number }) {
  if (!listen || !isIP(listen.host) || !Number.isInteger(listen.port) || listen.port < 0 || listen.port > 65535) {
    throw new TypeError('Invalid gateway listener');
  }
  const app = buildDeploymentGateway(options);
  try {
    await app.listen({ host: listen.host, port: listen.port });
    return app;
  } catch {
    await app.close();
    throw new Error('Gateway could not bind');
  }
}

function configure(options: Runtime) {
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new TypeError('Invalid gateway timeout');
  }
  const app = fastify({
    exposeHeadRoutes: false,
    requestIdHeader: false,
    genReqId: req => id.safeParse(req.headers['x-correlation-id']).data ?? randomUUID(),
    routerOptions: { maxParamLength: 128 },
    frameworkErrors: (_error, _request, reply) => { respond(reply, 'INVALID_INPUT'); },
  });
  app.setNotFoundHandler((_request, reply) => respond(reply, 'NOT_FOUND'));
  app.setErrorHandler((error, _request, reply) => {
    if (isPublicError(error)) return respond(reply, error.code);
    // Fastify's parser errors can contain request data. Discard messages, paths and stacks.
    const invalid = error instanceof Error && 'statusCode' in error
      && typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500;
    return respond(reply, invalid ? 'INVALID_INPUT' : 'INTERNAL');
  });

  const registered = new Set<string>();
  for (const domain of options.domains) {
    const prepare = options.bind(domain);
    for (const [operation, spec] of Object.entries(domain.operations)) {
      const bootstrap = isBootstrap(domain.name, operation, spec);
      if (registered.has(operation) || !spec.path.startsWith('/api/v1/')
        || !['GET', 'POST'].includes(spec.method)
        || (!bootstrap && (spec.permission !== `${domain.name}.${operation}`
          || spec.permission === 'identity-and-tenancy.bootstrap'))) {
        throw new Error(`Invalid gateway operation: ${operation}`);
      }
      registered.add(operation);
      const { url, decode } = compileRoute(domain.name, operation, spec);
      const command = spec.method === 'POST';
      app.route({
        method: spec.method, url,
        // W-08 bulk onboarding can exceed Fastify's default 1 MiB body limit.
        ...(operation === 'importEmployees' ? { bodyLimit: 8 * 1024 * 1024 } : {}),
        async handler(request, reply) {
          const intent = decode(request);
          if (bootstrap && request.url !== spec.path) return respond(reply, 'INVALID_INPUT');
          const signal = AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]);
          let dispatched = false;
          try {
            const browser = options.selectBrowser(request.headers.host ?? '');
            const auth = await bounded(signal, () => credentials(request, browser, bootstrap));
            const call = await authorize(auth.token, intent, spec.permission, bootstrap, options, signal);
            if (auth.browser) await bounded(signal, () => detachBrowser(auth, call, reply, signal));
            const send = await bounded(signal, () => prepare(call, auth.token, signal));
            const result = await bounded(signal, () => {
              dispatched = true;
              return send();
            });
            const output = spec.output.strict().safeParse(result);
            if (!output.success) return respond(reply, command ? 'UNKNOWN_OUTCOME' : 'INTERNAL');
            if (auth.browser) await bounded(signal, () => attachBrowser(auth, call, output.data, reply, signal));
            reply.header('cache-control', 'private, no-store').header('x-correlation-id', request.id);
            if (!command && !isTemporaryCredential(operation)) {
              // Recompute only after fresh permission, ownership and authoritative state reads.
              const hash = createHash('sha256').update(JSON.stringify([
                call.authority, call.domain, call.operation, call.input, output.data,
              ])).digest('base64url');
              const etag = `"${hash}"`;
              reply.header('etag', etag);
              if (request.headers['if-none-match']?.replace(/^W\//, '') === etag) {
                return reply.code(304).send();
              }
            }
            return reply.code(200).send(output.data);
          } catch (error) {
            if (isPublicError(error)) throw error;
            return respond(reply, command && dispatched ? 'UNKNOWN_OUTCOME' : 'UNAVAILABLE');
          }
        },
      });
    }
  }
  return app;
}
