import { operations, type Authority, type Input, type OperationName, type Output } from '@rmz/contracts';
import type { Command, MutationName } from '@rmz/query-hooks';

export type Batch = Output<'importEmployees'>;
export type Issue = Output<'getEmployeeImport'>['rows'][number];
export type ImportSource = Input<'importEmployees'>['source'];
export type Employee = Extract<ImportSource, { kind: 'INDIVIDUAL' }>['employee'];
export type Parking = Output<'getParkingAvailability'>;
export type Departure = Output<'getEmployeeDeparture'>;
export type Report = Output<'getScopedReport'>;
export type Person = Pick<Input<'offboardEmployee'>, 'id' | 'expectedVersion'> & {
  label: string;
  principal?: string;
  codeEligible?: boolean;
  vehicleId?: string;
};
export type Voucher = Omit<Input<'issueVoucher'>, 'issuanceId' | 'beneficiaryId'> & { label: string; recurrence: string; beneficiaryId?: string; issuanceId?: string };
export interface Assignment {
  tenant: string;
  campus: string;
  resource: string;
  company: string;
  location: string;
  team: string;
  people: readonly Person[];
  approvedDomain?: 'headrun.com';
  vouchers: readonly Voucher[];
  asOfDay: string;
  importRef?: string;
  // Optional presentation hints from a verified host, never permission sources.
  pilot?: {
    locations: readonly { id: string; label: string }[];
    vehicles: readonly string[];
  };
}

type BaseWrite = 'importEmployees' | 'resolveImportRow' | 'confirmEmployeeImport'
  | 'offboardEmployee' | 'setParkingAllocation' | 'issueVoucher' | 'approveVisitMember'
  | 'revokeVisitMember' | 'createServiceRequest';
type BaseRead = 'getEmployeeImport' | 'getEmployeeDeparture' | 'getIdentityOperation'
  | 'getFinanceOperation' | 'getMobilityOperation' | 'getScopedReport' | 'getParkingAvailability'
  | 'listExpectedVisitors' | 'getServiceRequest';
type ExtraWrite = 'assignParkingBay' | 'openHelpCase' | 'replyToHelpCase' | 'submitRating'
  | 'requestReportExport' | 'claimReportDownload';
type ExtraRead = 'listParkingBays' | 'getVisitorOperationStatus' | 'listServiceRequests' | 'getWorkplaceOperation'
  | 'getHelpHistory' | 'listHelpCases' | 'getContentOperation' | 'listActiveOffers' | 'getPublication'
  | 'getReportExport' | 'downloadReportExport';
export type Write = BaseWrite | ExtraWrite;
export type Read = BaseRead | ExtraRead;
type Commands<W extends Write, R extends Read> = {
  [K in W]: (command: Command<K>) => Promise<Output<K>>;
} & {
  [K in R]: (input: Input<K>) => Promise<Output<K>>;
};
export type Actions = Commands<BaseWrite, BaseRead>;
export type Additional = Commands<ExtraWrite, ExtraRead>;
export type Access = (operation: OperationName) => boolean;
export type Portal = {
  assignment: Assignment;
  actions: Actions;
  additional?: Additional;
  can: Access;
  sample?: () => ImportSource;
  roster?: { state: 'ready' | 'loading' | 'error'; refresh: () => void };
};
export type Grant = { authority: Authority; mfaVerified: boolean; level: number };

export function matchesAssignment(grant: Grant, assignment: Assignment) {
  const { authority: a } = grant;
  return grant.mfaVerified && grant.level === 3 && a.role === 'tenant-admin'
    && a.tenant === assignment.tenant && a.campus === assignment.campus
    && a.resource === assignment.resource && !!a.resource && !!a.tenant && !!a.campus
    && a.permissions.includes(operations.getIdentitySession.permission);
}

export const localTime = (iso: string) =>
  new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST';
export const count = (n: number) => n.toLocaleString('en-IN');

export function command<K extends MutationName>(input: Input<K>): Command<K> {
  return { input, idempotencyKey: crypto.randomUUID() };
}

// A changed cursor snapshot could join two different revisions of employee data.
export async function collectIssues(batch: Batch, read: Actions['getEmployeeImport']) {
  const trouble: Issue[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();
  if (batch.issues === 0) return trouble;
  do {
    const page = await read({ id: batch.importId, limit: 100, cursor });
    if (page.version !== batch.version || page.importId !== batch.importId
        || page.state !== 'REVIEW' || page.issues !== batch.issues) throw new RefreshRequired();
    trouble.push(...page.rows.filter(row => !!row.issue && !row.skipped));
    cursor = page.nextCursor;
    if (cursor) {
      if (seen.has(cursor) || seen.size >= 4000) throw new RefreshRequired();
      seen.add(cursor);
    }
  } while (cursor && trouble.length < batch.issues);
  if (trouble.length !== batch.issues || new Set(trouble.map(row => row.rowId)).size !== trouble.length) {
    throw new RefreshRequired();
  }
  return trouble;
}

export class RefreshRequired extends Error {}

// CSV framing only. The shared contract bounds cells and the writer decides which rows qualify.
export function sheet(text: string): ImportSource {
  const rows: string[][] = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let closed = false;
  const invalid = () => new Error('Use the three-column CSV template with up to 4,000 data rows.');
  const csv = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  for (let i = 0; i <= csv.length; i++) {
    const token = csv[i] ?? '\n';
    if (quoted) {
      if (token !== '"') cell += token;
      else if (csv[i + 1] === '"') { cell += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (token === ',' || token === '\n') {
      cells.push(cell.trim());
      closed = false;
      cell = '';
      if (token === '\n') {
        if (cells.length !== 1 || cells[0]) {
          if (cells.length !== 3 || rows.length > 4000) throw invalid();
          rows.push(cells);
        }
        cells = [];
      }
    } else if (closed) throw invalid();
    else if (token === '"') {
      if (cell) throw invalid();
      quoted = true;
    } else cell += token;
  }
  if (quoted || rows.shift()?.join(',') !== 'employeeNumber,name,workEmail' || !rows.length) throw invalid();
  const source = { kind: 'BULK', rows: rows.map(([employeeNumber, name, workEmail]) =>
    ({ employeeNumber, name, workEmail })) } as const;
  if (!operations.importEmployees.input.safeParse({ batchRef: 'check', source }).success) throw invalid();
  return source;
}

export function reportDays(last: string) {
  const end = Date.parse(last + 'T00:00:00Z');
  return Array.from({ length: 7 }, (_, i) => new Date(end - i * 86400000).toISOString().slice(0, 10));
}
