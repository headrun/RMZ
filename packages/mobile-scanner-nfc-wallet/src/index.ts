import { authority, type Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/access-and-safety';
import type { Input } from '@rmz/contracts';

type Observation = Input<'validateCampusPass'>;
const validation = domain.operations.validateCampusPass;

/** Snapshot supplied by the installed shift adapter, never by a screen or a pass. */
export interface ReaderDuty {
  authority: Readonly<Authority>;
  signal: AbortSignal;
  expiresAt: number;
}

/** The installed adapter owns permission prompts, hardware and decoding.
 * Abort the availability signal on disconnect, revocation or loss of foreground.
 * Each capture must subscribe to fresh events only and stop on cancellation.
 */
export interface NativeReader {
  kind: 'QR' | 'NFC';
  readerId: string;
  tenant: string;
  campus: string;
  availability(): { granted: boolean; signal: AbortSignal } | null;
  capture(signal: AbortSignal): Promise<{
    observedAt: number;
    expiresAt: number;
    observation: Observation;
  } | null>;
}

export interface ReaderBinding {
  source: NativeReader;
  currentDuty(): ReaderDuty | null;
  /** Local capture deadline in milliseconds, independent of pass validity. */
  timeoutMs: number;
}

function unavailable(): never {
  // Native errors and schema diagnostics can include private presentation material.
  throw new Error('Reader unavailable. Request a fresh scan.');
}

const dimensions = [
  'principal', 'tenant', 'campus', 'role', 'resource', 'shiftId', 'sessionId', 'grantId', 'grantVersion',
] as const;

function bind({ source, currentDuty, timeoutMs }: ReaderBinding, role: 'guard' | 'reception') {
  const { readerId, kind, tenant, campus } = source;
  let pending: AbortController | undefined;
  // Only opaque event IDs survive a capture. No pass image, bytes or presentation reference.
  const seen = new Map<string, number>();

  function verify(requested: string, signal: AbortSignal) {
    const duty = currentDuty();
    if (!duty || duty.signal !== signal || signal.aborted || !Number.isSafeInteger(duty.expiresAt) ||
        Date.now() >= duty.expiresAt || requested !== readerId || source.readerId !== readerId ||
        source.kind !== kind || (kind !== 'QR' && kind !== 'NFC') ||
        source.tenant !== tenant || source.campus !== campus) unavailable();
    const parsed = authority.safeParse(duty.authority);
    if (!parsed.success || parsed.data.tenant !== tenant || parsed.data.campus !== campus ||
        parsed.data.role !== role || !parsed.data.shiftId || parsed.data.resource !== readerId ||
        !parsed.data.permissions.includes(validation.permission)) unavailable();
    const lease = source.availability();
    if (lease?.granted !== true || lease.signal?.aborted !== false ||
        typeof lease.signal.addEventListener !== 'function' || typeof lease.signal.removeEventListener !== 'function') {
      unavailable();
    }
    return { duty: parsed.data, expiry: duty.expiresAt, lease: lease.signal };
  }

  async function scan(requested: string, signal: AbortSignal): Promise<Observation> {
    if (pending || signal?.aborted !== false || typeof signal.addEventListener !== 'function' ||
        typeof signal.removeEventListener !== 'function' || !Number.isSafeInteger(timeoutMs) ||
        timeoutMs <= 0 || timeoutMs > 2_147_483_647) unavailable();
    const attempt = new AbortController();
    pending = attempt;
    const cancel = () => attempt.abort();
    let lease: AbortSignal | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const before = verify(requested, signal);
      lease = before.lease;
      signal.addEventListener('abort', cancel, { once: true });
      lease.addEventListener('abort', cancel, { once: true });
      const start = Date.now();
      const deadline = Math.min(start + timeoutMs, before.expiry);
      if (attempt.signal.aborted || signal.aborted || lease.aborted || deadline <= start) unavailable();
      timer = setTimeout(cancel, deadline - start);
      // A broken native callback cannot keep a caller waiting after lock or expiry.
      const cancelled = new Promise<null>(resolve => {
        attempt.signal.addEventListener('abort', () => resolve(null), { once: true });
      });
      const frame = await Promise.race([cancelled, source.capture(attempt.signal)]);
      if (!frame || attempt.signal.aborted) unavailable();
      const parsed = validation.input.safeParse(frame.observation);
      const after = verify(requested, signal);
      const now = Date.now();
      if (after.lease !== lease || after.expiry !== before.expiry ||
          dimensions.some(key => before.duty[key] !== after.duty[key]) ||
          !Number.isSafeInteger(frame.observedAt) || !Number.isSafeInteger(frame.expiresAt) ||
          frame.observedAt < start || frame.observedAt > now || now >= frame.expiresAt || now >= deadline ||
          !parsed.success || parsed.data.readerId !== readerId || parsed.data.scanId === parsed.data.presentationRef ||
          attempt.signal.aborted) unavailable();
      for (const [id, expiry] of seen) if (expiry <= now) seen.delete(id);
      if (seen.has(parsed.data.scanId)) unavailable();
      seen.set(parsed.data.scanId, frame.expiresAt);
      return parsed.data;
    } catch {
      return unavailable();
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      lease?.removeEventListener('abort', cancel);
      cancel();
      pending = undefined;
    }
  }

  return { scan, stop: () => pending?.abort(), readerId };
}

export function createSecurityReader(binding: ReaderBinding) {
  const { scan, stop } = bind(binding, 'guard');
  return { scanPass: scan, stop };
}

export function createReceptionReader(binding: ReaderBinding) {
  const { scan, stop, readerId } = bind(binding, 'reception');
  return { scanVisitor: (signal: AbortSignal) => scan(readerId, signal), stop };
}
