import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { authority, id, instant, type Authority } from '@rmz/contracts/core';
import {
  attempt, evidence, receipt, route, submission, submissionResult,
  type Attempt, type Evidence, type MessagingProvider, type Receipt, type Submission, type SubmissionResult,
} from '../../../../specs/integrations/messaging/contract.ts';
import { configuration, makePacket, matches, type Configuration, type Destination, type Packet } from './channel.ts';

export const adapterPermissions = {
  submit: 'messaging.submit', lookup: 'messaging.lookup',
  receipt: 'notifications.recordNotificationReceipt',
} as const;
const locator = attempt.pick({ providerKey: true, attemptId: true });
export type Locator = z.infer<typeof locator>;
export type Authorize = (action: keyof typeof adapterPermissions, key: Locator, signal: AbortSignal) =>
  Promise<{ worker: Authority; command: Submission } | null>;
export type Claim = (job: Submission, signal: AbortSignal) => Promise<
  { state: 'NEW'; destination: Destination } | { state: 'REPLAY'; result: SubmissionResult } | null
>;

const observation = locator.extend({ accountRef: id, evidence });
export const providerEvent = observation.extend({ eventId: id, observedAt: instant });
export type ProviderEvent = z.infer<typeof providerEvent>;

// One pinned provider account. Only an authenticated, freshness-checked callback
// may return a provider event. A null reply, unsupported lookup or malformed ACK
// must never be interpreted as confirmed non-delivery.
export interface Transport {
  route: z.infer<typeof route>;
  submit(packet: Packet, key: Locator, signal: AbortSignal): Promise<unknown>;
  lookup(key: Locator, signal: AbortSignal): Promise<unknown>;
  verify(body: Uint8Array, headers: Readonly<Record<string, string>>, signal: AbortSignal): Promise<unknown>;
}
export interface AdapterOptions {
  config: Configuration;
  transport: Transport;
  // Read the trusted attempt and current worker grant from the active writer.
  authorize: Authorize;
  // S02 atomically claims a single dispatch across workers, rechecks purpose,
  // consent, original grant and binding, then resolves the private material.
  claim: Claim;
  // For PUSH, idempotently record PERMANENT_FAILURE, then call S02's
  // retireUnregistered on this exact attempt. A callback carries its receipt.
  onUnregistered?: (reference: Attempt, signal: AbortSignal, verified?: Receipt) => boolean | Promise<boolean>;
  now?: () => number;
  timeoutMs?: number;
}

const deny = () => { throw new Error('FORBIDDEN'); };
const unknown = (): SubmissionResult => ({ outcome: 'UNKNOWN' });
function validEvidence(e: Evidence, channel: Configuration['channel']) {
  if (e.outcome !== 'PERMANENT_FAILURE') return true;
  if (e.reason === 'BOUNCE') return channel === 'EMAIL';
  if (e.reason === 'UNREGISTERED') return channel === 'PUSH';
  return e.reason !== 'TEMPLATE_REJECTED' || channel !== 'PUSH';
}

