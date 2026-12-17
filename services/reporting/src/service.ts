import { randomUUID } from 'node:crypto';
import type { Authority, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/reporting';
import { defineService, ServiceError } from '@rmz/service-runtime';
import { analytics, type AnalyticsOptions, type Entry } from './analytics.ts';
import { csvFor, reportReader, type ReportOptions, type Selection } from './bigquery.ts';
import type { CachedBenefits } from './benefits.ts';
import { digest, key, originOf, sameOrigin, type Origin, type Resource } from './scope.ts';

export type { BigQueryAdapter, Selection, Report } from './bigquery.ts';
export type { CatalogueEntry, Delivery, Publication, ReceiptWindow } from './analytics.ts';
export interface ReportingOptions extends ReportOptions, AnalyticsOptions {
  now?: () => number;
}

type Status = Output<'getReportExport'>;
export interface Job {
  owner: Origin;
  selection: Selection;
  pinnedDigest: string;
  status: Status;
  csv?: string;
}

const fileLifetimeMs = 15 * 60_000;
const claimLifetimeMs = 2 * 60_000;

function advance(job: Job, state: Status['state']) {
  job.status = { ...job.status, version: job.status.version + 1, state };
  if (state.status !== 'READY' && state.status !== 'CLAIMED') delete job.csv;
}

function expire(job: Job, at: number) {
  const { state } = job.status;
  if ('expiresAt' in state && Date.parse(state.expiresAt) <= at) advance(job, { status: 'EXPIRED' });
}

export interface LocalState {
  readBenefits?: CachedBenefits;
  jobs: Map<string, Job>;
  entries: Map<string, Entry>;
}

export function createService(options: ReportingOptions = {}, state?: LocalState) {
  const now = options.now ?? Date.now;
  const reports = reportReader(options);
  const interactions = analytics(options, now, state?.entries);
  const jobs = state?.jobs ?? new Map<string, Job>();

  function ownedExport(actor: Authority, exportId: string) {
    const job = jobs.get(key(actor, exportId));
    if (!job || !sameOrigin(actor, job.owner)) throw new ServiceError('NOT_FOUND');
    return job;
  }

  // Server-only worker entry point. Claim synchronously before crossing the adapter
  // boundary. The scoped reader revalidates the originating grant before and after I/O.
  async function processExport(ref: Resource & { exportId: string }) {
    const job = jobs.get(key(ref, ref.exportId));
    if (!job) throw new ServiceError('NOT_FOUND');
    if (job.status.state.status !== 'QUEUED') return;
    advance(job, { status: 'RUNNING' });
    try {
      const report = await reports.read(job.owner, job.selection, 'requestReportExport', job.status.snapshotVersion);
      if (report.freshness !== 'CURRENT' || digest(report) !== job.pinnedDigest) {
        advance(job, { status: 'FAILED', reason: 'SOURCE_GAP' });
        return;
      }
      const csv = csvFor(report);
      if (Buffer.byteLength(csv) > 1_048_576) throw new ServiceError('RATE_LIMITED');
      job.csv = csv;
      advance(job, { status: 'READY', expiresAt: new Date(now() + fileLifetimeMs).toISOString() });
    } catch (error) {
      if (error instanceof ServiceError && error.code === 'FORBIDDEN') {
        advance(job, { status: 'EXPIRED' });
      } else {
        const limit = error instanceof ServiceError && error.code === 'RATE_LIMITED';
        advance(job, { status: 'FAILED', reason: limit ? 'LIMIT' : 'UNAVAILABLE' });
      }
    }
  }

  function sweepExpiredExports() {
    const at = now();
    for (const job of jobs.values()) expire(job, at);
  }

  const service = defineService(domain, {
    async getOutletBenefits({ id, day, snapshotVersion }, { authority }) {
      if (authority.role !== 'outlet' || authority.resource !== id) throw new ServiceError('FORBIDDEN');
      const owner = originOf(authority);
      const report = await reports.read(owner, { type: 'OUTLET_DAILY', day }, 'getOutletBenefits');
      if (report.version !== snapshotVersion) throw new ServiceError('VERSION_CONFLICT');
      return reports.benefits(owner, report, state?.readBenefits);
    },
    getScopedReport(input, { authority }) {
      return reports.read(originOf(authority), input, 'getScopedReport');
    },

    async requestReportExport({ exportId, snapshotVersion, ...selection }, { authority }) {
      const owner = originOf(authority);
      const report = await reports.read(owner, selection, 'requestReportExport');
      if (report.version !== snapshotVersion) throw new ServiceError('VERSION_CONFLICT');
      if (report.freshness !== 'CURRENT') throw new ServiceError('CONFLICT');
      // No await between business-key check and insertion. A new command key
      // cannot overwrite another request, including one still in progress.
      const id = key(owner, exportId);
      const prior = jobs.get(id);
      if (prior) throw new ServiceError(sameOrigin(owner, prior.owner) ? 'CONFLICT' : 'NOT_FOUND');
      const status: Output<'requestReportExport'> = {
        exportId, snapshotVersion, version: 1, state: { status: 'QUEUED' },
      };
      jobs.set(id, { owner, selection, pinnedDigest: digest(report), status });
      return status;
    },

    async getReportExport({ exportId }, { authority }) {
      const job = ownedExport(authority, exportId);
      await reports.verify(job.owner, job.selection, 'getReportExport');
      expire(job, now());
      return job.status;
    },

    async claimReportDownload({ exportId, expectedVersion }, { authority }) {
      const job = ownedExport(authority, exportId);
      await reports.verify(job.owner, job.selection, 'claimReportDownload');
      const at = now();
      expire(job, at);
      const { state, version } = job.status;
      if (state.status === 'EXPIRED' || state.status === 'ACCESSED') throw new ServiceError('EXPIRED');
      if (version !== expectedVersion) throw new ServiceError('VERSION_CONFLICT');
      if (state.status !== 'READY') throw new ServiceError('CONFLICT');
      const expiresAt = new Date(Math.min(Date.parse(state.expiresAt), at + claimLifetimeMs)).toISOString();
      const downloadId = randomUUID();
      advance(job, { status: 'CLAIMED', downloadId, expiresAt });
      return { exportId, downloadId, expiresAt, version: job.status.version };
    },

    async downloadReportExport({ exportId, downloadId }, { authority }) {
      const job = ownedExport(authority, exportId);
      await reports.verify(job.owner, job.selection, 'downloadReportExport');
      const at = now();
      expire(job, at);
      const { state } = job.status;
      if (state.status === 'EXPIRED' || state.status === 'ACCESSED') throw new ServiceError('EXPIRED');
      if (state.status !== 'CLAIMED' || state.downloadId !== downloadId) throw new ServiceError('NOT_FOUND');
      const csv = job.csv;
      if (!csv) throw new ServiceError('UNAVAILABLE');
      // Consume before returning bytes. A lost response is recovered by status lookup.
      advance(job, { status: 'ACCESSED', accessedAt: new Date(at).toISOString() });
      return { exportId, version: job.status.version, contentType: 'text/csv', csv };
    },

    recordClientInteraction: interactions.recordClientInteraction,
    getClientInteraction: interactions.getClientInteraction,
  });
  return {
    ...service, processExport, sweepExpiredExports,
    readPublication: interactions.readPublication, reconcileInteractions: interactions.reconcileInteractions,
  };
}
