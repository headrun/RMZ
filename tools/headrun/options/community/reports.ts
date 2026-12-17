import { actions, release } from '../../client/interactions.ts';
import { isDeepStrictEqual } from 'node:util';
import { ServiceError } from '@rmz/service-runtime';
import { workerPermission } from '../../../../services/events/src/index.ts';
import { ownsEvent } from '../../../../services/events/src/pilot-report.ts';
import { netBenefits } from '../../../../services/reporting/src/benefits.ts';
import { exportSelection, latestSnapshot } from '../../../../services/reporting/src/pilot-report.ts';
import { businessDay, summary, type Owners } from './summaries.ts';
import { operations, type Authority, type OperationName } from '@rmz/contracts';
import {
  createPostgresService, workerPermissions, type BenefitComponent, type BenefitQuery,
  type BigQueryAdapter, type Report, type Selection,
} from '../../../../services/reporting/src/index.ts';
import { sameOrigin } from '../../../../services/reporting/src/scope.ts';
import type { CampusOptions, CampusPersistence, FixtureContext } from '../../runtime/types.ts';
import { atSite, dayMs, organiser, outlet, seedActor, seedVerifier, site } from './scope.ts';

type Audience = Pick<Authority, 'tenant' | 'campus' | 'role' | 'resource'>;
export type Sample = { audience: Audience; selection: Selection; report: Report };
export type Simulation = Pick<typeof import('./simulated.ts'), 'samples' | 'benefits'>;
type Reporting = CampusOptions['reporting'];

export const audiences = {
  TENANT_USAGE: { role: 'tenant-admin', resource: site.tenant },
  SECURITY_DAILY: { role: 'supervisor', resource: 'gate-a' },
  FINANCE_DAILY: { role: 'finance', resource: site.campus },
  CONTENT_ENGAGEMENT: { role: 'content', resource: site.tenant },
  OUTLET_DAILY: { role: 'outlet', resource: outlet },
  ORGANISER_SALES: { role: 'organiser', resource: organiser },
} as const satisfies Record<Selection['type'], Pick<Audience, 'role' | 'resource'>>;

function measured<T extends object>(data: T, maximumBytesBilled: number) {
  const bytesProcessed = Buffer.byteLength(JSON.stringify(data));
  return Number.isSafeInteger(maximumBytesBilled) && bytesProcessed <= maximumBytesBilled
    ? { ...structuredClone(data), bytesProcessed } : null;
}

function boundProjection(audience: Audience, report: Report, components?: BenefitComponent[]): BigQueryAdapter {
  const matches = (query: Audience) => atSite(query) && audience.resource === query.resource && audience.role === query.role;
  return {
    async read(query) {
      if (!matches(query) || query.type !== report.result.type || query.day !== report.day ||
        query.itemId !== (report.result.type === 'ORGANISER_SALES' ? report.result.eventId : undefined) ||
        query.snapshotVersion !== undefined && query.snapshotVersion !== report.version) return null;
      return measured({ ...audience, report }, query.maximumBytesBilled);
    },
    async readOutletBenefits(query) {
      if (!matches(query) || !components || report.result.type !== 'OUTLET_DAILY' ||
          query.snapshotVersion !== report.version || query.day !== report.day || query.asOf !== report.asOf) return null;
      return measured({ ...audience, day: report.day, version: report.version, asOf: report.asOf, components },
        query.maximumBytesBilled);
    },
  };
}

async function selectionFor(owners: Owners, actor: Authority, operation: OperationName,
  input: Record<string, unknown>): Promise<{ selection: Selection; activePin?: number }> {
  switch (operation) {
    case 'getScopedReport': return { selection: operations.getScopedReport.input.parse(input) };
    case 'requestReportExport': {
      const { type, day, itemId } = operations.requestReportExport.input.parse(input);
      return { selection: { type, day, ...(itemId && { itemId }) } };
    }
    case 'getOutletBenefits': {
      const { id, day } = operations.getOutletBenefits.input.parse(input);
      if (actor.resource !== id) throw new ServiceError('FORBIDDEN');
      return { selection: { type: 'OUTLET_DAILY', day } };
    }
    case 'getReportExport': case 'claimReportDownload': case 'downloadReportExport': {
      const { exportId } = operations[operation].input.parse(input);
      return exportSelection(owners.reporting.pool, actor, exportId);
    }
    default: throw new ServiceError('FORBIDDEN');
  }
}

