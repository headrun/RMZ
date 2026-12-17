import { targetsMs, type TimedJourney } from './workload.ts';

export interface Sample {
  journey: TimedJourney;
  elapsedMs: number;
  internalMs?: number;
  outcome: 'ok' | 'http' | 'wrong-result' | 'exception';
  status?: number;
}

function p95(values: number[]) {
  if (!values.length) return null;
  return values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
}

// Every injected attempt contributes to latency and the error denominator, even when
// a permission check rejects it before service dispatch or the injector throws.
export function summarize(samples: readonly Sample[]) {
  if (!samples.length) throw new RangeError('No attempts');
  const successes = samples.filter(s => s.outcome === 'ok');
  const failures = samples.length - successes.length;
  const service = samples.flatMap(s => s.internalMs === undefined ? [] : [s.internalMs]);
  return {
    attempted: samples.length, succeeded: successes.length, failures, errorFraction: failures / samples.length,
    allP95Ms: p95(samples.map(s => s.elapsedMs)), successP95Ms: p95(successes.map(s => s.elapsedMs)),
    dispatched: service.length, internalP95Ms: p95(service),
    overLatencyTarget: samples.filter(s => s.elapsedMs > targetsMs[s.journey]).length,
  };
}
