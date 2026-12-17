import { type Authority } from '@rmz/contracts/core';
import {
  AuthError, checkGrant, dimensions, grantVersionKey, matches, requestSchema,
  type GrantBinding, type GrantWriter, type VersionCache,
} from './grant.ts';
import { clock, credentialReader, type VerificationKey } from './token.ts';

export type AuthorizationRequest = Pick<GrantBinding, 'tenant' | 'campus'> & Partial<GrantBinding> & {
  /** From trusted route metadata. Optional binding fields only narrow access. */
  permission: string;
  signal?: AbortSignal;
};

export type Authorizer = (token: string, request: AuthorizationRequest) => Promise<Authority>;

export interface AuthorizerOptions {
  issuer: string;
  audience: string;
  keys: readonly VerificationKey[];
  writer: GrantWriter;
  cache?: VersionCache;
  now?: () => number;
  /** Total budget including optional cache access. */
  timeoutMs?: number;
  cacheTimeoutMs?: number;
}

function checkDeadline(deadline: number, signal?: AbortSignal) {
  if (signal?.aborted || performance.now() >= deadline) throw new AuthError('UNAVAILABLE');
}

// Abort cooperative transports and bound the caller even if an adapter ignores
// cancellation. Recheck the monotonic deadline if the event loop was blocked.
async function bounded<T>(
  deadline: number,
  signal: AbortSignal | undefined,
  read: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  checkDeadline(deadline, signal);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timeout = setTimeout(cancel, Math.ceil(deadline - performance.now()));
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const cancelled = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(new AuthError('UNAVAILABLE')), { once: true });
    });
    const value = await Promise.race([cancelled, read(controller.signal)]);
    checkDeadline(deadline, controller.signal);
    return value;
  } catch {
    // No adapter error or data from a previous session may escape.
    throw new AuthError('UNAVAILABLE');
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
  }
}

export function createAuthorizer({
  issuer, audience, keys, writer, cache, now = Date.now,
  timeoutMs = 250, cacheTimeoutMs = Math.min(5, Math.floor(timeoutMs / 2)),
}: AuthorizerOptions): Authorizer & { replaceKeys: (keys: readonly VerificationKey[]) => void } {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 2 || timeoutMs > 2_147_483_647
    || !Number.isSafeInteger(cacheTimeoutMs) || cacheTimeoutMs < 1 || cacheTimeoutMs >= timeoutMs) {
    throw new TypeError('Invalid authority deadline');
  }
  const reader = credentialReader({ issuer, audience }, keys);
  const authorize: Authorizer = async (token, request) => {
    const deadline = performance.now() + timeoutMs;
    const { signal, ...constraints } = request;
    checkDeadline(deadline, signal);
    const { binding, assertCurrent } = reader.read(token, clock(now));
    const expected = requestSchema.safeParse(constraints);
    if (!expected.success || dimensions.some(field =>
      expected.data[field] !== undefined && expected.data[field] !== binding[field])) {
      throw new AuthError('FORBIDDEN');
    }

    if (cache) {
      const limit = Math.min(deadline, performance.now() + cacheTimeoutMs);
      const version = await bounded(limit, signal, s => cache(grantVersionKey(binding), s)).catch(() => null);
      checkDeadline(deadline, signal);
      if (typeof version === 'number' && Number.isSafeInteger(version) && version > binding.grantVersion) {
        throw new AuthError('FORBIDDEN');
      }
    }

    // Positive, older, absent and failed cache reads all require Identity.
    const record = await bounded(deadline, signal, s => writer(binding, s));
    const time = clock(now);
    assertCurrent(time);
    const current = checkGrant(record, time);
    if (!matches(binding, current) || !current.permissions.includes(expected.data.permission)) {
      throw new AuthError('FORBIDDEN');
    }
    checkDeadline(deadline, signal);
    return current;
  };
  return Object.assign(authorize, { replaceKeys: reader.replaceKeys });
}
