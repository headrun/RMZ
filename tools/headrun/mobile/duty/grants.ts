import type { Authority } from '@rmz/contracts/core';
import type { OperationalApp, PendingRef } from '@rmz/mobile-auth-session';
import { z } from 'zod';
import type { PilotSession } from '../../client';
import { staffSlots } from '../../staff/contracts';

// A portal session alone cannot grant access to a different operator,
// resource or relief shift.
export const roles = {
  security: ['guard'],
  'parking-valet': ['parking', 'valet'],
  'delivery-runner': ['runner'],
  facilities: ['facilities'],
  'front-office': ['reception', 'lobby-manager'],
} as const satisfies Record<OperationalApp, readonly string[]>;

export type DutyRole = (typeof roles)[OperationalApp][number];
export const hasRelief = (role: DutyRole) => ['reception', 'valet', 'runner'].includes(role);
type Grants = Pick<PilotSession, 'portal' | 'signal' | 'sessionId' | 'authorities' | 'duties'>;
const principal = z.uuid().lowercase();

export function isNamedStaff(auth: Authority) {
  return principal.safeParse(auth.principal).success && /^staff-[a-f0-9]{64}$/.test(auth.grantId) &&
    auth.shiftId === 'staff-shift-' + auth.grantId.slice(6) &&
    Number.isSafeInteger(auth.grantVersion) && auth.grantVersion > 0;
}

export function selectDuty(session: Grants, app: OperationalApp, role: DutyRole, relief = false) {
  const accepted: readonly string[] = roles[app];
  if (session.portal !== app || session.signal.aborted || !accepted.includes(role) || (relief && !hasRelief(role))) return;
  const profile = role + (relief ? '-b' : '');
  // Named users receive a single writer-verified assignment, never a choice
  // of other operators' grants. Only practice logins can switch A/B profiles.
  const named = session.authorities.some(auth => !auth.principal.startsWith('pilot-'));
  if (named && (relief || session.authorities.length !== 1)) return;
  const matches = session.authorities.filter(auth => {
    if (auth.sessionId !== session.sessionId || !Number.isSafeInteger(auth.grantVersion) || auth.grantVersion < 1 ||
      auth.tenant !== 'headrun' || auth.campus !== 'headrun-pilot' || auth.role !== role || !auth.permissions.length ||
      !staffSlots.some(slot => slot.portal === app && slot.role === role && slot.resource === auth.resource)) return false;
    if (named) return isNamedStaff(auth);
    return auth.shiftId === 'shift-' + profile && auth.principal === 'pilot-' + profile;
  });
  return matches.length === 1 ? matches[0] : undefined;
}

function colleague(session: Grants, actor: Authority, role: DutyRole) {
  if (!isNamedStaff(actor) || session.duties?.length !== 1) return;
  const [other] = session.duties;
  if (other.principal === actor.principal || other.shiftId === actor.shiftId ||
      !principal.safeParse(other.principal).success || !/^staff-shift-[a-f0-9]{64}$/.test(other.shiftId)) return;
  if (staffSlots.some(slot => slot.slotId === other.slotId && slot.role === role && slot.resource === actor.resource)) {
    return other;
  }
}

export function reliefOfficer(session: Grants, app: OperationalApp, role: DutyRole, relief: boolean) {
  if (!hasRelief(role)) return;
  const actor = selectDuty(session, app, role, relief);
  if (!actor) return;
  if (role === 'reception' && isNamedStaff(actor)) {
    const other = colleague(session, actor, 'reception');
    if (!other) return;
    return { id: other.principal, assignment: other.shiftId, label: 'Relief receptionist' };
  }
  const incoming = selectDuty(session, app, role, !relief);
  return incoming?.shiftId ? { id: incoming.principal, assignment: incoming.shiftId,
    label: 'Officer ' + (relief ? 'A' : 'B') } : undefined;
}

export function facilitiesTeam(session: Grants, app: OperationalApp, actor: Authority) {
  if (actor.role !== 'lobby-manager' || selectDuty(session, app, 'lobby-manager')?.grantId !== actor.grantId) return [];
  const id = isNamedStaff(actor) ? colleague(session, actor, 'facilities')?.principal : 'pilot-facilities';
  return id ? [{ id, label: 'Tower A technician' }] : [];
}

// A visible relief assignment does not confer custody of an unresolved command.
export function originalOperator(ref: PendingRef, auth: Authority) {
  return ref.principal === auth.principal && ref.shiftId === auth.shiftId && ref.tenant === auth.tenant &&
    ref.campus === auth.campus && ref.role === auth.role && ref.resource === auth.resource &&
    auth.permissions.includes(ref.operation);
}
