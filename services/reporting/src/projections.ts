import { domains, envelope, type Domain } from '@rmz/contracts';
import { domain } from '@rmz/contracts/reporting';
import { ServiceError, type DurableContext } from '@rmz/service-runtime';
import { catalogueKey, compareReceipts, type Delivery, type ReceiptWindow, type Sink } from './analytics.ts';
import { digest, type Resource } from './scope.ts';

export type OwnsEvent = (scope: Resource, event: ReturnType<typeof envelope.parse>) => Promise<boolean>;
type Projection = {
  entity_version: string; seen_versions: string; verified_prefix: string;
  state: 'APPLIED' | 'GAP' | 'QUARANTINED'; last_event_id: string;
};

export async function updateHealth({ actor, client }: DurableContext, repaired = false) {
  await client.query(
    `INSERT INTO reporting_projection_health (tenant_id,campus_id,resource_id,blocked,proof_generation)
     VALUES ($1,$2,$3,EXISTS (
        SELECT 1 FROM reporting_projections
        WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3 AND state <> 'APPLIED'
     ),$4)
     ON CONFLICT (tenant_id,campus_id,resource_id) DO UPDATE SET blocked=EXCLUDED.blocked,
       proof_generation=reporting_projection_health.proof_generation+EXCLUDED.proof_generation
     WHERE reporting_projection_health.blocked <> EXCLUDED.blocked OR EXCLUDED.proof_generation > 0`,
    [actor.tenant, actor.campus, actor.resource, repaired ? 1 : 0]);
}

export async function consume(db: DurableContext, value: unknown, owns?: OwnsEvent) {
  const { actor: { tenant, campus, resource }, client } = db;
  const parsed = envelope.safeParse(value);
  if (!parsed.success) throw new ServiceError('INVALID_INPUT');
  const event = parsed.data;
  const { source, id, subject, entityversion: version } = event;
  const producer: Domain | undefined = domains.find(d => '/services/' + d.name === source);
  if (event.tenantid !== tenant || event.campusid !== campus || !producer ||
      !domain.consumes.some(name => name === event.type) || !Object.hasOwn(producer.emits, event.type)) {
    throw new ServiceError('FORBIDDEN');
  }
  const payload = producer.emits[event.type].strict().safeParse(event.data);
  if (!payload.success) throw new ServiceError('INVALID_INPUT');
  event.data = payload.data;
  if (!owns) throw new ServiceError('UNAVAILABLE');
  if (await owns({ tenant, campus, resource }, structuredClone(event)) !== true) throw new ServiceError('FORBIDDEN');

  const hash = digest(event);
  const added = await client.query(
    `INSERT INTO processed_events (consumer,source,event_id,payload_digest)
       VALUES ('reporting',$1,$2,$3) ON CONFLICT DO NOTHING`, [source, id, hash]);
  const prefix = [tenant, campus, resource, source];
  if (!added.rowCount) {
    const { rows: [prior] } = await client.query<{payload_digest: string}>(
      `SELECT payload_digest FROM processed_events
       WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3 AND source=$4 AND consumer='reporting' AND event_id=$5`,
      [...prefix, id]);
    if (!prior) throw new ServiceError('FORBIDDEN');
    if (prior.payload_digest === hash) return 'DUPLICATE';
    await client.query(
      `UPDATE reporting_projections p SET state='QUARANTINED', version=version+1, updated_at=now()
       WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3 AND source=$4 AND state <> 'QUARANTINED'
         AND subject_id IN (SELECT subject_id FROM reporting_event_versions
           WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3 AND source=$4 AND event_id=$5)`, [...prefix, id]);
    await updateHealth(db);
    return 'QUARANTINED';
  }

  const ref = [...prefix, subject];
  const { rows: [previous] } = await client.query<Projection>(
    `SELECT entity_version,seen_versions,verified_prefix,state,last_event_id FROM reporting_projections
     WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3 AND source=$4 AND subject_id=$5 FOR UPDATE`, ref);
  const unique = await client.query(
    `INSERT INTO reporting_event_versions (tenant_id,campus_id,resource_id,source,subject_id,entity_version,event_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`, [...ref, version, id]);
  const watermark = Number(previous?.entity_version ?? 0);
  const seen = Number(previous?.seen_versions ?? 0) + (unique.rowCount && version > 0 ? 1 : 0);
  const verified = Number(previous?.verified_prefix ?? 0);
  const high = Math.max(version, watermark);
  let state: Projection['state'] = 'APPLIED';
  if (!unique.rowCount || previous?.state === 'QUARANTINED' || (verified && version <= verified)) state = 'QUARANTINED';
  else if (seen + verified !== high) state = 'GAP';
  await client.query(
    `INSERT INTO reporting_projections
       (tenant_id,campus_id,resource_id,source,subject_id,last_event_id,entity_version,state,seen_versions)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (tenant_id,campus_id,resource_id,source,subject_id) DO UPDATE SET
       last_event_id=EXCLUDED.last_event_id, entity_version=EXCLUDED.entity_version,
       seen_versions=EXCLUDED.seen_versions, version=reporting_projections.version+1, state=EXCLUDED.state, updated_at=now()`,
    [...ref, previous && version <= watermark ? previous.last_event_id : id, high, state, seen]);
  if (state !== 'APPLIED' || previous?.state === 'GAP') await updateHealth(db);
  return state;
}

