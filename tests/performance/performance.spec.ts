import { describe, expect, it } from 'vitest';
import { type Sample, summarize } from './metrics.ts';
import { runLocalSmoke } from './smoke.ts';
import { arrivals, journeys, type PeakInput, person, planWorkloads, population } from './workload.ts';

function syntheticInput(): PeakInput {
  const rates = {} as PeakInput['rates'];
  for (const journey of journeys) {
    rates[journey] = { requestsPerSecond: journey === 'gateDecision' ? 8 : 2, concurrency: 4 };
  }
  return {
    revision: 'test-only', environment: 'no-runner', burstSeconds: 2, soakSeconds: 8,
    maxErrorFraction: 0.001, rates,
  };
}

describe('workload planning without load execution', () => {
  it('streams 200,000 reproducible, unique synthetic people across independent tenants and campuses', () => {
    const ids = new Set<string>();
    for (const { principal } of population()) ids.add(principal);
    expect(ids.size).toBe(200_000);
    expect(person(0).employmentId).not.toBe(person(0).principal);
    expect(person(0).tenant).toBe(person(100_000).tenant);
    expect(person(0).campus).not.toBe(person(100_000).campus);
    expect(person(0).tenant).not.toBe(person(1_000).tenant);
    expect(person(0).campus).toBe(person(1_000).campus);
    expect(() => person(200_000)).toThrow(RangeError);
    expect(() => person(-1)).toThrow(RangeError);
  });

  it('uses explicit per-journey rates and concurrency for peak and preserves the mix at 1.5×', () => {
    const plan = planWorkloads(syntheticInput());
    expect(plan.populationSize).toBe(200_000);
    for (const [i, peak] of plan.peak.streams.entries()) {
      expect(plan.stress.streams[i]).toEqual({
        journey: peak.journey, concurrencyLimit: 6, requestsPerSecond: peak.requestsPerSecond * 1.5,
      });
    }
    const burst = [...arrivals(plan, 'peak', 'burst', 'gateDecision')];
    expect(burst).toHaveLength(16);
    expect(burst[0]).toEqual({ journey: 'gateDecision', dueMs: 125, actor: person(0) });
    expect([...arrivals(plan, 'peak', 'burst', 'gateDecision')]).toEqual(burst);
    expect([...arrivals(plan, 'stress', 'burst', 'gateDecision')]).toHaveLength(24);
    expect([...arrivals(plan, 'peak', 'soak', 'foregroundPoll')]).toHaveLength(16);
    expect([...arrivals(plan, 'stress', 'soak', 'clientAnalytics')]).toHaveLength(24);
    expect(() => planWorkloads({ ...syntheticInput(), soakSeconds: 0 })).toThrow(RangeError);
    const invalid = syntheticInput();
    invalid.rates.orderSubmission.requestsPerSecond = Number.NaN;
    expect(() => planWorkloads(invalid)).toThrow('orderSubmission');
  });
});

describe('timing and failure accounting', () => {
  it('keeps failed, rejected and invalid responses in the denominator and reports nearest-rank p95', () => {
    const samples: Sample[] = Array.from({ length: 17 }, (_, i) => ({
      journey: 'gateDecision', elapsedMs: i + 1, internalMs: 2, outcome: 'ok',
    }));
    samples.push(
      { journey: 'gateDecision', elapsedMs: 800, outcome: 'exception' },
      { journey: 'gateDecision', elapsedMs: 350, outcome: 'http', status: 403 },
      { journey: 'gateDecision', elapsedMs: 300, internalMs: 3, outcome: 'wrong-result', status: 200 },
    );
    expect(summarize(samples)).toEqual({
      attempted: 20, succeeded: 17, failures: 3, errorFraction: 0.15, dispatched: 18,
      allP95Ms: 350, successP95Ms: 17, internalP95Ms: 3, overLatencyTarget: 2,
    });
    expect(summarize([samples[17]])).toMatchObject({ successP95Ms: null, internalP95Ms: null, errorFraction: 1 });
    expect(() => summarize([])).toThrow('No attempts');
  });

  it('injects a bounded four-journey group at the actual gateway, with no machine-speed assertions', async () => {
    const smoke = await runLocalSmoke({ groups: 2 });
    expect(smoke.total).toMatchObject({ attempted: 8, failures: 0, succeeded: 8, dispatched: 8 });
    expect(smoke.journeys).toHaveLength(4);
    for (const journey of smoke.journeys) {
      expect(journey.attempted).toBe(2);
      expect(journey.internalP95Ms).toBeGreaterThanOrEqual(0);
      expect(journey.allP95Ms).toBeGreaterThanOrEqual(journey.internalP95Ms!);
    }
    expect(smoke.attemptsPerSecond).toBeGreaterThan(0);
    expect(JSON.stringify(smoke)).not.toMatch(/Bearer|presentationRef|sessionId|grantId|synthetic-/);
  });

  it('counts a real cross-tenant denial without dispatch or suppression', async () => {
    const smoke = await runLocalSmoke({ groups: 1, denyFirstRead: true });
    expect(smoke.total).toMatchObject({ attempted: 4, failures: 1, dispatched: 3, errorFraction: 0.25 });
    expect(smoke.samples.find(s => s.journey === 'routineRead')).toMatchObject({ outcome: 'http', status: 403 });
  });

  it('denies a previously issued pass after its employment grant is revoked and accepts a separate employee', async () => {
    const smoke = await runLocalSmoke({ groups: 2, revokeFirstPass: true });
    expect(smoke.samples.filter(s => s.journey === 'gateDecision')).toMatchObject([
      { status: 403, outcome: 'http' }, { status: 200, outcome: 'ok' },
    ]);
    expect(smoke.total).toMatchObject({ attempted: 8, dispatched: 8, failures: 1, succeeded: 7 });
  });

  it('refuses unbounded or fractional group requests before startup', async () => {
    for (const groups of [0, 0.5, 5, Infinity, 200_000]) {
      await expect(runLocalSmoke({ groups })).rejects.toThrow(RangeError);
    }
  });
});
