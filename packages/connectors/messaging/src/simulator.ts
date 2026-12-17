import { createHmac, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  route, submissionResult, type Evidence, type Submission, type SubmissionResult,
} from '../../../../specs/integrations/messaging/contract.ts';
import {
  buildAdapter, providerEvent, type Authorize, type Claim, type Locator, type Transport,
} from './adapter.ts';
import type { Configuration, Destination } from './channel.ts';

type Step = {
  outcome: SubmissionResult | 'LOST_BEFORE_RECEIPT' | 'LOST_AFTER_COMMIT';
  visibleAfterMs?: number;
};
export interface SimulationOptions {
  config: Configuration;
  authorize: Authorize;
  resolve: (job: Submission, signal: AbortSignal) => Promise<Destination | null>;
  now: () => number;
  seed: string;
  steps: readonly Step[];
}
interface Entry {
  job: Submission;
  acknowledged: SubmissionResult;
  observed: Evidence;
  visibleAt: number;
  ordinal: number;
}
const unknown = { outcome: 'UNKNOWN' } as const;
const accepted = { outcome: 'ACCEPTED' } as const;

// The scripted provider and claim store survive a connector restart in the
// same test. Only the synthetic transport can create these fixture callbacks.
export function createMessagingSimulator(options: SimulationOptions) {
  const { now, authorize, resolve, seed } = options;
  const config = structuredClone(options.config);
  if (!['test', 'development'].includes(process.env.NODE_ENV ?? '') || config.environment !== 'SIMULATION'
    || !seed || typeof now !== 'function' || typeof resolve !== 'function') throw new Error('SIMULATOR_DISABLED');
  const steps = structuredClone([...options.steps]);
  const attempts = new Map<string, Entry>();
  const intents = new Map<string, Entry>();
  const keys = new Map<string, string>();
  const retired = new Set<string>();
  const totals = { submissions: 0, effects: 0, lookups: 0 };
  const find = (key: Locator) => {
    const item = attempts.get(key.attemptId);
    return item?.job.providerKey === key.providerKey ? item : undefined;
  };
  const claim: Claim = async (job, signal) => {
    const destination = await resolve(structuredClone(job), signal);
    if (!destination || signal.aborted) return null;
    if (job.target.channel === 'PUSH' && retired.has(job.target.binding.bindingId)) return null;
    const existing = attempts.get(job.attemptId);
    if (existing) {
      return isDeepStrictEqual(job, existing.job) ? { state: 'REPLAY', result: existing.acknowledged } : null;
    }
    const owner = keys.get(job.providerKey);
    if (owner && owner !== job.intentId) return null;
    const prior = intents.get(job.intentId);
    if (prior) {
      if (prior.ordinal !== 1 || prior.acknowledged.outcome !== 'RETRYABLE_FAILURE'
        || !isDeepStrictEqual({ ...prior.job, attemptId: job.attemptId }, job)) return null;
    }
    const item = {
      job, acknowledged: unknown, observed: unknown, visibleAt: Infinity, ordinal: prior ? 2 : 1,
    };
    attempts.set(job.attemptId, item);
    keys.set(job.providerKey, job.intentId);
    intents.set(job.intentId, item);
    return { state: 'NEW', destination };
  };
  const endpoint = route.strip().parse(config);
  const mac = (body: Uint8Array) => createHmac('sha256', seed).update(JSON.stringify(endpoint)).update(body).digest();
  const transport: Transport = {
    route: endpoint,
    async submit(_packet, key) {
      const record = find(key);
      const step = steps.shift();
      if (!record || !step) return unknown;
      totals.submissions++;
      const loss = typeof step.outcome === 'string';
      const result = loss ? (step.outcome === 'LOST_AFTER_COMMIT' ? accepted : unknown)
        : submissionResult.parse(step.outcome);
      if (result.outcome === 'ACCEPTED') totals.effects++;
      record.observed = result;
      record.visibleAt = now() + (step.visibleAfterMs ?? 0);
      record.acknowledged = loss ? unknown : result;
      return record.acknowledged;
    },
    async lookup(key) {
      totals.lookups++;
      const record = find(key);
      return {
        ...key, accountRef: config.accountRef,
        evidence: record && record.visibleAt <= now() ? record.observed : unknown,
      };
    },
    async verify(bytes, headers) {
      const hex = headers['fixture-signature'];
      if (!/^[a-f0-9]{64}$/.test(hex) || !timingSafeEqual(Buffer.from(hex, 'hex'), mac(bytes))) return null;
      const event = providerEvent.parse(JSON.parse(Buffer.from(bytes).toString('utf8')));
      return find(event) ? event : null;
    },
  };
  function callback(key: Locator, eventId: string, evidence: Evidence, observedAt = new Date(now()).toISOString()) {
    const event = providerEvent.parse({ ...key, accountRef: config.accountRef, eventId, evidence, observedAt });
    const body = Buffer.from(JSON.stringify(event));
    return { body, headers: { 'fixture-signature': mac(body).toString('hex') } };
  }
  function onUnregistered(key: Locator) {
    const target = find(key)?.job.target;
    if (target?.channel !== 'PUSH') return false;
    retired.add(target.binding.bindingId);
    return true;
  }
  const restart = () => buildAdapter({ config, authorize, claim, transport, now, onUnregistered }, 'SIMULATION');
  return { provider: restart(), restart, callback, stats: () => ({ ...totals }) };
}