export async function checkpoint(
  db: DurableContext, sink: Sink, window: ReceiptWindow, receipts: readonly Delivery[],
) {
  const { actor: { tenant, campus, resource }, client } = db;
  if (![window.start, window.end].every(Number.isSafeInteger) || window.start >= window.end ||
      !['native-bigquery', 'rmz-consumer'].includes(sink)) throw new ServiceError('INVALID_INPUT');
  const ref = [tenant, campus, resource, new Date(window.start), new Date(window.end)];
  const selected = window.catalogue && catalogueKey(window.catalogue);
  const source = selected ? 'client-interactions-' + selected : 'client-interactions';
  // Split crowded windows instead of silently dropping rows or decrypting the full campus history.
  const { rows } = await client.query<{ event_id: string; occurred_at: Date; hash: string }>(
    `SELECT event_id, occurred_at, encode(request_digest,'hex') AS hash FROM interaction_receipts
     WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3 AND occurred_at >= $4 AND occurred_at < $5
     AND ($6::text IS NULL OR catalogue_key=$6)
     ORDER BY occurred_at,event_id LIMIT 10001`, [...ref, selected ?? null]);
  if (rows.length > 10000 || receipts.length > 20000) throw new ServiceError('RATE_LIMITED');
  const result = compareReceipts({ tenant, campus, resource }, sink, receipts,
    new Map(rows.map(r => [r.event_id, { occurred: r.occurred_at.getTime(), digest: r.hash }])));
  const saved = await client.query(
    `INSERT INTO analytics_checkpoints (tenant_id,campus_id,resource_id,source,sink,window_start,window_end,
       expected_unique,matched_unique,unexpected_unique,duplicates,conflicts)
     VALUES ($1,$2,$3,$12,$6,$4,$5,$7,$8,$9,$10,$11)
     ON CONFLICT (tenant_id,campus_id,resource_id,source,sink,window_start) DO UPDATE SET
       expected_unique=EXCLUDED.expected_unique, matched_unique=EXCLUDED.matched_unique,
       unexpected_unique=EXCLUDED.unexpected_unique, duplicates=EXCLUDED.duplicates, conflicts=EXCLUDED.conflicts,
       checked_at=now(),version=analytics_checkpoints.version+1
     WHERE analytics_checkpoints.window_end=EXCLUDED.window_end`,
    [...ref, sink, result.expected, result.matched, result.unexpected.length, result.duplicates, result.conflicts.length, source]);
  if (saved.rowCount !== 1) throw new ServiceError('CONFLICT');
  return result;
}
