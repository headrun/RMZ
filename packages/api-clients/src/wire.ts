import {
  commandHeaders, failure, guidance, headers, id, statusByCode,
  type ErrorCode, type Operation,
} from '@rmz/contracts/core';

export interface ApiRequest {
  readonly method: Operation['method'];
  /** Gateway-relative path including the encoded query, never a user-supplied URL. */
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal: AbortSignal;
  readonly bootstrap: boolean;
}

export interface ApiResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** Parsed JSON only. Never include a raw Response or request credentials. */
  readonly body?: unknown;
}

/** A single attempt. Bind credentials in the adapter, never in operation inputs. */
export type ApiTransport = (request: ApiRequest) => Promise<ApiResponse>;

export class ApiError extends Error {
  readonly status: number;
  readonly retry: (typeof guidance)[ErrorCode][1];

  constructor(
    readonly code: ErrorCode,
    readonly correlationId: string,
    readonly retryAfterMs?: number,
  ) {
    // Ignore remote messages, validation details and adapter errors. Any can contain secrets.
    super(guidance[code][0]);
    this.name = 'ApiError';
    this.status = statusByCode[code];
    this.retry = guidance[code][1];
  }
}

export function correlation(generate: () => string) {
  try {
    return id.parse(generate());
  } catch {
    // No request was sent. A failed trace adapter must not silently reuse another trace.
    throw new ApiError('INTERNAL', 'local');
  }
}

function encode(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'boolean' &&
    !(typeof value === 'number' && Number.isFinite(value))) throw new TypeError();
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, c =>
    '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

export function prepare(
  op: Operation, input: unknown, tenant: string, campus: string, correlationId: string,
  idempotencyKey?: string, traceparent?: () => string,
) {
  try {
    const fields = op.input.parse(input);
    const segments = op.path.split('/').map(segment => {
      const name = /^\{([a-z][a-zA-Z0-9]*)\}$/.exec(segment)?.[1];
      if (!name) return segment;
      const value = encode(fields[name]);
      if (!value || value === '.' || value === '..') throw new TypeError();
      delete fields[name];
      return value;
    });
    const path = segments.join('/');
    const base = headers.parse({
      'x-tenant-id': tenant, 'x-campus-id': campus, 'x-correlation-id': correlationId,
    });
    const common: Record<string, string> = { ...base, accept: 'application/json' };
    if (traceparent) {
      const trace = traceparent();
      if (!/^00-(?!0{32}-)[a-f0-9]{32}-(?!0{16}-)[a-f0-9]{16}-[a-f0-9]{2}$/.test(trace)) {
        throw new TypeError();
      }
      common.traceparent = trace;
    }
    if (op.method === 'POST') {
      const command = commandHeaders.parse({ ...base, 'idempotency-key': idempotencyKey });
      return {
        path, body: JSON.stringify(fields),
        headers: { ...common, ...command, 'content-type': 'application/json' },
      };
    }
    if (idempotencyKey !== undefined) throw new TypeError();
    const query = Object.keys(fields).sort()
      .filter(name => fields[name] !== undefined)
      .map(name => encode(name) + '=' + encode(fields[name])).join('&');
    return { path: query ? path + '?' + query : path, headers: common };
  } catch {
    throw new ApiError('INVALID_INPUT', correlationId);
  }
}

export function header(response: ApiResponse, name: string) {
  const values = Object.entries(response.headers ?? {}).filter(([key]) => key.toLowerCase() === name);
  return values.length === 1 && typeof values[0][1] === 'string' ? values[0][1] : undefined;
}

function retryDelay(value?: string) {
  if (!value) return;
  if (/^\d+$/.test(value)) {
    // An oversized but valid delay must not fall back to an earlier poll.
    return Math.min(Number(value) * 1000, Number.MAX_SAFE_INTEGER);
  }
  const date = Date.parse(value);
  if (Number.isFinite(date) && new Date(date).toUTCString() === value) {
    return Math.max(0, date - Date.now());
  }
}

export function rejection(response: ApiResponse, correlationId: string, command: boolean) {
  const parsed = failure.safeParse(response.body);
  if (!parsed.success || parsed.data.correlationId !== correlationId ||
    response.status !== statusByCode[parsed.data.code] ||
    parsed.data.retry !== guidance[parsed.data.code][1] ||
    (command && response.status >= 500)) {
    return new ApiError(command ? 'UNKNOWN_OUTCOME' : 'INTERNAL', correlationId);
  }
  const delay = parsed.data.retry === 'BACKOFF' ? retryDelay(header(response, 'retry-after')) : undefined;
  return new ApiError(parsed.data.code, correlationId, delay);
}