const pilotActions = ['getScopedReport', 'requestReportExport', 'getReportExport',
  'claimReportDownload', 'downloadReportExport', 'getOutletBenefits'] as const;
const firstTransactionVersion = 1_000_000;

// In the host, owner reads are reconciled per request. The isolated SQL
// fixture can inject an explicit simulation for service-only tests.
const eventWorker = seedActor('events-worker', organiser, workerPermission);
export class PilotWarehouse implements BigQueryAdapter {
  readonly #context: FixtureContext;
  readonly #simulation?: Simulation;
  #events = new Set<string>();
  #owners?: Owners;
  constructor(context: FixtureContext, simulation?: Simulation) {
    this.#context = context;
    this.#simulation = simulation;
  }

  #rows: Sample[] = [];
  #process?: Reporting['wakeExport'];

  async wake(ref: Parameters<NonNullable<Reporting['wakeExport']>>[0]) {
    if (!atSite(ref) || !Object.values(audiences).some(row => row.resource === ref.resource) || !this.#process) {
      throw new Error('Pilot report worker unavailable');
    }
    await this.#process(ref);
  }

  ownsEvent(id: string) {
    return this.#events.has(id);
  }

  async ownsRatingEvent(id: string) {
    return this.#owners ? ownsEvent(this.#owners.events.pool, eventWorker, id) : this.ownsEvent(id);
  }

  // Scope and item ownership are independent of materialisation. A missing
  // business day should leave the tenant's other six usage reports readable.
  async permits(scope: Audience, selection: Selection) {
    if (this.#simulation) return !!this.#find(scope, selection, false);
    const audience = audiences[selection.type];
    if (!this.#owners || !atSite(scope) || audience.role !== scope.role || audience.resource !== scope.resource) return false;
    if (selection.type === 'CONTENT_ENGAGEMENT') return false;
    if (selection.type === 'ORGANISER_SALES') return !!selection.itemId && this.ownsRatingEvent(selection.itemId);
    return selection.itemId === undefined;
  }

  #find(scope: Audience, selection: Selection, matchDay = true) {
    if (!atSite(scope)) return;
    return this.#rows.find(row => row.audience.role === scope.role && row.audience.resource === scope.resource &&
      row.selection.type === selection.type && row.selection.itemId === selection.itemId &&
      (!matchDay || row.selection.day === selection.day));
  }

  async read(query: Parameters<BigQueryAdapter['read']>[0]) {
    const row = this.#find(query, query);
    if (!row || (query.snapshotVersion !== undefined && query.snapshotVersion !== row.report.version)) return null;
    return measured({ ...row.audience, report: row.report }, query.maximumBytesBilled);
  }

