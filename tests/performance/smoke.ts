import { randomUUID } from 'node:crypto';
import { buildGateway, type GatewayOptions } from '../../services/api-edge-bff/src/index.ts';
import { fixture } from './fixture.ts';
import { summarize, type Sample } from './metrics.ts';
import { targetsMs, type TimedJourney } from './workload.ts';

const journeys = Object.keys(targetsMs) as TimedJourney[];

// No destination, transport, fixture or rate can be supplied by a caller. Only Fastify
// injection is used. Each bounded group is a simultaneous batch of four requests.
export async function runLocalSmoke({ groups = 3, denyFirstRead = false, revokeFirstPass = false } = {}) {
  const local = await fixture(groups);
  if (revokeFirstPass) local.revokeFirstPassGrant();
  const timings = new Map<string, number>();
  const dispatch: Record<string, GatewayOptions['dispatch'][string]> = {};
  for (const [name, service] of Object.entries(local.services)) {
    dispatch[name] = async call => {
      const start = performance.now();
      try {
        return await service.dispatch(call);
      } finally {
        timings.set(call.correlationId, performance.now() - start);
      }
    };
  }
  const app = buildGateway({
    domains: local.domains, dispatch, verify: local.verify,
    authorizeResource: async call => local.resources.get(call.domain) === call.authority.resource,
  });
  const samples: Sample[] = [];
  try {
    await app.ready();
    if (app.server.listening) throw new Error('Unexpected listener');
    const begin = performance.now();
    for (const [index, batch] of local.batches.entries()) {
      const results = await Promise.all(journeys.map(async (journey): Promise<Sample> => {
        const intent = batch[journey];
        const headers = { ...intent.headers };
        const trace = headers['x-correlation-id'];
        if (index === 0 && denyFirstRead && journey === 'routineRead') headers['x-tenant-id'] = 'other';
        const request = 'payload' in intent
          ? { method: 'POST' as const, headers: { ...headers, 'idempotency-key': randomUUID() }, payload: intent.payload }
          : { method: 'GET' as const, headers };
        const start = performance.now();
        let outcome: Sample['outcome'] = 'exception';
        let status: number | undefined;
        try {
          const response = await app.inject({ url: intent.url, ...request });
          status = response.statusCode;
          if (status !== 200) outcome = 'http';
          else if (response.headers['x-correlation-id'] !== trace || !intent.valid(response.json())) outcome = 'wrong-result';
          else outcome = 'ok';
        } catch {
          // Count rejected injections and malformed replies without retaining payloads.
        }
        return { journey, outcome, status, elapsedMs: performance.now() - start, internalMs: timings.get(trace) };
      }));
      samples.push(...results);
    }
    const elapsedMs = performance.now() - begin;
    return {
      mode: 'local-injection' as const, groups, batchSize: journeys.length, elapsedMs,
      attemptsPerSecond: samples.length * 1000 / elapsedMs,
      total: summarize(samples),
      journeys: journeys.map(journey => ({
        journey, targetMs: targetsMs[journey], ...summarize(samples.filter(s => s.journey === journey)),
      })),
      samples,
    };
  } finally {
    await app.close();
  }
}
