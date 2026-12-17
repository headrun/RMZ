import type { Authority } from '@rmz/contracts';
import type { FixtureContext } from '../../runtime/types.ts';

export const site = { tenant: 'headrun', campus: 'headrun-pilot' } as const;
export function atPilot(scope: Pick<Authority, 'tenant' | 'campus'>) {
  return scope.tenant === site.tenant && scope.campus === site.campus;
}

export function assignment(role: string, resource: string, shiftId?: string) {
  return {
    ...site, role, resource, principal: 'pilot-' + role, grantId: 'pilot-' + role + '-' + resource,
    grantVersion: 1, ...(shiftId && { shiftId }),
  };
}

/** Resolve the owner's live grant, including when a staff member scans a
 * pass. Only older isolated fixtures without a directory use the tester. */
export function employeeGrant(context: FixtureContext, principal: string, resource?: string, permission?: string) {
  const grant = context.employee ? context.employee(principal, resource)
    : assignment('employee', resource ?? 'employment-headrun');
  if (grant && atPilot(grant) && grant.role === 'employee' && grant.principal === principal &&
    !grant.shiftId && (resource === undefined || grant.resource === resource) &&
    context.assigned(grant, permission)) return grant;
}

type Duty = Omit<Authority, 'sessionId' | 'permissions'>;
export function scopedDuty(context: FixtureContext, slot: Duty): Duty | undefined {
  const duty = context.duty ? context.duty(slot.grantId) : slot;
  if (duty?.shiftId && atPilot(duty) && duty.role === slot.role && duty.resource === slot.resource
    && context.assigned(duty)) {
    const { principal, role, resource, shiftId, grantId, grantVersion } = duty;
    return { ...site, principal, role, resource, shiftId, grantId, grantVersion };
  }
}

export const iso = (time: number) => new Date(time).toISOString();

export const deskAssignments = [
  assignment('reception', 'desk-a', 'shift-reception'),
  { ...assignment('reception-b', 'desk-a', 'shift-reception-b'), role: 'reception' },
];
