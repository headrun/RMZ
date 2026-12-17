import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority, type Input, type OperationName, type Output } from '@rmz/contracts';
import { ServiceError, type PersistenceOptions, type Service } from '../../../../packages/service-runtime/src/index.ts';
import type { CampusOptions, CampusPersistence, FixtureContext } from '../../runtime/types.ts';
import { employeeGrant } from '../operations/site.ts';

export { employeeGrant };

type Domain = 'food-ordering' | 'bookings' | 'events' | 'payments-and-finance' | 'runner-delivery';
export type Options = Pick<CampusOptions, Domain> & Partial<Pick<CampusOptions, 'mobility'>>;
export type Databases = Pick<CampusPersistence, Domain> & Partial<Pick<CampusPersistence, 'mobility'>>;
export type Site = Pick<Authority, 'tenant' | 'campus'>;
export const site = { tenant: 'headrun', campus: 'headrun-pilot' };
export const tower = { ...site, resource: 'tower-a' };
export const outlet = 'outlet-a';
export const organiser = 'organiser-a';
export const employment = 'employment-headrun';
export const desk = 'desk-a';
export const day = 86_400_000;
export const iso = (at: number) => new Date(at).toISOString();
export const inSite = (s: Site) => s.tenant === site.tenant && s.campus === site.campus;
export const inOutlet = (s: Site & { outletId: string }) => inSite(s) && s.outletId === outlet;
export const key = (...parts: string[]) => createHash('sha256').update(JSON.stringify(['headrun-synthetic-v1', ...parts])).digest('hex');

export function requireThat(ok: unknown, code: ServiceError['code'] = 'UNKNOWN_OUTCOME'): asserts ok {
  if (!ok) throw new ServiceError(code);
}

// Resolve an employment only when the caller or stored order still matches
// the directory's exact resource grant, including its revision.
export function employmentFor(ctx: FixtureContext, actor: Parameters<FixtureContext['assigned']>[0], permission?: string) {
  if (!inSite(actor) || actor.role !== 'employee' || actor.shiftId || !ctx.assigned(actor, permission)) return;
  const grant = employeeGrant(ctx, actor.principal, actor.resource, permission);
  if (grant && grant.grantId === actor.grantId && grant.grantVersion === actor.grantVersion) {
    return employeeGrant(ctx, actor.principal)?.resource;
  }
}

// Stable, server-only grant bindings let the SQL command journal recognise a
// restart. Neither this grant nor its permission list comes from portal input.
export function worker(role: string, resource: string, permissions: string[], principal = 'synthetic-' + role): Authority {
  return { ...site, principal, role, resource, permissions, grantVersion: 1,
    grantId: key('grant', principal, role, resource), sessionId: key('session', principal, role, resource) };
}

export function privateDb(db: Databases[Domain], ...allowed: Authority[]): PersistenceOptions {
  return { ...db, verify: (actor, permission) => inSite(actor) && actor.permissions.includes(permission) &&
    allowed.some(expected => isDeepStrictEqual(actor, expected)) };
}

export async function call<K extends OperationName>(service: Service, actor: Authority, operation: K,
  input: Input<K>, operationId?: string): Promise<Output<K>> {
  const meta = operations[operation];
  requireThat(meta.method === 'GET' || operationId, 'INVALID_INPUT');
  const result = await service.dispatch({ ...site, authority: actor, correlationId: randomUUID(),
    domain: meta.permission.split('.')[0], operation, input, operationId });
  return meta.output.parse(result) as Output<K>;
}
