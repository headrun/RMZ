import type { Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/reporting';
import { withScope, type Pool } from '@rmz/db-core';
import { ServiceError } from '@rmz/service-runtime';
import type { Selection } from './bigquery.ts';

// The interactive RLS policy includes the complete originating grant. Resolve
// the immutable selection without opening the encrypted object or its claim.
export async function exportSelection(pool: Pool, actor: Authority, exportId: string) {
  if (!actor.permissions.includes(domain.operations.getReportExport.permission)) throw new ServiceError('FORBIDDEN');
  return withScope(pool, actor, async client => {
    const { rows: [row] } = await client.query<{
      type: string; day: string; item_key: string; status: string; snapshot_version: string;
    }>(
      `SELECT report_type AS type,to_char(business_day,'YYYY-MM-DD') AS day,item_key,status,snapshot_version
       FROM report_exports WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3
         AND audience_role=$4 AND actor_id=$5 AND grant_id=$6 AND grant_version=$7
         AND shift_id IS NOT DISTINCT FROM $8 AND export_id=$9`,
      [actor.tenant, actor.campus, actor.resource, actor.role, actor.principal,
        actor.grantId, actor.grantVersion, actor.shiftId ?? null, exportId]);
    if (!row) throw new ServiceError('NOT_FOUND');
    const selection = domain.operations.getScopedReport.input.parse({
      type: row.type, day: row.day, ...(row.item_key && { itemId: row.item_key }),
    });
    return { selection, activePin: ['READY', 'CLAIMED'].includes(row.status) ? Number(row.snapshot_version) : undefined };
  });
}

// Compare only the chosen aggregate, never an audience's exports or event history.
// Normal S13 reads still enforce projection health and snapshot age after refresh.
export async function latestSnapshot(pool: Pool, actor: Authority, selection: Selection) {
  if (!actor.permissions.includes(domain.operations.getScopedReport.permission)) throw new ServiceError('FORBIDDEN');
  return withScope(pool, actor, async client => {
    const { rows: [row] } = await client.query<{
      version: string; source_as_of: string; freshness: string; metrics: unknown; outlet_benefits: unknown;
    }>(
      `SELECT version,source_as_of,freshness,metrics,outlet_benefits FROM report_snapshots
       WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3 AND audience_role=$4
         AND report_type=$5 AND business_day=$6 AND item_key=$7 ORDER BY version DESC LIMIT 1`,
      [actor.tenant, actor.campus, actor.resource, actor.role, selection.type, selection.day, selection.itemId ?? '']);
    if (!row) return;
    const report = domain.operations.getScopedReport.output.parse({
      day: selection.day, version: Number(row.version), asOf: row.source_as_of,
      freshness: row.freshness, result: row.metrics,
    });
    const benefits = row.outlet_benefits && actor.permissions.includes(domain.operations.getOutletBenefits.permission)
      ? domain.operations.getOutletBenefits.output.parse(row.outlet_benefits) : undefined;
    return { report, benefits };
  });
}
