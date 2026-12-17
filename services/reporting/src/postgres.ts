import { authority, type Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/reporting';
import {
  definePostgresService, ServiceError, type DurableContext, type GatewayCall, type PersistenceOptions,
} from '@rmz/service-runtime';
import type { Delivery, ReceiptWindow, Sink } from './analytics.ts';
import { reportReader, type BigQueryAdapter, type Report, type Selection } from './bigquery.ts';
import type { Benefits } from './benefits.ts';
import { checkpoint, consume, type OwnsEvent } from './projections.ts';
import { contentProof, type ProjectionTarget, type ReadContentOperation } from './repairs.ts';
import { digest, key, originOf, sameOrigin, type Origin, type Resource } from './scope.ts';
import { createService, type LocalState, type ReportingOptions } from './service.ts';
import { bindJob, bindReceipt, sweep } from './storage.ts';

export const workerPermissions = {
  snapshot: 'reporting.refreshSnapshot',
  process: 'reporting.processExport',
  expire: 'reporting.sweepExpiredExports',
  publish: 'reporting.readPublication',
  reconcile: 'reporting.reconcileInteractions',
  consume: 'reporting.consumeEvent',
  repair: 'reporting.reconcileProjection',
} as const;

export interface PostgresOptions extends ReportingOptions {
  maxSnapshotAgeMs: number;
  ownsEvent?: OwnsEvent;
  readContentOperation?: ReadContentOperation;
  /** Wake a separately authorised worker after commit. A subsequent status
   * read may safely wake it again if the process stopped after queueing. */
  wakeExport?: (ref: Resource & { exportId: string }) => Promise<void>;
}

function worker(db: DurableContext, permission: string, scope: Resource = db.actor) {
  const actor = db.actor;
  if (actor.role !== 'reporting-worker' || !actor.permissions.includes(permission) ||
      scope.tenant !== actor.tenant || scope.campus !== actor.campus || scope.resource !== actor.resource) {
    throw new ServiceError('FORBIDDEN');
  }
}

function snapshots(db: DurableContext, options: PostgresOptions): BigQueryAdapter {
  const { tenant, campus, resource } = db.actor;
  const now = options.now ?? Date.now;
  return {
    async read({ role, type, day, itemId }) {
      const { rows: [row] } = await db.client.query<{
        version: string; as_of: Date; source_as_of: string; freshness: Report['freshness']; metrics: Report['result'];
      }>(
        `SELECT version,as_of,source_as_of,metrics,
          CASE WHEN EXISTS (SELECT 1 FROM reporting_projection_health h
            WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3 AND
              (blocked OR h.proof_generation > report_snapshots.proof_generation))
          THEN 'GAP' ELSE freshness END AS freshness FROM report_snapshots
         WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3 AND audience_role=$4
         AND report_type=$5 AND business_day=$6 AND item_key=$7 ORDER BY version DESC LIMIT 1`,
        [tenant, campus, resource, role, type, day, itemId ?? '']);
      if (!row) return null;
      const age = now() - row.as_of.getTime();
      if (age < 0) throw new ServiceError('UNAVAILABLE');
      const stale = row.freshness === 'CURRENT' && age >= options.maxSnapshotAgeMs;
      return {
        tenant, campus, resource, role, bytesProcessed: 0,
        report: { day, asOf: row.source_as_of, version: Number(row.version),
          freshness: stale ? 'DELAYED' : row.freshness, result: row.metrics },
      };
    },
  };
}

async function generation(db: DurableContext) {
  const { tenant, campus, resource } = db.actor;
  const result = await db.client.query<{ proof_generation: string }>(
    'SELECT proof_generation FROM reporting_projection_health WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3',
    [tenant, campus, resource]);
  return result.rows[0]?.proof_generation ?? '0';
}

async function appendSnapshot(
  db: DurableContext, owner: Origin, selection: Selection, report: Report, proofGeneration: string, benefits?: Benefits,
) {
  const { tenant, campus, resource, role } = owner;
  const fields = [tenant, campus, resource, role, selection.type, selection.day, selection.itemId ?? '',
    report.version, report.asOf, report.freshness, report.result, benefits ?? null, proofGeneration];
  const saved = await db.client.query(
    `INSERT INTO report_snapshots
       (tenant_id,campus_id,resource_id,audience_role,report_type,business_day,item_key,version,
        as_of,freshness,metrics,source_as_of,outlet_benefits,proof_generation)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::text::timestamptz,$10,$11,$9,$12,$13)
     ON CONFLICT DO NOTHING`, fields);
  if (!saved.rowCount) {
    const duplicate = await db.client.query(
      `SELECT 1 FROM report_snapshots WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3
       AND audience_role=$4 AND report_type=$5 AND business_day=$6 AND item_key=$7
       AND version=$8 AND source_as_of=$9 AND freshness=$10 AND metrics=$11::jsonb
       AND outlet_benefits IS NOT DISTINCT FROM $12::jsonb AND proof_generation=$13`, fields);
    if (!duplicate.rowCount) throw new ServiceError('CONFLICT');
  }
}

function transaction(db: DurableContext, options: PostgresOptions) {
  const now = options.now ?? Date.now;
  const cache: LocalState = {
    jobs: new Map(), entries: new Map(),
    async readBenefits(owner, snapshot) {
      const { rows: [row] } = await db.client.query<{outlet_benefits: unknown}>(
        `SELECT outlet_benefits FROM report_snapshots WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3
         AND audience_role='outlet' AND report_type='OUTLET_DAILY' AND business_day=$4 AND item_key=''
         AND version=$5 AND source_as_of=$6 AND freshness='CURRENT'`,
        [owner.tenant, owner.campus, owner.resource, snapshot.day, snapshot.version, snapshot.asOf]);
      return row?.outlet_benefits;
    },
  };
  // Serve only materialised aggregates. Never run a warehouse query while holding the SQL lock.
  const localOptions = { ...options, bigQuery: snapshots(db, options) };
  const service = createService(localOptions, cache);
  const reader = reportReader(localOptions);
  async function load(call: GatewayCall) {
    if (!call.authority || !sameOrigin(call.authority, db.actor)) throw new ServiceError('FORBIDDEN');
    const { eventId, exportId } = call.input;
    if (typeof eventId === 'string') await bindReceipt(db, cache, eventId);
    if (typeof exportId === 'string') await bindJob(db, cache, exportId, now);
  }
  async function verifyClaim(exportId: string, action: 'claimReportDownload' | 'downloadReportExport') {
    const job = cache.jobs.get(key(db.actor, exportId));
    if (!job) throw new ServiceError('NOT_FOUND');
    const { state } = job.status;
    if (!('expiresAt' in state) || now() >= Date.parse(state.expiresAt)) return;
    const current = await reader.read(job.owner, job.selection, action);
    if (current.freshness !== 'CURRENT' || digest(current) !== job.pinnedDigest) throw new ServiceError('EXPIRED');
  }

  return {
    async dispatch(call: GatewayCall) {
      await load(call);
      if (call.operation === 'claimReportDownload' || call.operation === 'downloadReportExport') {
        await verifyClaim(String(call.input.exportId), call.operation);
      }
      const result = await service.dispatch(call);
      if (options.wakeExport && (call.operation === 'requestReportExport' || call.operation === 'getReportExport')) {
        const { tenant, campus, resource } = db.actor;
        const { exportId, state } = domain.operations.getReportExport.output.parse(result);
        const wake = options.wakeExport;
        if (state.status === 'QUEUED') db.afterCommit(() => wake({ tenant, campus, resource, exportId }));
      }
      return result;
    },
    async verifyReplay(call: GatewayCall, outcome: unknown) {
      await load(call);
      if (call.operation === 'recordClientInteraction') {
        await service.readPublication(db.actor, String(call.input.eventId));
        return;
      }
      const id = String(call.input.exportId);
      const job = cache.jobs.get(key(db.actor, id));
      if (!job) throw new ServiceError('NOT_FOUND');
      if (call.operation === 'claimReportDownload') {
        const claim = domain.operations.claimReportDownload.output.parse(outcome);
        const { state } = job.status;
        if (state.status !== 'CLAIMED' || state.downloadId !== claim.downloadId || now() >= Date.parse(state.expiresAt)) {
          throw new ServiceError('EXPIRED');
        }
        await verifyClaim(id, call.operation);
      } else {
        await reader.verify(job.owner, job.selection, 'requestReportExport');
      }
    },
    async processExport(ref: Resource & { exportId: string }) {
      worker(db, workerPermissions.process, ref);
      await bindJob(db, cache, ref.exportId, now);
      await service.processExport(ref);
    },
    async sweepExpiredExports() {
      worker(db, workerPermissions.expire);
      return sweep(db, now());
    },
    async readPublication(scope: Resource, eventId: string) {
      worker(db, workerPermissions.publish, scope);
      await bindReceipt(db, cache, eventId);
      return service.readPublication(scope, eventId);
    },
    async reconcileInteractions(scope: Resource, sink: Sink, window: ReceiptWindow, receipts: readonly Delivery[]) {
      worker(db, workerPermissions.reconcile, scope);
      return checkpoint(db, sink, window, receipts);
    },
    async consumeEvent(value: unknown) {
      worker(db, workerPermissions.consume);
      return consume(db, value, options.ownsEvent);
    },
  };
}

export function createPostgresService(options: PostgresOptions, persistence: PersistenceOptions) {
  if (!Number.isSafeInteger(options.maxSnapshotAgeMs) || options.maxSnapshotAgeMs <= 0) {
    throw new TypeError('A positive reporting freshness limit is required');
  }
  const durable = definePostgresService(domain, persistence, db => transaction(db, options), {
    checkReplay: (service, call, outcome) => service.verifyReplay(call, outcome),
    keepRefusal: (call, code) => call.operation === 'claimReportDownload' && code === 'EXPIRED',
  });
  return {
    ...durable,
    async reconcileProjection(
      actor: Authority, target: ProjectionTarget, refs: Parameters<typeof contentProof>[1],
    ) {
      const proof = contentProof(target, refs);
      const permission = workerPermissions.repair;
      const scope = await durable.run(actor, permission, async (_, db) => {
        worker(db, permission);
        await proof.validateTarget(db);
        const { tenant, campus, resource } = db.actor;
        return { tenant, campus, resource };
      });
      if (!await proof.verify(scope, options.readContentOperation)) return 'GAP';
      return durable.run(actor, permission, async (_, db) => {
        worker(db, permission, scope);
        await proof.commit(db);
        return 'APPLIED';
      });
    },
    async refreshSnapshot(actor: Authority, requester: Authority, input: Selection) {
      const parsed = authority.safeParse(requester);
      if (!parsed.success) throw new ServiceError('FORBIDDEN');
      const principal = parsed.data;
      const owner = originOf(principal);
      const selection = domain.operations.getScopedReport.input.parse(input);
      const reader = reportReader(options);
      const permission = workerPermissions.snapshot;
      async function requireRequester(action: string) {
        let active;
        try {
          active = principal.permissions.includes(action) && await persistence.verify(structuredClone(principal), action);
        } catch {
          throw new ServiceError('UNAVAILABLE');
        }
        if (active !== true) throw new ServiceError('FORBIDDEN');
      }
      // The approved reader checks the originating grant on both sides of BigQuery I/O.
      // Worker permission and resource scope are checked separately at each transaction.
      const proofGeneration = await durable.run(actor, permission, (_, db) => {
        worker(db, permission, owner);
        return generation(db);
      });
      await requireRequester(domain.operations.getScopedReport.permission);
      const report = await reader.read(owner, selection, 'getScopedReport');
      const benefitPermission = domain.operations.getOutletBenefits.permission;
      let benefits: Benefits | undefined;
      if (report.result.type === 'OUTLET_DAILY' && report.freshness === 'CURRENT'
          && options.bigQuery?.readOutletBenefits && principal.permissions.includes(benefitPermission)) {
        await requireRequester(benefitPermission);
        benefits = await reader.benefits(owner, report);
      }
      return durable.run(actor, permission, async (_, db) => {
        worker(db, permission, owner);
        if (proofGeneration !== await generation(db)) throw new ServiceError('VERSION_CONFLICT');
        await requireRequester(domain.operations.getScopedReport.permission);
        await reader.verify(owner, selection, 'getScopedReport');
        const now = options.now ?? Date.now;
        if (Date.parse(report.asOf) > now()) throw new ServiceError('INVALID_INPUT');
        const gaps = await db.client.query(
          "SELECT 1 FROM reporting_projections WHERE state <> 'APPLIED' LIMIT 1");
        if (gaps.rowCount) report.freshness = 'GAP';
        if (benefits) {
          await requireRequester(benefitPermission);
          await reader.verify(owner, selection, 'getOutletBenefits');
        }
        await appendSnapshot(db, owner, selection, report, proofGeneration, report.freshness === 'CURRENT' ? benefits : undefined);
        return report.version;
      });
    },
  };
}
