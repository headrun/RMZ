import { isDeepStrictEqual } from 'node:util';
import type { Authority } from '@rmz/contracts';
import type { FixtureContext } from '../../runtime/types.ts';

export const site = { tenant: 'headrun', campus: 'headrun-pilot' } as const;
export const outlet = 'outlet-a';
export const organiser = 'organiser-a';
export const dayMs = 86_400_000;
export const ist = 330 * 60_000;

export function atSite(scope: Pick<Authority, 'tenant' | 'campus'>) {
  return scope.tenant === site.tenant && scope.campus === site.campus;
}

// The employee's primary assignment owns the inbox and rating authorisation.
// A valid child grant (e.g. an outlet) cannot stand in for that employment.
export function primaryEmployee(context: FixtureContext, actor: Authority) {
  if (!atSite(actor) || actor.role !== 'employee' || actor.shiftId || !context.current(actor) ||
      !context.assigned(actor)) return false;
  if (!context.employee) return actor.principal === 'pilot-employee' && actor.resource === 'employment-headrun';
  const grant = context.employee(actor.principal);
  return !!grant && atSite(grant) && grant.role === 'employee' && !grant.shiftId &&
    grant.principal === actor.principal && grant.resource === actor.resource &&
    grant.grantId === actor.grantId && grant.grantVersion === actor.grantVersion;
}

// Only the private seed clients use these identities. Their session and grant
// are stable so a cold restart can read the original command receipt.
export function seedActor(role: string, resource: string, ...permissions: string[]): Authority {
  const principal = 'seed-community-' + role + '-' + resource;
  return {
    ...site, role, resource, principal, permissions, grantVersion: 1,
    grantId: 'grant-' + principal, sessionId: 'session-' + principal,
  };
}

export function seedVerifier(...actors: Authority[]) {
  return (actor: Authority, permission: string) => actors.some(expected =>
    expected.permissions.includes(permission) && isDeepStrictEqual(actor, expected));
}
