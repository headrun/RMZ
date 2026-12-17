import { isDeepStrictEqual } from 'node:util';
import type { Authority } from '@rmz/contracts';
import type { DirectoryRead, MemberIdentity } from '../auth/store.ts';
import { dutiesConflict, eligibleMembers, type StaffDuty } from '../staff/registry.ts';
import { activeEmployment, assigned, assignmentMatches, dutyAssignment, employeeAssignments } from './grants.ts';
import type { CampusConfiguration, CampusSession, FixtureContext } from './types.ts';

type Directory = Awaited<ReturnType<MemberIdentity['directory']>>;
type Assignment = Omit<Authority, 'sessionId'>;

// A directory contains no credentials and never authenticates an actor. It
// backs synchronous owner lookups within a single operation. Re-read the
// assignments that were relied on before the owner's transaction commits.
export async function ownerDirectory(config: Pick<CampusConfiguration, 'memberDomain' | 'staffDirectory'>,
  members: Pick<MemberIdentity, 'directory'> | undefined,
  signal: AbortSignal, session?: CampusSession, initial?: DirectoryRead) {
  async function read(check: AbortSignal, takeDirectory?: DirectoryRead) {
    check.throwIfAborted();
    const people = new Map<string, Directory[number]>();
    const slots = new Map<string, StaffDuty>();
    if (members && config.memberDomain === 'headrun.com') {
      const rows = takeDirectory ? takeDirectory(session, check) : await members.directory(check);
      const employments = new Set<string>();
      const grants = new Set<string>();
      for (const row of rows) {
        if (!activeEmployment(row)) continue;
        if (people.has(row.principal) || employments.has(row.employmentId) || grants.has(row.grantId)) {
          throw new Error('Ambiguous pilot employment');
        }
        people.set(row.principal, row);
        employments.add(row.employmentId);
        grants.add(row.grantId);
      }
      if (config.staffDirectory) {
        const eligible = eligibleMembers([...people.values()], Date.now());
        for (const duty of await config.staffDirectory(eligible, check)) {
          const member = eligible.find(person => person.principal === duty.principal);
          if (!member || member.employmentId !== duty.employmentId || (member.grantEndsAtMs ?? Infinity) < duty.endsAtMs ||
            !dutyAssignment(duty.slotId, duty) || [...slots.values()].some(row => dutiesConflict(row, duty))) {
            throw new Error('Invalid pilot duty');
          }
          slots.set(duty.slotId, duty);
        }
      }
    }
    check.throwIfAborted();
    return { people, slots };
  }
  const { people, slots } = await read(signal, initial);
  const referenced = new Set<string>();
  const duties = new Set<string>();
  const self = session?.portal === 'customer' ? session.principal ?? 'pilot-employee' : session?.guestLink?.hostId;
  const employee = (principal: string, resource?: string): Assignment | undefined => {
    if (signal.aborted || self && self !== principal) return;
    const person = people.get(principal);
    if (!person && principal !== 'pilot-employee') return;
    if (person) referenced.add(principal);
    const rows = employeeAssignments(person);
    return resource === undefined ? rows[0] : rows.find(row => row.resource === resource);
  };
  const duty = (slotId: string): Assignment | undefined => {
    if (signal.aborted) return;
    const current = slots.get(slotId);
    if (current) referenced.add(current.principal);
    duties.add(slotId);
    return dutyAssignment(slotId, current);
  };
  function dutyWindow(slotId: string) {
    const active = slots.get(slotId);
    if (active && duty(slotId)) return { startsAtMs: active.startsAtMs, endsAtMs: active.endsAtMs };
  }
  const scoped: FixtureContext['assigned'] = (actor, permission) => {
    if (actor.role === 'employee') {
      const owned = employee(actor.principal, actor.resource);
      return !!owned && assignmentMatches(owned, actor, permission);
    }
    if (assigned(actor, permission)) return true;
    for (const [slotId, row] of slots) {
      if (row.principal !== actor.principal || row.role !== actor.role || row.resource !== actor.resource) continue;
      const active = duty(slotId);
      if (active && assignmentMatches(active, actor, permission)) return true;
    }
    return false;
  };
  function staffCurrent(staff: StaffDuty) {
    return isDeepStrictEqual(slots.get(staff.slotId), staff) && !!duty(staff.slotId);
  }
  function handover(staff: StaffDuty) {
    if (staff.portal !== 'front-office' || !['lobby-manager', 'reception'].includes(staff.role) ||
      !staffCurrent(staff)) return [];
    const next = staff.role === 'lobby-manager' ? 'pilot-facilities-tower-a'
      : staff.slotId === 'pilot-reception-desk-a' ? 'pilot-reception-b-desk-a' : 'pilot-reception-desk-a';
    const candidate = slots.get(next);
    const assignment = candidate && duty(next);
    return assignment?.shiftId && assignment.principal !== staff.principal
      ? [{ slotId: next, principal: assignment.principal, shiftId: assignment.shiftId }] : [];
  }
  function employees() {
    const list = self ? [self] : ['pilot-employee', ...people.keys()];
    return list.flatMap(principal => employee(principal) ?? []);
  }
  async function current(check: AbortSignal, takeDirectory?: DirectoryRead) {
    if (check.aborted || signal.aborted) return false;
    if (!referenced.size && !duties.size) return true;
    const fresh = await read(check, takeDirectory);
    for (const principal of referenced) {
      if (!isDeepStrictEqual(people.get(principal), fresh.people.get(principal))) return false;
    }
    for (const slot of duties) {
      if (!isDeepStrictEqual(slots.get(slot), fresh.slots.get(slot))) return false;
    }
    return !signal.aborted && !check.aborted;
  }
  return { employee, employees, duty, dutyWindow, staffCurrent, handover, assigned: scoped, current };
}
export type OwnerDirectory = Awaited<ReturnType<typeof ownerDirectory>>;
