import { ApiError } from '@rmz/api-clients';

export interface Poll<T> {
  kind: 'sos' | 'handover' | 'order' | 'runner' | 'arrival' | 'repair';
  terminal: (snapshot: T) => boolean;
  /** For endpoints with a nested sequence instead of a top-level version. */
  version?: (snapshot: T) => number | undefined;
}

export interface ReadOptions<T> {
  enabled?: boolean;
  poll?: Poll<T>;
}

export function pollDelay<T>(
  poll: Poll<T>, data: T | undefined, error: Error | null, failures: number, random = 0,
) {
  if (data !== undefined && poll.terminal(data)) return false;
  const interval = poll.kind === 'sos' || poll.kind === 'handover' ? 2_000 : 5_000;
  if (!error) return interval;
  if (!(error instanceof ApiError) || error.retry !== 'BACKOFF') return false;
  const delay = Math.min(60_000, interval * 2 ** Math.min(5, failures));
  const jitter = Math.floor(delay * random / 4);
  // Larger values overflow setInterval and can become a 1 ms retry loop.
  const wait = Math.max(delay + jitter, error.retryAfterMs ?? 0);
  return wait <= 2_147_483_647 ? wait : false;
}

export function versionOf<T>(data: T | undefined, poll?: Poll<T>) {
  if (data === undefined) return;
  if (poll?.version) return poll.version(data);
  if (data && typeof data === 'object' && 'version' in data && typeof data.version === 'number') {
    return data.version;
  }
}
