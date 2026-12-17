import type { Authority } from '@rmz/contracts/core';
import { withScope, type Pool } from '@rmz/db-core';
import { ServiceError } from '@rmz/service-runtime';

// Platform reservations are counted on the IST date the booking was made.
// Exclude abandoned holds, compensations, cancellations and imported inventory.
export async function confirmedBookings(pool: Pool, worker: Authority, from: Date, until: Date) {
  if (worker.role !== 'booking-recovery' || !worker.permissions.includes('bookings.recovery')) {
    throw new ServiceError('FORBIDDEN');
  }
  return withScope(pool, worker, async client => {
    const { rows } = await client.query<{ bookings: number }>(
      `SELECT count(*)::int AS bookings FROM (
         SELECT 1 FROM booking_reservations
         WHERE tenant_id=$1 AND campus_id=$2 AND tower_id=$3 AND owner='PLATFORM'
           AND state IN ('CONFIRMED','FULFILLED') AND created_at >= $4 AND created_at < $5
         LIMIT 1001) AS bookings`, [worker.tenant, worker.campus, worker.resource, from, until]);
    if (rows[0].bookings > 1000) throw new ServiceError('RATE_LIMITED');
    return rows[0].bookings;
  });
}
