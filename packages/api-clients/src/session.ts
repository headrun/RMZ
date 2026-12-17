import {
  authority, isBootstrap, isTemporaryCredential, operations, scope, type Authority,
  type Input, type OperationName, type Output,
} from '@rmz/contracts';
import {
  ApiError, correlation, header, prepare, rejection, type ApiResponse, type ApiTransport,
} from './wire.ts';

export interface CallOptions {
  signal?: AbortSignal;
  /** Required for POST. Persist this operation reference before eligible commands. */
  idempotencyKey?: string;
  /** Supply the current query result to revalidate it. Copies and other scopes are ignored. */
  previous?: unknown;
  /** Force a full snapshot after a version gap. */
  refresh?: boolean;
}

export type ApiClientOptions = {
  transport: ApiTransport;
  /** Includes the transport's credential lookup and response decoding. Defaults to 15 seconds. */
  timeoutMs?: number;
  /** Inject a secure generator on devices without crypto.randomUUID. */
  correlationId?: () => string;
  traceparent?: () => string;
} & (
  | { authority: Authority; bootstrap?: never }
  | { bootstrap: Pick<Authority, 'tenant' | 'campus'>; authority?: never }
);

interface Validator {
  operation: string;
  path: string;
  tag: string;
}

function freezeResult(value: unknown) {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeResult(child);
  }
}

function aborted() {
  const error = new Error('Request cancelled.');
  error.name = 'AbortError';
  return error;
}

function binding(options: ApiClientOptions) {
  const session = authority.safeParse(options.authority);
  if (session.success && options.bootstrap === undefined) return session.data;
  const context = scope.pick({ tenant: true, campus: true }).safeParse(options.bootstrap);
  if (context.success && options.authority === undefined) return context.data;
  throw new ApiError('UNAUTHENTICATED', 'local');
}

/**
 * Each call makes at most one attempt. Look up an UNKNOWN_OUTCOME under fresh
 * authority using its original operation reference. Never auto-replay a command.
 *
 * A 401 closes this client and cancels its outstanding calls. A 403 discards
 * validators and rejects that operation. The query owner clears the denied result.
 * On a grant change or revocation, retire the scope explicitly via close().
 */
export interface ApiClient {
  call<K extends OperationName>(operation: K, input: Input<K>, options?: CallOptions): Promise<Output<K>>;
  matches(authority: Authority): boolean;
  matchesBootstrap(tenant: string, campus: string): boolean;
  close(): void;
}

/** Create once per signed-in scope or server request. Close before changing scopes. */
export function createApiClient(options: ApiClientOptions): ApiClient {
  const context = binding(options);
  const { tenant, campus } = context;
  const bootstrap = !('sessionId' in context);
  const { correlationId = () => globalThis.crypto.randomUUID(), traceparent, timeoutMs = 15_000 } = options;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new TypeError('Invalid API deadline.');
  }
  let transport: ApiTransport | undefined = options.transport;
  const pending = new Set<AbortController>();
  // Caller owns the visible query result. No second response cache, even for a 304.
  let validators = new WeakMap<object, Validator>();

  function close() {
    transport = undefined;
    validators = new WeakMap();
    for (const controller of pending) controller.abort();
    pending.clear();
  }

  function matches(candidate: Authority) {
    if (!transport || bootstrap) return false;
    const parsed = authority.safeParse(candidate);
    // Both sides have the same strict schema ordering, including grant, shift and permissions.
    return parsed.success && JSON.stringify(parsed.data) === JSON.stringify(context);
  }

  function matchesBootstrap(tenantId: string, campusId: string) {
    return !!transport && bootstrap && tenant === tenantId && campus === campusId;
  }

  async function call<K extends OperationName>(
    operation: K, input: Input<K>, callOptions: CallOptions = {},
  ): Promise<Output<K>> {
    if (!transport) throw new ApiError('UNAUTHENTICATED', 'local');
    const { signal, previous, refresh, idempotencyKey } = callOptions;
    if (signal?.aborted) throw aborted();
    const trace = correlation(correlationId);
    if (!Object.hasOwn(operations, operation)) throw new ApiError('INVALID_INPUT', trace);
    const op = operations[operation];
    if (bootstrap !== isBootstrap(op.permission.split('.')[0], operation, op)) {
      throw new ApiError('FORBIDDEN', trace);
    }
    const command = op.method === 'POST';
    // Even a legacy gateway returning an ETag cannot make a credential reusable.
    const conditional = !command && !isTemporaryCredential(operation);
    const wire = prepare(op, input, tenant, campus, trace, idempotencyKey, traceparent);
    const snapshot = conditional && !refresh && previous && typeof previous === 'object'
      ? validators.get(previous) : undefined;
    const tag = snapshot?.operation === operation && snapshot.path === wire.path ? snapshot.tag : undefined;
    const send = transport;
    if (signal?.aborted || !send) throw aborted();

    const controller = new AbortController();
    const abort = () => controller.abort();
    pending.add(controller);
    signal?.addEventListener('abort', abort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; abort(); }, timeoutMs);
    let cancel!: () => void;
    let response: ApiResponse;
    try {
      // A transport may ignore AbortSignal or deliver after a handover. Unblock callers now.
      response = await new Promise<ApiResponse>((resolve, reject) => {
        cancel = () => reject(aborted());
        controller.signal.addEventListener('abort', cancel, { once: true });
        send({
          ...wire, method: op.method, bootstrap, signal: controller.signal,
          headers: tag ? { ...wire.headers, 'if-none-match': tag } : wire.headers,
        }).then(resolve, reject);
      });
      if (controller.signal.aborted) throw aborted();
    } catch {
      if (command) throw new ApiError('UNKNOWN_OUTCOME', trace);
      if (!timedOut && controller.signal.aborted) throw aborted();
      throw new ApiError('UNAVAILABLE', trace);
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', cancel);
      signal?.removeEventListener('abort', abort);
      pending.delete(controller);
    }
    const invalid = () => new ApiError(command ? 'UNKNOWN_OUTCOME' : 'INTERNAL', trace);
    if (!response) throw invalid();
    if (response.status === 401) {
      close();
      if (command && header(response, 'x-correlation-id') !== trace) throw invalid();
      throw new ApiError('UNAUTHENTICATED', trace);
    }
    if (response.status === 403) {
      // A resource denial invalidates prior snapshots without retiring another valid duty.
      validators = new WeakMap();
      if (command && header(response, 'x-correlation-id') !== trace) throw invalid();
      throw new ApiError('FORBIDDEN', trace);
    }
    if (header(response, 'x-correlation-id') !== trace) throw invalid();
    const etag = conditional ? header(response, 'etag') : undefined;
    if (response.status === 304) {
      if (!tag || tag !== etag || response.body !== undefined ||
        validators.get(previous as object) !== snapshot) throw invalid();
      return previous as Output<K>;
    }
    if (response.status !== 200) throw rejection(response, trace, command);
    const result = op.output.safeParse(response.body);
    if (!result.success) throw invalid();
    if (etag && /^"[A-Za-z0-9._~-]{1,128}"$/.test(etag)) {
      freezeResult(result.data);
      validators.set(result.data, { operation, path: wire.path, tag: etag });
    }
    // The dynamic lookup loses K in Zod's union. This is the exact operation's validated output.
    return result.data as Output<K>;
  }

  return { call, matches, matchesBootstrap, close };
}
