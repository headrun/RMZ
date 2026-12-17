'use client';

import { useState } from 'react';
import { operations, type Output } from '@rmz/contracts';
import { Workspace } from './workspace';
import { RefreshRequired, type Assignment, type Batch, type Departure, type ImportSource,
  type Issue, type Parking, type Portal } from './model';

const moment = '2026-12-16T04:00:00Z';

export function sampleRoster(): ImportSource {
  return {
    kind: 'BULK',
    rows: Array.from({ length: 4000 }, (_, i) => ({
      employeeNumber: 'SYN-' + (i + 1), name: 'Sample ' + (i + 1),
      workEmail: i % 337 === 0 ? '' : 'member' + (i + 1) + '@example.invalid',
    })),
  };
}

// This fixture is created separately for each development preview or test.
// It accepts no credentials, emits no messages and has no network adapter.
export function exercise(): Portal {
  if (process.env.NODE_ENV === 'production') throw new Error('Preview unavailable.');
  const assignment: Assignment = {
    company: 'Sample Works', location: 'North Campus', team: 'Design studio',
    tenant: 'sample-works', campus: 'north', resource: 'studio', asOfDay: '2026-12-16',
    people: [104, 168, 212].map(n => ({ id: 'member-' + n, label: 'Member ' + n, expectedVersion: 1 })),
    vouchers: (['FOOD', 'PARKING', 'BOOKING'] as const).map((useFor, i) => ({
      useFor, label: ['20% off lunch', 'Free parking', 'Free amenity booking'][i],
      recurrence: ['Weekdays, 12–3 pm IST', 'Weekdays', 'Once a week'][i],
      benefit: i === 0 ? { kind: 'DISCOUNT', basisPoints: 2000 } : { kind: 'FREE_USE' },
      resourceId: ['cafe', 'north-pool', 'court'][i], scheduleId: ['lunch', 'office', 'weekly'][i],
      validFrom: moment, expiresAt: '2026-12-31T18:30:00Z', maxUses: [10, 8, 2][i],
    })),
  };
  const departures = new Map<string, Departure>();
  let parking: Parking = {
    id: 'north-pool', asOf: moment, version: 1, fixedQuota: 200, flexibleQuota: 400,
    fixedUsed: 145, flexibleUsed: 264,
    levels: [
      { level: 'B1', fixedFree: 55, flexibleFree: 52 },
      { level: 'B2', fixedFree: 0, flexibleFree: 84 },
    ],
  };
  let member: Output<'approveVisitMember'> = {
    memberId: 'guest-studio', guestId: 'guest-1', state: 'PENDING_APPROVAL', delivery: 'HELD', version: 1,
  };
  let request: Output<'getServiceRequest'> | undefined;
  let batch: Batch | undefined;
  let issueRows: Issue[] = [];
  let codeOnly = false;
  const current = (id: string, revision?: number) => {
    if (!batch || id !== batch.importId || (revision !== undefined && (batch.version !== revision
        || batch.state !== 'REVIEW'))) throw new RefreshRequired();
    return batch;
  };
  const assigned = (id: string) => assignment.people.some(p => p.id === id) && !departures.has(id);
  return {
    assignment, sample: sampleRoster, can: () => true,
    actions: {
      async importEmployees({ input }) {
        const { source, batchRef } = operations.importEmployees.input.parse(input);
        codeOnly = source.kind === 'CODES';
        issueRows = [];
        const numbers = new Set<string>();
        const emails = new Set<string>();
        if (source.kind === 'BULK') source.rows.forEach((row, i) => {
          const valid = operations.importEmployees.input.safeParse({
            batchRef, source: { kind: 'INDIVIDUAL', employee: row },
          }).success;
          const email = (row.workEmail ?? '').toLowerCase();
          const number = row.employeeNumber ?? '';
          const issue = !valid ? 'INVALID' : emails.has(email) || numbers.has(number)
            ? 'DUPLICATE' : !email.endsWith('@example.invalid') ? 'REVIEW' : undefined;
          if (issue) issueRows.push({ position: i + 1, rowId: 'row-' + i, issue, skipped: false });
          else { emails.add(email); numbers.add(number); }
        });
        if (source.kind === 'INDIVIDUAL' && !source.employee.workEmail.endsWith('@example.invalid')) {
          issueRows.push({ position: 1, rowId: 'row-0', issue: 'REVIEW', skipped: false });
        }
        const total = source.kind === 'BULK' ? source.rows.length : source.kind === 'CODES' ? source.count : 1;
        batch = { importId: batchRef, version: 1, state: 'REVIEW', issues: issueRows.length,
          ready: total - issueRows.length, skipped: 0 };
        return batch;
      },
      async getEmployeeImport({ id, cursor }) {
        const offset = Number(cursor ?? '0');
        const rows = issueRows.slice(offset, offset + 6);
        return { ...current(id), rows, nextCursor: issueRows.length > offset + 6 ? String(offset + 6) : undefined };
      },
      async resolveImportRow({ input }) {
        const { id, rowId, resolution, expectedVersion } = operations.resolveImportRow.input.parse(input);
        const b = current(id, expectedVersion);
        if (!issueRows.some(row => row.rowId === rowId)) throw new RefreshRequired();
        const skip = resolution.action === 'SKIP';
        if (!skip && !resolution.employee.workEmail.endsWith('@example.invalid')) throw new Error('Use a synthetic address.');
        issueRows = issueRows.filter(row => row.rowId !== rowId);
        batch = { ...b, version: b.version + 1, issues: b.issues - 1, skipped: b.skipped + Number(skip),
          ready: b.ready + Number(!skip) };
        return batch;
      },
      async confirmEmployeeImport({ input }) {
        const b = current(input.id, input.expectedVersion);
        if (b.issues || !b.ready) throw new RefreshRequired();
        batch = { ...b, state: 'COMMITTED', version: b.version + 1 };
        return { ...batch, invitationsQueued: codeOnly ? 0 : b.ready, codesAvailable: codeOnly ? b.ready : 0 };
      },
      async getParkingAvailability() { return parking; },
      async setParkingAllocation({ input }) {
        const { id, expectedVersion, fixedQuota, flexibleQuota } = input;
        if (parking.id !== id || parking.version !== expectedVersion || fixedQuota + flexibleQuota !== 600
            || fixedQuota < parking.fixedUsed || flexibleQuota < parking.flexibleUsed) throw new RefreshRequired();
        const free = flexibleQuota - parking.flexibleUsed;
        parking = { ...parking, fixedQuota, flexibleQuota, version: expectedVersion + 1, levels: [
          { level: 'B1', fixedFree: fixedQuota - parking.fixedUsed, flexibleFree: Math.max(free - 84, 0) },
          { level: 'B2', fixedFree: 0, flexibleFree: Math.min(free, 84) },
        ] };
        return parking;
      },
      async issueVoucher({ input: { issuanceId, ...details } }) {
        if (!assigned(details.beneficiaryId)) throw new RefreshRequired();
        return { ...details, voucherId: issuanceId, version: 1 };
      },
      async offboardEmployee({ input }) {
        if (!assigned(input.id) || input.expectedVersion !== 1) throw new RefreshRequired();
        const row: Departure = { employmentId: input.id, localAccess: 'DENIED', legacyDenial: 'PENDING',
          cancellations: 'PENDING', inventoryRestoration: 'PENDING', version: 2 };
        departures.set(input.id, row);
        return row;
      },
      async getEmployeeDeparture({ id }) {
        const row = departures.get(id);
        if (!row) throw new RefreshRequired();
        return row;
      },
      async listExpectedVisitors({ from, until }) {
        return { visits: [{ id: 'visit-studio', meetingPlaceId: 'atelier', startsAt: from, endsAt: until,
          hostId: 'studio-host', groupLabel: 'Design review', members: [member], totalMembers: 1, arrivalCount: 0, version: 1 }] };
      },
      async approveVisitMember({ input }) {
        if (input.id !== 'visit-studio' || input.memberId !== member.memberId || input.expectedVersion !== member.version
            || member.state !== 'PENDING_APPROVAL') throw new RefreshRequired();
        member = { ...member, state: 'EXPECTED', version: member.version + 1, delivery: 'QUEUED' };
        return member;
      },
      async revokeVisitMember({ input }) {
        if (input.id !== 'visit-studio' || input.memberId !== member.memberId || input.expectedVersion !== member.version
            || member.state !== 'EXPECTED') throw new RefreshRequired();
        member = { ...member, version: member.version + 1, state: 'REVOKED' };
        return { id: input.id, memberId: member.memberId, version: member.version, state: 'REVOKED' };
      },
      async getScopedReport({ day, type }) {
        if (type !== 'TENANT_USAGE') throw new RefreshRequired();
        const n = Number(day.slice(-2));
        return { day, asOf: day + 'T03:00:00Z', version: 1, freshness: n === 14 ? 'GAP' : n === 16 ? 'DELAYED' : 'CURRENT',
          result: { type, fixedBaysUsed: 120 + n, flexibleBaysUsed: 220 + n,
            visitorArrivals: n, voucherRedemptions: n * 2, confirmedBookings: 32 - n } };
      },
      async createServiceRequest({ input }) {
        request = { id: input.requestRef, version: 1, locationId: input.locationId, towerId: 'north',
          title: input.title, details: input.details, state: 'OPEN', overdue: false, priority: 'NORMAL',
          dueAt: '2026-12-17T04:00:00Z', updatedAt: moment, assigneeId: null, progress: null, resolution: null };
        return operations.createServiceRequest.output.parse({ id: request.id, version: request.version, locationId: request.locationId,
          towerId: request.towerId, title: request.title, state: request.state, overdue: request.overdue, priority: request.priority,
          dueAt: request.dueAt, updatedAt: request.updatedAt });
      },
      async getServiceRequest({ id }) {
        if (!request || request.id !== id) throw new RefreshRequired();
        return request;
      },
      async getIdentityOperation({ id }) { return { operationId: id, version: 0, state: 'MISSING' }; },
      async getFinanceOperation() { return { status: 'REVIEW' }; },
      async getMobilityOperation({ id }) { return { id, result: { state: 'REVIEW' } }; },
    },
  };
}

export function Preview() {
  const [portal] = useState(exercise);
  return <Workspace {...portal} />;
}
