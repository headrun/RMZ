import { createHash } from 'node:crypto';
import type { Authority } from '@rmz/contracts/core';

export type Resource = Pick<Authority, 'tenant' | 'campus' | 'resource'>;
export type Origin = Omit<Authority, 'sessionId' | 'permissions'>;

export function originOf(actor: Authority): Origin {
  const { tenant, campus, resource, principal, role, grantId, grantVersion, shiftId } = actor;
  return { tenant, campus, resource, principal, role, grantId, grantVersion, shiftId };
}

export function sameOrigin(left: Origin, right: Origin) {
  return left.tenant === right.tenant && left.campus === right.campus &&
    left.resource === right.resource && left.principal === right.principal &&
    left.role === right.role && left.grantId === right.grantId &&
    left.grantVersion === right.grantVersion && left.shiftId === right.shiftId;
}

export function key({ tenant, campus, resource }: Resource, id: string) {
  return JSON.stringify([tenant, campus, resource, id]);
}

// Use only the canonical field order from the strict wire schemas.
export function digest(parsed: object) {
  return createHash('sha256').update(JSON.stringify(parsed)).digest('hex');
}
