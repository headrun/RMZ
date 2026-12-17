import { id, revision, type Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/workplace-services';
import { ServiceError, type DurableContext } from '@rmz/service-runtime';
import type { createAccess } from './access.ts';
import { towerReports } from './persistence.ts';
import type { Boundary, Result } from './routing.ts';

type Grant = Pick<Authority, 'resource' | 'grantId' | 'grantVersion'>;
type DirectoryGrant = Omit<Authority, 'sessionId' | 'permissions'>;
type Permission = typeof domain.operations.reportWorkplaceItem.permission |
  typeof domain.operations.listWorkplaceItems.permission;

export interface MatchingOptions {
  /** The desk's approved source is server configuration, never a caller-selected resource. */
  lostReportSource?: (actor: Authority, permission: Permission) => Boundary | undefined;
  employeeItemGrant?: (actor: Authority, principal: string, resource: string, permission: string) => DirectoryGrant | undefined;
}

interface Match {
  origin: Grant;
  desk: Grant;
}

export interface ItemReport {
  record: Result<'getWorkplaceItem'>;
  reporter: string;
  // Only new employee LOST filings carry a verified origin. Older reports,
  // visitors and staff cannot become matches by sharing a principal label.
  lostGrant?: Grant;
  matchRecipient?: string;
  employeeMatch?: Match;
  custody?: { principal: string; shift: string; grantId: string; grantVersion: number; role: string };
  recipient?: string;
}

export function grantRef({ resource, grantId, grantVersion }: Grant): Grant {
  return { resource, grantId, grantVersion };
}

function sameGrant(a: Grant, b: Grant) {
  return a.resource === b.resource && a.grantId === b.grantId && a.grantVersion === b.grantVersion;
}

export function employeeMatching(options: MatchingOptions, access: ReturnType<typeof createAccess>,
  db: DurableContext | undefined, reports: (source: Boundary) => ReadonlyMap<string, ItemReport> | undefined,
  businessKeys: Set<string>) {
  function grant(actor: Authority, principal: string, resource: string, permission: string) {
    const current = options.employeeItemGrant?.(actor, principal, resource, permission);
    if (current && current.tenant === actor.tenant && current.campus === actor.campus &&
      current.resource === resource && current.principal === principal && current.role === 'employee' &&
      !current.shiftId && id.safeParse(current.grantId).success && revision.safeParse(current.grantVersion).success &&
      !access.isRevoked(current)) return grantRef(current);
  }

  function resolve(actor: Authority, principal: string, origin: Grant) {
    const employee = grant(actor, principal, origin.resource, domain.operations.reportWorkplaceItem.permission);
    if (!employee || !sameGrant(employee, origin)) return;
    return grant(actor, principal, actor.resource, domain.operations.createItemClaim.permission);
  }

  function active(actor: Authority, report: ItemReport) {
    const match = report.employeeMatch;
    if (!match) return true; // Pre-existing trusted intake and visit-bound claims have their own checks.
    const principal = report.matchRecipient;
    if (!principal || (actor.role === 'employee' &&
      (actor.principal !== principal || !sameGrant(actor, match.desk)))) return false;
    const desk = resolve(actor, principal, match.origin);
    return !!desk && sameGrant(desk, match.desk);
  }

  function source(actor: Authority, permission: Permission) {
    if (actor.role !== 'reception' || !actor.shiftId || !actor.permissions.includes(permission)) return;
    const tower = options.lostReportSource?.(actor, permission);
    if (!tower || tower.tenant !== actor.tenant || tower.campus !== actor.campus ||
      !id.safeParse(tower.resource).success) return;
    const rows = db ? towerReports<ItemReport>(db, tower) : reports(tower);
    if (!rows) return;
    function candidate(lost: ItemReport) {
      const { reporter, lostGrant, record } = lost;
      if (!lostGrant || lostGrant.resource !== tower!.resource || record.kind !== 'LOST' ||
        record.state !== 'REPORTED' || reporter === actor.principal) return;
      const desk = resolve(actor, reporter, lostGrant);
      if (!desk) return;
      const key = JSON.stringify([actor.tenant, actor.campus, 'matchedLostReport', lostGrant.resource, record.id]);
      return { key, matchRecipient: reporter, employeeMatch: { origin: lostGrant, desk } };
    }
    return { rows, candidate, resource: tower.resource };
  }

  function select(actor: Authority, reportId: string) {
    const scope = source(actor, domain.operations.reportWorkplaceItem.permission);
    const lost = scope?.rows.get(reportId);
    const selected = lost && lost.record.id === reportId && scope?.candidate(lost);
    if (!selected) throw new ServiceError('FORBIDDEN');
    return selected;
  }

  function available(actor: Authority) {
    const scope = source(actor, domain.operations.listWorkplaceItems.permission);
    if (!scope || scope.resource === actor.resource) return [];
    const result: ItemReport['record'][] = [];
    for (const row of scope.rows.values()) {
      const candidate = scope.candidate(row);
      if (candidate && !businessKeys.has(candidate.key)) result.push(row.record);
    }
    return result;
  }
  return { active, select, available };
}
