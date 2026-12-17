import { commandHeaders, headers, parseInput, type Operation } from '@rmz/contracts/core';
import { ServiceError, type GatewayCall } from '@rmz/service-runtime';
import type { FastifyRequest } from 'fastify';

const appHeaders = new Set([
  ...Object.keys(headers.shape), 'x-csrf-token',
  // These transport headers may be present at ingress. They never confer authority.
  'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-forwarded-port',
  'x-cloud-trace-context', 'x-request-id',
]);
const singletons = new Set([
  'authorization', 'cookie', 'content-type', 'host', 'origin', 'sec-fetch-site', 'traceparent',
  'if-none-match', 'idempotency-key', ...Object.keys(headers.shape), 'x-csrf-token',
]);

function invalid(): never {
  throw new ServiceError('INVALID_INPUT');
}

function validateHeaders(request: FastifyRequest, command: boolean) {
  // Node can discard a second Authorization or Content-Type before exposing headers.
  const raw = request.raw.rawHeaders;
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase();
    if (singletons.has(name) && seen.has(name)) invalid();
    if (name.startsWith('x-') && !appHeaders.has(name)) invalid();
    seen.add(name);
  }
  const h = request.headers;
  const context = (command ? commandHeaders : headers).safeParse(h);
  if (!context.success || h.upgrade !== undefined) invalid();
  if (context.data['x-tenant-id'] === 'identity-vault' || context.data['x-campus-id'] === 'identity-vault') {
    throw new ServiceError('FORBIDDEN');
  }
  const key = h['idempotency-key'];
  if (command) {
    if (typeof key !== 'string' || h['if-none-match'] !== undefined
      || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(h['content-type'] ?? '')) invalid();
  } else {
    const validator = h['if-none-match'];
    if (key !== undefined || h['transfer-encoding'] !== undefined
      || (h['content-length'] !== undefined && h['content-length'] !== '0')
      || (validator !== undefined && !/^(?:W\/)?"[!#-~]{1,128}"$/.test(validator))) invalid();
  }
  const trace = h.traceparent;
  if (trace !== undefined && (typeof trace !== 'string'
    || !/^00-(?!0{32}-)[a-f0-9]{32}-(?!0{16}-)[a-f0-9]{16}-[a-f0-9]{2}$/.test(trace))) invalid();
  return {
    tenant: context.data['x-tenant-id'], campus: context.data['x-campus-id'],
    correlationId: context.data['x-correlation-id'],
    ...(typeof key === 'string' ? { operationId: key } : {}),
    ...(trace ? { traceparent: trace } : {}),
  };
}

function scalar(value: unknown, type: string): string | number | boolean {
  if (typeof value !== 'string') invalid(); // Includes repeated query parameters.
  switch (type) {
    case 'string': return value;
    case 'boolean':
      if (value === 'true' || value === 'false') return value === 'true';
      break;
    case 'integer':
      if (/^-?(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
      break;
    case 'number':
      if (/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(value) && Number.isFinite(Number(value))) {
        return Number(value);
      }
  }
  return invalid();
}

// Compile the parameter split once, from the same schema used by the SDK.
export function compileRoute(domain: string, operation: string, spec: Operation) {
  const command = spec.method === 'POST';
  const { properties = {}, required = [] } = spec.input.toJSONSchema();
  const path = new Set<string>();
  const url = spec.path.split('/').map((segment, index) => {
    if (index === 0 || /^[A-Za-z0-9][A-Za-z0-9._~-]*$/.test(segment)) return segment;
    const name = /^\{([a-z][A-Za-z0-9]*)\}$/.exec(segment)?.[1];
    if (!name || path.has(name) || !required.includes(name)) throw new Error(`Invalid path for ${operation}`);
    path.add(name);
    return ':' + name;
  }).join('/');
  const types = new Map<string, string>();
  for (const [key, field] of Object.entries(properties)) {
    if (command && !path.has(key)) continue;
    if (typeof field === 'boolean' || typeof field.type !== 'string'
      || !['string', 'integer', 'number', 'boolean'].includes(field.type)) {
      throw new Error(`Unsupported wire parameter in ${operation}`);
    }
    types.set(key, field.type);
  }

  function decode(request: FastifyRequest): GatewayCall {
    const context = validateHeaders(request, command);
    const query = request.query as Record<string, unknown>;
    const params = request.params as Record<string, unknown>;
    const input: Record<string, unknown> = Object.create(null);
    if (command) {
      if (Object.keys(query).length || !request.body || typeof request.body !== 'object'
        || Array.isArray(request.body)) invalid();
      Object.assign(input, request.body);
    } else {
      for (const [key, value] of Object.entries(query)) {
        if (path.has(key)) invalid();
        input[key] = scalar(value, types.get(key) ?? invalid());
      }
    }
    for (const key of path) {
      if (Object.hasOwn(input, key)) invalid();
      input[key] = scalar(params[key], types.get(key) ?? invalid());
    }
    const parsed = parseInput(spec.input, input);
    if (!parsed.success) invalid();
    return { domain, operation, ...context, input: parsed.data };
  }
  return { url, decode };
}
