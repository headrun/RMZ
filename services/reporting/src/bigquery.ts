import type { Input, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/reporting';
import { ServiceError } from '@rmz/service-runtime';
import type { Origin, Resource } from './scope.ts';
import { netBenefits, validateBenefits, type BenefitQuery, type BenefitView, type CachedBenefits } from './benefits.ts';

export type Selection = Input<'getScopedReport'>;
export type Report = Output<'getScopedReport'>;
type ReportAction = Exclude<keyof typeof domain.operations, 'recordClientInteraction' | 'getClientInteraction'>;

const roles = {
  TENANT_USAGE: 'tenant-admin', SECURITY_DAILY: 'supervisor', CONTENT_ENGAGEMENT: 'content',
  FINANCE_DAILY: 'finance', OUTLET_DAILY: 'outlet', ORGANISER_SALES: 'organiser',
} as const satisfies Record<Selection['type'], string>;

type Audience = Resource & { role: string };
export interface BigQueryAdapter {
  readOutletBenefits?(query: BenefitQuery): Promise<BenefitView | null>;
  // Map the enum to an approved view, bind partition and scope parameters, and enforce
  // the scan limit at submission. Return the scope read from the source row itself.
  read(query: Audience & Selection & { maximumBytesBilled: number; snapshotVersion?: number }):
    Promise<(Audience & { report: unknown; bytesProcessed: number }) | null>;
}

export interface ReportOptions {
  bigQuery?: BigQueryAdapter;
  maximumBytesBilled?: number;
  // Consult the active writer for the grant, duty, report permission and item ownership.
  canAccessReport?: (origin: Origin, selection: Selection, action: ReportAction) => Promise<boolean>;
}

export function reportReader(options: ReportOptions) {
  async function verify(origin: Origin, selection: Selection, action: ReportAction) {
    if (roles[selection.type] !== origin.role) throw new ServiceError('FORBIDDEN');
    const needsItem = selection.type === 'CONTENT_ENGAGEMENT' || selection.type === 'ORGANISER_SALES';
    if (needsItem !== (selection.itemId !== undefined)) throw new ServiceError('INVALID_INPUT');
    if (!options.canAccessReport) throw new ServiceError('UNAVAILABLE');
    let allowed;
    try {
      allowed = await options.canAccessReport({ ...origin }, { ...selection }, action);
    } catch {
      throw new ServiceError('UNAVAILABLE');
    }
    if (allowed !== true) throw new ServiceError('FORBIDDEN');
  }

  async function read(origin: Origin, selection: Selection, action: ReportAction, snapshotVersion?: number) {
    await verify(origin, selection, action);
    const { bigQuery, maximumBytesBilled } = options;
    if (!bigQuery || !maximumBytesBilled || maximumBytesBilled < 1 || !Number.isSafeInteger(maximumBytesBilled)) {
      throw new ServiceError('UNAVAILABLE');
    }
    const { tenant, campus, resource, role } = origin;
    let row;
    try {
      row = await bigQuery.read({ tenant, campus, resource, role, ...selection, maximumBytesBilled, snapshotVersion });
    } catch {
      throw new ServiceError('UNAVAILABLE');
    }
    await verify(origin, selection, action);
    if (!row) throw new ServiceError('UNAVAILABLE');
    if (row.tenant !== tenant || row.campus !== campus || row.resource !== resource || row.role !== role) {
      throw new ServiceError('FORBIDDEN');
    }
    if (!Number.isSafeInteger(row.bytesProcessed) || row.bytesProcessed < 0 || row.bytesProcessed > maximumBytesBilled) {
      throw new ServiceError('RATE_LIMITED');
    }
    const parsed = domain.operations.getScopedReport.output.safeParse(row.report);
    if (!parsed.success) throw new ServiceError('UNAVAILABLE');
    const { result, day, version } = parsed.data;
    if (result.type !== selection.type || day !== selection.day || version < 1 ||
        (result.type === 'CONTENT_ENGAGEMENT' && result.publicationId !== selection.itemId) ||
        (result.type === 'ORGANISER_SALES' && result.eventId !== selection.itemId)) {
      throw new ServiceError('UNAVAILABLE');
    }
    return parsed.data;
  }
  async function benefits(owner: Origin, report: Report, cached?: CachedBenefits) {
    const selection = { type: 'OUTLET_DAILY', day: report.day } as const;
    await verify(owner, selection, 'getOutletBenefits');
    if (report.freshness !== 'CURRENT' || report.result.type !== selection.type) throw new ServiceError('CONFLICT');
    const { maximumBytesBilled, bigQuery } = options;
    if (!maximumBytesBilled || !Number.isSafeInteger(maximumBytesBilled) || maximumBytesBilled < 1) {
      throw new ServiceError('UNAVAILABLE');
    }
    const query: BenefitQuery = {
      tenant: owner.tenant, campus: owner.campus, resource: owner.resource, role: 'outlet',
      day: report.day, snapshotVersion: report.version, asOf: report.asOf, maximumBytesBilled,
    };
    let result;
    if (cached) result = validateBenefits(query, await cached(owner, report));
    else {
      let view;
      try {
        view = await bigQuery?.readOutletBenefits?.({ ...query });
      } catch {
        throw new ServiceError('UNAVAILABLE');
      }
      if (!view) throw new ServiceError('UNAVAILABLE');
      result = netBenefits(query, view);
    }
    await verify(owner, selection, 'getOutletBenefits');
    return result;
  }
  return { verify, read, benefits };
}

// A single aggregate row keeps totals intact even when a sale spans multiple terms.
// The strict result schema permits only non-negative numbers, dates, opaque IDs and settlements.
export function csvFor({ day, result }: Report) {
  const columns = Object.entries(result).filter(([name]) => name !== 'type');
  const cells = columns.map(([, value]) => {
    if (Array.isArray(value)) return '"' + JSON.stringify(value).replaceAll('"', '""') + '"';
    return String(value ?? '');
  });
  return ['day', ...columns.map(([name]) => name)].join(',') + '\r\n' + [day, ...cells].join(',') + '\r\n';
}