  async readOutletBenefits(query: BenefitQuery) {
    const row = this.#find(query, { type: 'OUTLET_DAILY', day: query.day });
    if (!row || row.report.version !== query.snapshotVersion || row.report.asOf !== query.asOf) return null;
    return measured({ ...row.audience, day: row.report.day, version: row.report.version, asOf: row.report.asOf,
      components: this.#simulation?.benefits ?? [] }, query.maximumBytesBilled);
  }

  // Two readers of the same report must not allocate the same next version.
  // Only the wait signal is shared. Every read uses its original request scope.
  readonly #refreshing = new Map<string, Promise<void>>();
  async #inSequence(key: string, read: () => Promise<void>) {
    const previous = this.#refreshing.get(key) ?? Promise.resolve();
    const result = previous.then(read);
    const done = result.then(() => undefined, () => undefined);
    this.#refreshing.set(key, done);
    try { await result; }
    finally {
      if (this.#refreshing.get(key) === done) this.#refreshing.delete(key);
    }
  }

  // Called after the gateway validates the request and before S13 takes its
  // repository lock. Export lookups recover the original selection from S13,
  // so even a direct claim or download rechecks the authoritative figures.
  async refresh(options: Reporting, actor: Authority, operation: OperationName, input: Record<string, unknown>) {
    const owners = this.#owners;
    const action = pilotActions.find(value => value === operation);
    const current = () => this.#context.current(actor) && this.#context.assigned(actor, operations[operation].permission);
    if (!owners || !action || !atSite(actor) || !actor.permissions.includes(operations[operation].permission) ||
        !current() || !this.#context.assigned(actor, operations.getScopedReport.permission)) {
      throw new ServiceError('FORBIDDEN');
    }
    const { selection, activePin } = await selectionFor(owners, actor, action, input);
    const { type, day } = selection;
    const audience = { ...site, ...audiences[type] };
    if (actor.role !== audience.role || actor.resource !== audience.resource) throw new ServiceError('FORBIDDEN');
    if ((type === 'ORGANISER_SALES' || type === 'CONTENT_ENGAGEMENT') !== !!selection.itemId) {
      throw new ServiceError('INVALID_INPUT');
    }
    if (type === 'CONTENT_ENGAGEMENT') throw new ServiceError('UNAVAILABLE');
    if (!await options.canAccessReport?.(actor, selection, action)) throw new ServiceError('FORBIDDEN');
    const key = JSON.stringify([actor.tenant, actor.campus, actor.resource, actor.role, type, day, selection.itemId]);
    return this.#inSequence(key, async () => {
      if (!current() || !await options.canAccessReport?.(actor, selection, action)) throw new ServiceError('FORBIDDEN');
      const now = Date.now();
      const days = type === 'TENANT_USAGE' ? 7 : type === 'SECURITY_DAILY' ? 1 : 31;
      if (day > businessDay(now) || day < businessDay(now - (days - 1) * dayMs)) throw new ServiceError('NOT_FOUND');
      const prior = await latestSnapshot(owners.reporting.pool, actor, selection);
      const { result, components } = await summary(this.#context, owners, actor, selection);
      if (!current()) throw new ServiceError('FORBIDDEN');
      const previous = prior?.report;
      // S13 also checks the pinned digest on claim and download. Avoid showing
      // a stale READY status or returning a superseded claim ID on status reads.
      function verifyStatus(version: number) {
        if (action === 'getReportExport' && activePin !== undefined && activePin !== version) {
          throw new ServiceError('EXPIRED');
        }
      }
      const budget = options.maximumBytesBilled!;
      // Original demonstration snapshots used hour numbers. Never accept one
      // as transactional evidence, even if a zero-filled result happens to match.
      if (previous && previous.version >= firstTransactionVersion && previous.freshness === 'CURRENT' &&
          now >= Date.parse(previous.asOf) && now - Date.parse(previous.asOf) < options.maxSnapshotAgeMs &&
          isDeepStrictEqual(result, previous.result)) {
        if (!components) return verifyStatus(previous.version);
        const query: BenefitQuery = { ...site, resource: outlet, role: 'outlet', day, snapshotVersion: previous.version,
          asOf: previous.asOf, maximumBytesBilled: budget };
        const view = await boundProjection(audience, previous, components).readOutletBenefits!(query);
        if (view && isDeepStrictEqual(prior.benefits, netBenefits(query, view))) return verifyStatus(previous.version);
      }
      const report: Report = { day, asOf: new Date().toISOString(), freshness: 'CURRENT', result,
        version: Math.max(firstTransactionVersion, (previous?.version ?? 0) + 1) };
      const worker = seedActor('reporting-worker', actor.resource, workerPermissions.snapshot);
      const verifyWorker = seedVerifier(worker);
      const service = createPostgresService({ ...options, bigQuery: boundProjection(audience, report, components) }, {
        ...owners.reporting,
        verify: (subject, permission) => current() && (verifyWorker(subject, permission) ||
          isDeepStrictEqual(actor, subject) && this.#context.assigned(subject, permission)),
      });
      await service.refreshSnapshot(worker, actor, selection);
      if (!current()) throw new ServiceError('FORBIDDEN');
      verifyStatus(report.version);
    });
  }

  async seed(options: Reporting, storage: Pick<CampusPersistence, 'reporting'> & Partial<Owners>, now: number,
    publicationId: string, events: readonly string[]) {
    const { reporting: persistence } = storage;
    this.#events = new Set(events);
    if (this.#simulation) this.#rows = this.#simulation.samples(now, publicationId, events);
    else {
      const { bookings, events, mobility, 'content-and-community': content,
        'payments-and-finance': finance, 'visitors-and-parcels': visits } = storage;
      if (!bookings || !events || !mobility || !content || !finance || !visits) throw new ServiceError('UNAVAILABLE');
      this.#owners = { reporting: persistence, bookings, events, mobility,
        'content-and-community': content, 'payments-and-finance': finance, 'visitors-and-parcels': visits };
    }
    for (const { audience: { role, resource }, selection } of this.#rows) {
      const reader = seedActor(role, resource, operations.getScopedReport.permission,
        ...(role === 'outlet' ? [operations.getOutletBenefits.permission] : []));
      const worker = seedActor('reporting-worker', resource, workerPermissions.snapshot);
      const service = createPostgresService({
        ...options,
        canAccessReport: async (origin, request, action) => sameOrigin(reader, origin) &&
          reader.permissions.includes(operations[action].permission) && !!this.#find(origin, request),
      }, { ...persistence, verify: seedVerifier(reader, worker) });
      await service.refreshSnapshot(worker, reader, selection);
    }
    // Run only against the requester's pinned local aggregate after the queue
    // transaction commits. The worker cannot query users, claim or download.
    this.#process = async ref => {
      const worker = seedActor('reporting-worker', ref.resource, workerPermissions.process);
      const service = createPostgresService(options, { ...persistence, verify: seedVerifier(worker) });
      await service.run(worker, workerPermissions.process, instance => instance.processExport(ref));
    };
  }
}

export function reportingOptions({ assigned }: FixtureContext, source: PilotWarehouse): Reporting {
  return {
    bigQuery: source,
    maximumBytesBilled: 16 * 1024,
    maxSnapshotAgeMs: 7 * dayMs,
    wakeExport: ref => source.wake(ref),
    canAccessReport: async (actor, selection, action) => {
      if (!assigned(actor, operations[action].permission) || !assigned(actor, operations.getScopedReport.permission) ||
        !await source.permits(actor, selection)) return false;
      if (action === 'getScopedReport') return true;
      if (action === 'getOutletBenefits') return selection.type === 'OUTLET_DAILY';
      return ['requestReportExport', 'getReportExport', 'claimReportDownload', 'downloadReportExport']
        .every(operation => assigned(actor, 'reporting.' + operation));
    },
    // The hosted pilot has no approved purpose. Only the disposable, synthetic
    // cohort can exercise this catalogue, with no membership or real contacts.
    permitsInteraction: permitsSyntheticInteraction,
  };
}

export const permitsSyntheticInteraction: NonNullable<Reporting['permitsInteraction']> = async (owner, event) => {
  if (process.env.NODE_ENV !== 'test' || process.env.RMZ_E2E_FIXTURES !== '1' ||
    process.env.RMZ_SYNTHETIC_ANALYTICS !== '1' || !atSite(owner) || event.release !== release ||
    event.itemId !== undefined || event.durationMs !== undefined || !Object.hasOwn(actions, event.client) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(event.eventId)) return false;
  const roles: Record<string, string[]> = { customer: ['employee'], security: ['guard'], 'parking-valet': ['parking', 'valet'],
    'delivery-runner': ['runner'], facilities: ['facilities'], 'front-office': ['reception', 'lobby-manager'],
    admin: ['site-admin', 'supervisor', 'finance', 'content'], tenant: ['tenant-admin'],
    partner: ['outlet', 'organiser'], visitor: ['visitor'] };
  const principal = ['site-admin', 'tenant-admin'].includes(owner.role) ? 'pilot-administrator' : 'pilot-' + owner.role;
  if (owner.principal !== principal || !roles[event.client]?.includes(owner.role)) return false;
  return event.catalogueId === 'workspace.view' ? event.outcome === 'VIEWED' :
    event.outcome === 'SUCCEEDED' && actions[event.client].some(key => event.catalogueId === 'action.' + key);
};
