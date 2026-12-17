import { domain } from '@rmz/contracts/reporting';
import { ServiceError, type DurableContext } from '@rmz/service-runtime';
import { catalogueKey } from './analytics.ts';
import type { Job, LocalState } from './service.ts';
import { digest, key, type Origin } from './scope.ts';

type OwnerRow = {
  actor_id: string; audience_role: string; grant_id: string; grant_version: string; shift_id: string | null;
};
type JobRow = OwnerRow & {
  report_type: string; day: string; item_key: string; snapshot_version: string; snapshot_digest: Buffer;
  version: string; status: string; expires_at: Date | null; object_ref: string | null; download_id: string | null;
  claim_expires_at: Date | null; accessed_at: Date | null; failure: string | null;
};
type ReceiptRow = OwnerRow & {
  encrypted_event: string; request_digest: Buffer; accepted_at: Date; occurred_at: Date; catalogue_key: string;
};

function ownerOf({ actor }: DurableContext, row: OwnerRow): Origin {
  return {
    tenant: actor.tenant, campus: actor.campus, resource: actor.resource,
    principal: row.actor_id, role: row.audience_role, grantId: row.grant_id,
    grantVersion: Number(row.grant_version), shiftId: row.shift_id ?? undefined,
  };
}

function ownerValues(o: Origin) {
  return [o.principal, o.role, o.grantId, o.grantVersion, o.shiftId ?? null];
}

function sealLabel(kind: string, owner: Origin, id: string) {
  return kind + '-' + digest([key(owner, id), ...ownerValues(owner)]);
}

// Hydrate a single request. The table policies additionally fence the verified origin.
// Flush only a changed version, including lazy expiry on a refused download.
export async function bindJob(db: DurableContext, cache: LocalState, exportId: string, now: () => number) {
  const { client, actor } = db;
  const ref = [actor.tenant, actor.campus, actor.resource, exportId];
  const index = key(actor, exportId);
  const { rows: [row] } = await client.query<JobRow>(
    `SELECT *, to_char(business_day,'YYYY-MM-DD') AS day FROM report_exports
      WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3 AND export_id=$4 FOR UPDATE`, ref);
  if (row) {
    const owner = ownerOf(db, row);
    const selection = domain.operations.getScopedReport.input.parse({
      type: row.report_type, day: row.day, ...(row.item_key ? { itemId: row.item_key } : {}),
    });
    const state = {
      status: row.status,
      ...(row.status === 'READY' ? { expiresAt: row.expires_at?.toISOString() } : {}),
      ...(row.status === 'CLAIMED' ? { expiresAt: row.claim_expires_at?.toISOString(),
        downloadId: db.open(sealLabel('claim', owner, exportId), row.download_id!) } : {}),
      ...(row.status === 'ACCESSED' ? { accessedAt: row.accessed_at?.toISOString() } : {}),
      ...(row.status === 'FAILED' ? { reason: row.failure } : {}),
    };
    const status = domain.operations.getReportExport.output.parse({
      exportId, snapshotVersion: Number(row.snapshot_version), version: Number(row.version), state,
    });
    const job: Job = { owner, selection, pinnedDigest: row.snapshot_digest.toString('hex'), status };
    if (row.object_ref) job.csv = db.open(sealLabel('file', owner, exportId), row.object_ref);
    cache.jobs.set(index, job);
  }

  db.beforeCommit(async () => {
    const job = cache.jobs.get(index);
    if (!job || Number(row?.version) === job.status.version) return;
    const { owner, selection, status } = job;
    if (!row) {
      const result = await client.query(
        `INSERT INTO report_exports
          (tenant_id,campus_id,resource_id,export_id,actor_id,audience_role,grant_id,grant_version,shift_id,
           report_type,business_day,item_key,snapshot_version,snapshot_digest,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15)
         ON CONFLICT DO NOTHING`,
        [...ref, ...ownerValues(owner), selection.type, selection.day, selection.itemId ?? '',
          status.snapshotVersion, Buffer.from(job.pinnedDigest, 'hex'), new Date(now())]);
      if (result.rowCount !== 1) throw new ServiceError('NOT_FOUND');
      return;
    }
    const state = status.state;
    const expiry = state.status === 'READY' ? state.expiresAt :
      state.status === 'ACCESSED' || state.status === 'CLAIMED' ? row.expires_at : null;
    const result = await client.query(
      `UPDATE report_exports SET status=$5,version=$6,expires_at=$7,object_ref=$8,download_id=$9,
          claim_expires_at=$10,accessed_at=$11,failure=$12,updated_at=$13
        WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3 AND export_id=$4 AND version=$14`,
      [...ref, state.status, status.version, expiry,
        job.csv ? db.seal(sealLabel('file', owner, exportId), job.csv) : null,
        state.status === 'CLAIMED' ? db.seal(sealLabel('claim', owner, exportId), state.downloadId) : null,
        state.status === 'CLAIMED' ? state.expiresAt : null,
        state.status === 'ACCESSED' ? state.accessedAt : null, state.status === 'FAILED' ? state.reason : null,
        new Date(now()), row.version]);
    if (result.rowCount !== 1) throw new ServiceError('VERSION_CONFLICT');
  });
}

