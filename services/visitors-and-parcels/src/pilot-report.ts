import type { Authority } from '@rmz/contracts/core';
import { withScope, type Pool } from '@rmz/db-core';
import { ServiceError } from '@rmz/service-runtime';

// The arrival outbox has a unique business key per member. The confirmation
// instant, unlike the invitation window, belongs to exactly one business day.
export async function confirmedArrivals(pool: Pool, worker: Authority, from: Date, until: Date) {
  if (worker.role !== 'outbox-publisher' || !worker.permissions.includes('events.publish')) {
    throw new ServiceError('FORBIDDEN');
  }
  return withScope(pool, worker, async client => {
    const { rows } = await client.query<{ arrivals: number }>(
      `SELECT count(*)::int AS arrivals FROM (
         SELECT 1 FROM outbox_events WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3
           AND source='/services/visitors-and-parcels' AND event_type='visitor.arrival-confirmed'
           AND (envelope->>'time')::timestamptz >= $4 AND (envelope->>'time')::timestamptz < $5
         LIMIT 1001) AS arrivals`, [worker.tenant, worker.campus, worker.resource, from, until]);
    if (rows[0].arrivals > 1000) throw new ServiceError('RATE_LIMITED');
    return rows[0].arrivals;
  });
}
