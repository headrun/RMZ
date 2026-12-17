import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { withScope } from '../../../packages/db-core/src/index.ts';
import type { MemberIdentity } from '../auth/store.ts';
import { staffSlots } from './contracts.ts';

type Directory = Awaited<ReturnType<MemberIdentity['directory']>>;
export type StaffDuty = (typeof staffSlots)[number] & {
  readonly revision: number;
  readonly employmentId: string;
  readonly principal: string;
  readonly startsAtMs: number;
  readonly endsAtMs: number;
};

type DutyOwner = Pick<StaffDuty, 'slotId' | 'principal' | 'employmentId'>;

// Only these two independently authenticated duties can share an operator.
// A partial identity match is ambiguous, even for the approved pair. Never
// allow both ends of a handover or multiple choices within the same portal.
export function dutiesConflict(a: DutyOwner, b: DutyOwner) {
  if (a.slotId === b.slotId) return true;
  const samePrincipal = a.principal === b.principal;
  const sameEmployment = a.employmentId === b.employmentId;
  if (!samePrincipal || !sameEmployment) return samePrincipal || sameEmployment;
  const guard = 'pilot-guard-gate-a';
  const parking = 'pilot-parking-parking-a';
  return !(a.slotId === guard && b.slotId === parking || a.slotId === parking && b.slotId === guard);
}
export interface StaffChange {
  slot_id: string;
  revision: number;
  portal: string;
  role_name: string;
  resource: string;
  employee_ref: string;
  employee_principal: string;
  starts_at: Date;
  ends_at: Date;
  revoked: boolean;
  operation_id: string;
}

const site = { tenant: 'headrun', campus: 'headrun-pilot' };
const reader = {
  ...site, principal: 'pilot-staff', role: 'staff-reader', resource: 'staff',
  grantId: 'pilot-staff', sessionId: 'pilot-staff', grantVersion: 1, permissions: [],
};
const uuid = z.uuid().lowercase();

// Only S01 can establish membership. A pending review, an address-free
// employer-code account and an ambiguous/replaced identity are ineligible.
export function eligibleMembers(directory: Directory, now: number) {
  const principals = new Set<string>();
  const employments = new Set<string>();
  const duplicates = new Set<string>();
  for (const item of directory) {
    if (principals.has(item.principal)) duplicates.add(item.principal);
    if (employments.has(item.employmentId)) duplicates.add(item.employmentId);
    principals.add(item.principal);
    employments.add(item.employmentId);
  }
  return directory.filter(member =>
    member.tenant === site.tenant && member.campus === site.campus && member.hasWorkEmail === true &&
    member.level === 1 && member.grantVersion === 1 &&
    [member.principal, member.employmentId, member.grantId].every(value => uuid.safeParse(value).success) &&
    !duplicates.has(member.principal) && !duplicates.has(member.employmentId) &&
    Number.isSafeInteger(member.grantStartsAtMs) && member.grantStartsAtMs >= 0 && member.grantStartsAtMs <= now &&
    (member.grantEndsAtMs === undefined || Number.isSafeInteger(member.grantEndsAtMs) && now < member.grantEndsAtMs));
}

// Resolve the latest revision *before* filtering by employee, time or
// revocation. Otherwise an earlier assignment can reappear after a handover.
export async function latestChanges(db: PoolClient) {
  // The primary key supports one reverse probe per fixed slot, independent
  // of how many old revisions have accumulated in the audit history.
  const { rows } = await db.query<StaffChange>(`
    SELECT latest.* FROM unnest($1::text[]) AS slots(id)
    CROSS JOIN LATERAL (
      SELECT slot_id,revision,portal,role_name,resource,employee_ref,
        employee_principal,starts_at,ends_at,revoked,operation_id
      FROM pilot_auth.staff_assignments
      WHERE tenant='headrun' AND campus='headrun-pilot' AND slot_id=slots.id
      ORDER BY revision DESC LIMIT 1
    ) AS latest`, [staffSlots.map(slot => slot.slotId)]);
  const { rows: [clock] } = await db.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  return { rows, now: clock.now.getTime() };
}

function liveDuties(pool: Pool, signal: AbortSignal) {
  signal.throwIfAborted();
  return withScope(pool, reader, async db => {
    const { rows, now } = await latestChanges(db);
    signal.throwIfAborted();
    const duties: StaffDuty[] = [];
    for (const row of rows) {
      const startsAtMs = row.starts_at.getTime();
      const endsAtMs = row.ends_at.getTime();
      const slot = staffSlots.find(s => s.slotId === row.slot_id && s.portal === row.portal &&
        s.role === row.role_name && s.resource === row.resource);
      if (!slot || row.revoked !== false || !(startsAtMs <= now && now < endsAtMs)) continue;
      duties.push({ ...slot, revision: row.revision, employmentId: row.employee_ref,
        principal: row.employee_principal, startsAtMs, endsAtMs });
    }
    // Never let a portal selection resolve two simultaneous assignments.
    return { now, duties: duties.filter(duty => !duties.some(other => other !== duty && dutiesConflict(duty, other))) };
  });
}

/** Join the request's trusted S01 projection, without acquiring its lock a second time. */
export async function staffDirectory(pool: Pool, directory: Directory, signal = AbortSignal.timeout(10_000)) {
  const { duties, now } = await liveDuties(pool, signal);
  signal.throwIfAborted();
  const members = eligibleMembers(directory, now);
  return duties.filter(duty => members.some(member => member.principal === duty.principal &&
    member.employmentId === duty.employmentId && (member.grantEndsAtMs ?? Infinity) >= duty.endsAtMs));
}

export async function activeStaff(pool: Pool, members: MemberIdentity, employmentId: string, portal: string,
  signal = AbortSignal.timeout(10_000)) {
  if (!uuid.safeParse(employmentId).success || !staffSlots.some(slot => slot.portal === portal)) return;
  const duties = await staffDirectory(pool, await members.directory(signal), signal);
  return duties.find(item => item.employmentId === employmentId && item.portal === portal);
}

export async function activeStaffByPrincipal(pool: Pool, members: MemberIdentity, principal: string, portal: string,
  signal = AbortSignal.timeout(10_000)) {
  if (!uuid.safeParse(principal).success || !staffSlots.some(slot => slot.portal === portal)) return;
  const duties = await staffDirectory(pool, await members.directory(signal), signal);
  return duties.find(item => item.principal === principal && item.portal === portal);
}

/** Under S01's own grant check the caller must only consult the host writer. */
export async function activeStaffAtWriter(pool: Pool, duty: StaffDuty, signal = AbortSignal.timeout(10_000)) {
  const { duties } = await liveDuties(pool, signal);
  return !signal.aborted && duties.some(item => isDeepStrictEqual(item, duty));
}
