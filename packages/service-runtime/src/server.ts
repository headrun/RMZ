import { randomUUID } from 'node:crypto';
import fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import {
  authority, commandHeaders, failure, guidance, headers, id, isBootstrap, parseInput, statusByCode,
  type Authority, type Domain, type ErrorCode,
} from '@rmz/contracts/core';
import { ServiceError, type GatewayCall, type Service } from './index.ts';

/** Verified workload identity plus the unprivileged request for a single operation. */
export type ServiceAuthorization = Readonly<Omit<GatewayCall, 'authority'> & {
  caller: string;
  permission: string;
  delegation?: string;
}>;

export interface ServiceServerOptions {
  domain: Domain;
  service: Service;
  /** Verify the workload credential, audience and caller allowlist. Return an opaque caller ID. */
  authenticateCaller(bearer: string, audience: string, signal: AbortSignal): Promise<string | null>;
  /**
   * Verify any delegation proof and check caller, current grant, duty and resource ownership
   * against trusted records. Return 'bootstrap' only for an eligible pre-session caller.
   */
  authorize(request: ServiceAuthorization, signal: AbortSignal): Promise<Authority | 'bootstrap' | null>;
  /** Check local dependencies and the active generation without dispatching business work. */
  ready(signal: AbortSignal): Promise<boolean>;
  timeoutMs?: number;
}

const internalHeaders = new Set([
  ...Object.keys(headers.shape), 'x-rmz-delegation',
  'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-forwarded-port',
  'x-cloud-trace-context', 'x-request-id',
]);

function invalid(): never {
  throw new ServiceError('INVALID_INPUT');
}

function callerBearer(request: FastifyRequest): string {
  // Node's normalised headers can silently drop duplicate credentials.
  const raw = request.raw.rawHeaders;
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase();
    if (name.startsWith('x-') && !internalHeaders.has(name)) invalid();
    if (seen.has(name) && (internalHeaders.has(name)
      || ['authorization', 'traceparent', 'idempotency-key', 'content-type'].includes(name))) invalid();
    seen.add(name);
  }
  const h = request.headers;
  if (request.url !== request.routeOptions.url || h.cookie !== undefined || h.origin !== undefined
    || h.upgrade !== undefined || h['if-none-match'] !== undefined) invalid();
  const bearer = /^Bearer ([A-Za-z0-9._~+/-]{1,8192}={0,2})$/i.exec(h.authorization ?? '')?.[1];
  if (!bearer) throw new ServiceError('UNAUTHENTICATED');
  return bearer;
}

function metadata(request: FastifyRequest, command: boolean) {
  const h = request.headers;
  const result = (command ? commandHeaders : headers).safeParse(h);
  if (!result.success || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(h['content-type'] ?? '')) invalid();
  const tenant = result.data['x-tenant-id'];
  const campus = result.data['x-campus-id'];
  if (tenant === 'identity-vault' || campus === 'identity-vault') throw new ServiceError('FORBIDDEN');
  const operationId = h['idempotency-key'];
  if (command ? typeof operationId !== 'string' : operationId !== undefined) invalid();
  const traceparent = h.traceparent;
  if (traceparent !== undefined && (typeof traceparent !== 'string'
    || !/^00-(?!0{32}-)[a-f0-9]{32}-(?!0{16}-)[a-f0-9]{16}-[a-f0-9]{2}$/.test(traceparent))) invalid();
  const delegation = h['x-rmz-delegation'];
  if (delegation !== undefined && (typeof delegation !== 'string'
    || !/^[A-Za-z0-9._~+/-]{1,8192}={0,2}$/.test(delegation))) invalid();
  return {
    delegation,
    context: {
      tenant, campus, correlationId: result.data['x-correlation-id'],
      ...(typeof operationId === 'string' ? { operationId } : {}),
      ...(traceparent ? { traceparent } : {}),
    },
  };
}

function sendError(reply: FastifyReply, code: ErrorCode) {
  const correlationId = reply.request.id;
  const [message, retry] = guidance[code];
  return reply.header('cache-control', 'private, no-store').header('x-correlation-id', correlationId)
    .code(statusByCode[code]).send(failure.parse({ code, message, retry, correlationId }));
}

/**
 * Bind one owning service. Internal POST carries the complete contract input, including
 * path fields. Only an original command carries an idempotency key. No listener starts here.
 */
