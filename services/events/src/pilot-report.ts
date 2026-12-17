import type { Authority } from '@rmz/contracts/core';
import { withScope, type Pool } from '@rmz/db-core';
import { ServiceError } from '@rmz/service-runtime';
import { workerPermission } from './index.ts';

// The catalogue also includes cancelled shows. Ratings for past admissions
// continue to belong to the original organiser after cancellation or restart.
export async function ownsEvent(pool: Pool, worker: Authority, eventId: string) {
  if (worker.role !== 'events-worker' || !worker.permissions.includes(workerPermission)) {
    throw new ServiceError('FORBIDDEN');
  }
  return withScope(pool, worker, async client => {
    const result = await client.query(
      `SELECT 1 FROM campus_events
        WHERE tenant_id=$1 AND campus_id=$2 AND organiser_id=$3 AND event_id=$4`,
      [worker.tenant, worker.campus, worker.resource, eventId]);
    return result.rowCount === 1;
  });
}
