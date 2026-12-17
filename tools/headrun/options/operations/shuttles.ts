import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority, type Input } from '@rmz/contracts';
import { createPostgresService } from '../../../../services/workplace-services/src/index.ts';
import type { CampusOptions, CampusPersistence } from '../../runtime/types.ts';
import { iso, site } from './site.ts';

const service = 'workplace-services';
const minute = 60_000;
const day = 1440 * minute;
const ist = 330 * minute;

// A private publisher can only submit this timetable. Repeated cold starts
// during the same IST week resolve the original, session-bound receipt.
export async function seedShuttles(
  options: Pick<CampusOptions, typeof service>, persistence: Pick<CampusPersistence, typeof service>,
) {
  const principal = 'seed-pilot-shuttle';
  const permission = operations.publishShuttleTimetable.permission;
  const authority: Authority = {
    ...site, principal, role: 'site-admin', resource: site.campus, permissions: [permission],
    grantId: 'grant-' + principal, grantVersion: 1, sessionId: 'session-' + principal,
  };
  const isCurrent = (actor: Authority) => isDeepStrictEqual(actor, authority);
  const writer = createPostgresService({ ...options[service], isCurrent }, {
    ...persistence[service], verify: (actor, action) => action === permission && isCurrent(actor),
  });
  const local = Date.now() + ist;
  const monday = (Math.floor(local / day) - (new Date(local).getUTCDay() + 6) % 7) * day - ist;
  const period = iso(monday + ist).slice(0, 10);
  const runs = Array.from({ length: 7 }, (_, offset) =>
    [8, 10, 13, 15, 17, 19].map(hour => {
      const departure = monday + offset * day + hour * 60 * minute;
      return {
        runId: 'loop-' + departure,
        stops: [
          { locationId: 'stop-a', departureAt: iso(departure) },
          { locationId: 'stop-b', departureAt: iso(departure + 10 * minute) },
        ],
      };
    })).flat();
  const input: Input<'publishShuttleTimetable'> = {
    id: 'pilot-shuttle-' + period, expectedVersion: 0, lineName: 'Tower A to North Gate', runs,
  };
  await writer.dispatch({
    ...site, authority, domain: service, operation: 'publishShuttleTimetable', input,
    operationId: 'pilot-shuttle-week-v1-' + period, correlationId: randomUUID(),
  });
}