export async function bindReceipt(db: DurableContext, cache: LocalState, eventId: string) {
  const { client, actor } = db;
  const ref = [actor.tenant, actor.campus, actor.resource, eventId];
  const index = key(actor, eventId);
  const { rows: [row] } = await client.query<ReceiptRow>(
    `SELECT * FROM interaction_receipts WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3 AND event_id=$4`, ref);
  if (row) {
    const owner = ownerOf(db, row);
    const event = domain.operations.recordClientInteraction.input.parse(
      db.open(sealLabel('interaction', owner, eventId), row.encrypted_event));
    const hash = digest(event);
    if (event.eventId !== eventId || hash !== row.request_digest.toString('hex') || catalogueKey(event) !== row.catalogue_key ||
        Date.parse(event.occurredAt) !== row.occurred_at.getTime()) throw new ServiceError('UNAVAILABLE');
    cache.entries.set(index, {
      owner, event, digest: hash,
      receipt: { eventId, status: 'ACCEPTED', acceptedAt: row.accepted_at.toISOString(), version: 1 },
    });
    return;
  }
  db.beforeCommit(async () => {
    const entry = cache.entries.get(index);
    if (!entry) return;
    const result = await client.query(
      `INSERT INTO interaction_receipts
         (tenant_id,campus_id,resource_id,event_id,actor_id,audience_role,grant_id,grant_version,shift_id,
          request_digest,accepted_at,occurred_at,encrypted_event,catalogue_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT DO NOTHING`,
      [...ref, ...ownerValues(entry.owner), Buffer.from(entry.digest, 'hex'), entry.receipt.acceptedAt,
        new Date(entry.event.occurredAt), db.seal(sealLabel('interaction', entry.owner, eventId), entry.event),
        catalogueKey(entry.event)]);
    if (result.rowCount !== 1) throw new ServiceError('NOT_FOUND');
  });
}

export async function sweep(db: DurableContext, now: number) {
  const result = await db.client.query(
    `WITH expired AS (
       SELECT export_id FROM report_exports WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3
        AND ((status='READY' AND expires_at <= $4) OR (status='CLAIMED' AND claim_expires_at <= $4))
       ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED
     ) UPDATE report_exports SET status='EXPIRED',version=version+1,updated_at=$4,
         object_ref=NULL,download_id=NULL,expires_at=NULL,claim_expires_at=NULL
       WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3 AND export_id IN (SELECT export_id FROM expired)`,
    [db.actor.tenant, db.actor.campus, db.actor.resource, new Date(now)]);
  return result.rowCount;
}