export function buildServiceServer(options: ServiceServerOptions) {
  const { domain, service, authenticateCaller, authorize, ready, timeoutMs = 10_000 } = options;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647
    || ![authenticateCaller, authorize, ready, service?.dispatch].every(fn => typeof fn === 'function')) {
    throw new TypeError('Invalid internal service configuration');
  }
  const callers = new WeakMap<FastifyRequest, string>();
  const submitted = new WeakSet<FastifyRequest>();
  const app = fastify({
    exposeHeadRoutes: false, handlerTimeout: timeoutMs, requestTimeout: timeoutMs,
    requestIdHeader: false,
    genReqId: req => id.safeParse(req.headers['x-correlation-id']).data ?? randomUUID(),
    frameworkErrors: (_error, _request, reply) => { sendError(reply, 'INVALID_INPUT'); },
  });

  app.setNotFoundHandler((_request, reply) => sendError(reply, 'NOT_FOUND'));
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ServiceError && typeof error.code === 'string' && Object.hasOwn(statusByCode, error.code)) {
      return sendError(reply, error.code);
    }
    if (submitted.has(request)) return sendError(reply, 'UNKNOWN_OUTCOME');
    const malformed = error instanceof Error && 'statusCode' in error
      && typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500;
    return sendError(reply, malformed ? 'INVALID_INPUT' : 'UNAVAILABLE');
  });

  async function authenticate(request: FastifyRequest, reply: FastifyReply) {
    reply.header('cache-control', 'private, no-store').header('x-correlation-id', request.id);
    const bearer = callerBearer(request);
    const caller = id.safeParse(await authenticateCaller(bearer, domain.name, request.signal));
    request.signal.throwIfAborted();
    if (!caller.success) throw new ServiceError('UNAUTHENTICATED');
    callers.set(request, caller.data);
  }

  async function requireReady(signal: AbortSignal) {
    if (await ready(signal) !== true) throw new ServiceError('UNAVAILABLE');
    signal.throwIfAborted();
  }

  app.get('/readyz', { onRequest: authenticate }, async request => {
    const h = request.headers;
    if (h['idempotency-key'] !== undefined || h['x-rmz-delegation'] !== undefined
      || h['transfer-encoding'] !== undefined || (h['content-length'] !== undefined && h['content-length'] !== '0')) invalid();
    await requireReady(request.signal);
    return { ready: true };
  });

  for (const [operation, spec] of Object.entries(domain.operations)) {
    const bootstrap = isBootstrap(domain.name, operation, spec);
    if (!/^[a-z][A-Za-z0-9]*$/.test(operation) || !['GET', 'POST'].includes(spec.method)
      || (!bootstrap && (spec.permission === 'identity-and-tenancy.bootstrap'
        || spec.permission !== `${domain.name}.${operation}`))) {
      throw new TypeError(`Invalid internal operation: ${operation}`);
    }
    const command = spec.method === 'POST';
    const bulk = domain.name === 'identity-and-tenancy' && operation === 'importEmployees';
    app.post('/internal/v1/' + operation, {
      onRequest: authenticate, bodyLimit: (bulk ? 8 : 1) * 1024 * 1024,
    }, async request => {
      const caller = callers.get(request);
      if (!caller) throw new ServiceError('UNAUTHENTICATED');
      const { context, delegation } = metadata(request, command);
      const parsed = parseInput(spec.input, request.body);
      if (!parsed.success) invalid();
      const call: GatewayCall = { ...context, domain: domain.name, operation, input: parsed.data };
      const { signal } = request;
      await requireReady(signal);
      // The proof and workload credential are for the adapters only. Re-authorise every replay.
      const decision = await authorize({
        ...structuredClone(call), caller, permission: spec.permission,
        ...(delegation ? { delegation } : {}),
      }, signal);
      signal.throwIfAborted();
      if (bootstrap) {
        if (decision !== 'bootstrap') throw new ServiceError('FORBIDDEN');
      } else {
        const grant = authority.safeParse(decision);
        if (!grant.success || grant.data.role === 'bootstrap' || grant.data.tenant !== call.tenant
          || grant.data.campus !== call.campus || !grant.data.permissions.includes(spec.permission)) {
          throw new ServiceError('FORBIDDEN');
        }
        call.authority = grant.data;
      }
      if (command) submitted.add(request);
      const result = await service.dispatch(call);
      signal.throwIfAborted();
      const output = spec.output.strict().safeParse(result);
      if (!output.success) throw new ServiceError(command ? 'UNKNOWN_OUTCOME' : 'INTERNAL');
      return output.data;
    });
  }
  return app;
}