export function buildAdapter(options: AdapterOptions, mode: 'PROVIDER' | 'SIMULATION'): MessagingProvider {
  const parsed = configuration.safeParse(options.config);
  const { authorize, claim, transport, onUnregistered, now = Date.now, timeoutMs = 10_000 } = options;
  const endpoint = route.safeParse(transport?.route);
  if (!parsed.success || !endpoint.success || !isDeepStrictEqual(route.strip().parse(parsed.data), endpoint.data)
    || (parsed.data.environment === 'SIMULATION') !== (mode === 'SIMULATION')
    || (parsed.data.channel === 'PUSH' && typeof onUnregistered !== 'function')
    || ![authorize, claim, transport.submit, transport.lookup, transport.verify, now].every(f => typeof f === 'function')
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) throw new Error('NOT_CONFIGURED');
  const config = parsed.data;
  const account = endpoint.data;
  const { accountRef } = account;
  const inScope = (ref: Attempt) => isDeepStrictEqual(route.strip().parse(ref), account);

  async function bounded<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await Promise.race([call(controller.signal), new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(new Error('TIMEOUT')), { once: true });
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function retire(job: Submission, result: Evidence, verified?: Receipt) {
    if (result.outcome === 'PERMANENT_FAILURE' && result.reason === 'UNREGISTERED' && onUnregistered) {
      await bounded(async signal => onUnregistered(attempt.strip().parse(job), signal, structuredClone(verified)));
    }
  }

  async function read(action: keyof typeof adapterPermissions, key: Locator) {
    try {
      const result = await bounded(signal => authorize(action, { ...key }, signal));
      const worker = authority.parse(result?.worker);
      const job = submission.parse(result?.command);
      if (worker.role === 'notification-adapter' && worker.principal === accountRef
        && worker.permissions.includes(adapterPermissions[action])
        && worker.tenant === account.tenant && worker.campus === account.campus && worker.resource === account.resource
        && job.providerKey === key.providerKey && job.attemptId === key.attemptId && inScope(job)
        && isDeepStrictEqual(transport.route, account) && matches(config, job)) return { job, worker };
    } catch {
      // Suppress the underlying directory, vault or parser error.
    }
    return deny();
  }

  return {
    async submit(command) {
      const candidate = submission.safeParse(command);
      if (!candidate.success || !inScope(candidate.data)) return deny();
      const key = locator.strip().parse(candidate.data);
      const access = await read('submit', key);
      const { job } = access;
      if (!isDeepStrictEqual(candidate.data, job)) return deny();
      if (!(now() < Date.parse(job.expiresAt))) throw new Error('EXPIRED');
      const grant = await bounded(signal => claim(structuredClone(job), signal)).catch(() => null);
      if (!grant || !isDeepStrictEqual(access, await read('submit', key))) return deny();
      let result: unknown;
      if (grant.state === 'REPLAY') result = grant.result;
      else {
        if (grant.state !== 'NEW') return deny();
        let packet: Packet | null;
        try {
          packet = makePacket(config, job, grant.destination, now());
        } catch {
          return deny();
        }
        if (!packet) return deny();
        result = await bounded(signal => transport.submit(packet, { ...key }, signal)).catch(unknown);
        // A late answer is recovered by lookup under the next authorised session.
        if (!isDeepStrictEqual(access, await read('submit', key))) return deny();
      }
      try {
        const ack = submissionResult.parse(result);
        if (!validEvidence(ack, config.channel)) return unknown();
        await retire(job, ack);
        return ack;
      } catch {
        return unknown();
      }
    },
    async lookup(reference) {
      const input = attempt.safeParse(reference);
      if (!input.success || !inScope(input.data)) return deny();
      const key = locator.strip().parse(input.data);
      const access = await read('lookup', key);
      const { job: stored } = access;
      if (!isDeepStrictEqual(input.data, attempt.strip().parse(stored))) return deny();
      const result = await bounded(signal => transport.lookup({ ...key }, signal)).catch(() => null);
      if (!isDeepStrictEqual(access, await read('lookup', key))) return deny();
      try {
        const found = observation.parse(result);
        if (found.accountRef === accountRef && found.providerKey === key.providerKey
          && found.attemptId === key.attemptId && validEvidence(found.evidence, config.channel)) {
          await retire(stored, found.evidence);
          return found.evidence;
        }
      } catch {
        // Retain UNKNOWN for an unsupported or inconclusive lookup.
      }
      return unknown();
    },
    async verifyReceipt(body, headers) {
      try {
        if (!body.byteLength || body.byteLength > 65_536) return null;
        const event = providerEvent.parse(await bounded(signal =>
          transport.verify(new Uint8Array(body), { ...headers }, signal)));
        if (event.accountRef !== accountRef || !validEvidence(event.evidence, config.channel)) return null;
        const { job } = await read('receipt', locator.strip().parse(event));
        const receiptId = createHash('sha256').update(JSON.stringify([
          config.environment, accountRef, event.eventId,
        ])).digest('hex');
        const verified = receipt.parse({
          ...attempt.strip().parse(job), receiptId, observedAt: event.observedAt, evidence: event.evidence,
        });
        await retire(job, event.evidence, verified);
        return verified;
      } catch {
        return null;
      }
    },
  };
}

export function createMessagingAdapter(options: AdapterOptions): MessagingProvider {
  return buildAdapter(options, 'PROVIDER');
}
