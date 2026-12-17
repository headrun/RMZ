export const populationSize = 200_000;

// Synthetic distribution only. Each tenant has 1,000 distinct people at each of two campuses.
export function person(index: number) {
  if (!Number.isInteger(index) || index < 0 || index >= populationSize) throw new RangeError('Outside population');
  return {
    principal: 'synthetic-' + index,
    employmentId: 'employment-' + index,
    tenant: 'tenant-' + Math.floor(index / 1_000) % 100,
    campus: 'campus-' + Math.floor(index / 100_000),
  };
}

export function* population() {
  for (let index = 0; index < populationSize; index++) yield person(index);
}

export const targetsMs = {
  gateDecision: 300, routineRead: 500, orderSubmission: 1_000, bookingSubmission: 1_000,
} as const;
export type TimedJourney = keyof typeof targetsMs;
export const journeys = [
  'gateDecision', 'routineRead', 'orderSubmission', 'bookingSubmission', 'morningSignIn',
  'receptionScan', 'bulkOnboarding', 'paymentBurst', 'notificationRecovery', 'lastSlotRace',
  'multiDoorAdmission', 'reportExport', 'foregroundPoll', 'clientAnalytics',
] as const;
type Journey = typeof journeys[number];

export interface PeakInput {
  revision: string;
  environment: string;
  burstSeconds: number;
  soakSeconds: number;
  maxErrorFraction: number;
  rates: Record<Journey, { requestsPerSecond: number; concurrency: number }>;
}

// Planning data only. No rate, duration or profile can be passed to the local injector.
export function planWorkloads(input: PeakInput) {
  const { revision, environment, burstSeconds, soakSeconds, maxErrorFraction } = input;
  if (!revision.trim() || !environment.trim() ||
      ![burstSeconds, soakSeconds].every(n => Number.isSafeInteger(n) && n > 0) ||
      !Number.isFinite(maxErrorFraction) || maxErrorFraction < 0 || maxErrorFraction > 1) {
    throw new RangeError('Invalid workload parameters');
  }
  function profile(multiplier: 1 | 1.5) {
    const streams = journeys.map(journey => {
      const rate = input.rates[journey];
      if (!rate || !Number.isSafeInteger(rate.concurrency) || rate.concurrency < 1 ||
          !Number.isSafeInteger(Math.ceil(rate.concurrency * multiplier)) ||
          !Number.isFinite(rate.requestsPerSecond) || rate.requestsPerSecond <= 0 ||
          rate.requestsPerSecond * multiplier * Math.max(burstSeconds, soakSeconds) > Number.MAX_SAFE_INTEGER) {
        throw new RangeError('Invalid rate for ' + journey);
      }
      return {
        journey, requestsPerSecond: rate.requestsPerSecond * multiplier,
        concurrencyLimit: Math.ceil(rate.concurrency * multiplier),
      };
    });
    return { multiplier, streams };
  }
  return {
    revision, environment, burstSeconds, soakSeconds, maxErrorFraction, populationSize,
    peak: profile(1), stress: profile(1.5),
  };
}

type Plan = ReturnType<typeof planWorkloads>;

// Yield one scheduled stream lazily, with no sockets, timers or request execution.
// The stride is coprime to 200,000, so a stream visits every person before repeating.
export function* arrivals(plan: Plan, phase: 'peak' | 'stress', stage: 'burst' | 'soak', journey: Journey) {
  const streamIndex = journeys.indexOf(journey);
  const stream = plan[phase].streams[streamIndex];
  const seconds = stage === 'burst' ? plan.burstSeconds : plan.soakSeconds;
  const count = Math.floor(seconds * stream.requestsPerSecond);
  for (let i = 0; i < count; i++) {
    const index = ((i % populationSize) * 7919 + streamIndex) % populationSize;
    yield { journey, dueMs: (i + 1) * 1000 / stream.requestsPerSecond, actor: person(index) };
  }
}
