import type { Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/content-and-community';
import { withScope, type Pool } from '@rmz/db-core';
import { ServiceError } from '@rmz/service-runtime';

// The ordinary rating summary is all-time. This query intentionally returns
// only the score totals for one day, without evidence, rater IDs or comments.
export async function outletRatings(pool: Pool, actor: Authority, from: Date, until: Date) {
  if (actor.role !== 'outlet' || !actor.permissions.includes(domain.operations.getRatingSummary.permission)) {
    throw new ServiceError('FORBIDDEN');
  }
  return withScope(pool, actor, async client => {
    const { rows: [row] } = await client.query<{ ratings: number; total: number }>(
      `SELECT count(*)::int AS ratings,coalesce(sum(score),0)::int AS total FROM (
        SELECT score FROM content_ratings WHERE tenant_id=$1 AND campus_id=$2 AND kind='OUTLET'
          AND subject_id=$3 AND recipient_resource_id=$3 AND created_at >= $4 AND created_at < $5
        LIMIT 1001) AS rated`, [actor.tenant, actor.campus, actor.resource, from, until]);
    if (row.ratings > 1000) throw new ServiceError('RATE_LIMITED');
    return { ratings: row.ratings, ratingSum: row.total };
  });
}
