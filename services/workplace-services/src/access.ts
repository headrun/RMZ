import { isDeepStrictEqual } from 'node:util';
import { authority, envelope, id, type Authority } from '@rmz/contracts/core';
import { domain as identity } from '@rmz/contracts/identity-and-tenancy';
import { domain } from '@rmz/contracts/workplace-services';
import { ServiceError, type DurableContext } from '@rmz/service-runtime';
import { bindActor } from './persistence.ts';

type Maybe<T> = T | Promise<T>;

export interface AccessOptions {
  /** Resolve the active writer, including role, resource and shift, before every protected action. */
  isCurrent?: (actor: Authority) => Maybe<boolean>;
  offboardedGrants?: (scope: { tenant: string; campus: string; principalId: string; employmentId: string }) => Maybe<string[]>;
}

async function verifiedRead<T>(read: () => Maybe<T> | undefined) {
  try {
    const result = await read();
    if (result !== undefined) return result;
  } catch {
    // Never propagate operational details from a policy dependency.
  }
  throw new ServiceError('UNAVAILABLE');
}

export function createAccess(options: AccessOptions, db?: DurableContext) {
  const revoked = db?.set<string>('workplaceRevoked') ?? new Set<string>();
  const seen = db?.map<string, ReturnType<typeof envelope.parse>>('workplaceInbox') ?? new Map<string, ReturnType<typeof envelope.parse>>();
  function grantKey(scope: Pick<Authority, 'tenant' | 'campus'>, actor: string, grantId: string) {
    return JSON.stringify([scope.tenant, scope.campus, actor, grantId]);
  }
  function isRevoked(grant: Pick<Authority, 'tenant' | 'campus' | 'principal' | 'grantId'>) {
    return revoked.has(grantKey(grant, grant.principal, grant.grantId));
  }
  function check(actor: Authority) {
    if (isRevoked(actor)) throw new ServiceError('FORBIDDEN');
  }
  async function current(actor: Authority) {
    bindActor(db, actor);
    const valid = await verifiedRead(() => options.isCurrent?.(structuredClone(actor)));
    if (valid !== true) throw new ServiceError('FORBIDDEN');
    check(actor);
  }
  async function worker(input: Authority, operation: string, role = 'workplace-worker') {
    const parsed = authority.safeParse(input);
    if (!parsed.success || parsed.data.role !== role ||
        !parsed.data.permissions.includes(domain.name + '.' + operation)) throw new ServiceError('FORBIDDEN');
    await current(parsed.data);
    return parsed.data;
  }

  /** Only the authenticated worker transport may supply Identity deliveries here.
   * Revocation is additive. Late events cannot reinstate access or silently move
   * custody. The next operator must still accept a transfer or seek assistance. */
  async function consume(raw: unknown, input: Authority) {
    const actor = await worker(input, 'consumeWorkplaceEvent');
    const parsed = envelope.safeParse(raw);
    if (!parsed.success) throw new ServiceError('INVALID_INPUT');
    const event = parsed.data;
    if (event.source !== '/services/' + identity.name || event.tenantid !== actor.tenant
      || event.campusid !== actor.campus || actor.resource !== actor.campus) throw new ServiceError('FORBIDDEN');
    const key = JSON.stringify([event.tenantid, event.campusid, event.source, event.id]);
    function duplicate() {
      const prior = seen.get(key);
      if (prior && !isDeepStrictEqual(event, prior)) throw new ServiceError('IDEMPOTENCY_CONFLICT');
      return !!prior;
    }
    if (duplicate()) return;
    let principal: string;
    let grants: string[];
    if (event.type === 'identity.grant.revoked') {
      const payload = identity.emits[event.type].safeParse(event.data);
      if (!payload.success || payload.data.grantId !== event.subject) throw new ServiceError('INVALID_INPUT');
      principal = payload.data.principalId;
      grants = [payload.data.grantId];
    } else if (event.type === 'identity.employee.offboarded') {
      const payload = identity.emits[event.type].safeParse(event.data);
      if (!payload.success || payload.data.employmentId !== event.subject) throw new ServiceError('INVALID_INPUT');
      principal = payload.data.principalId;
      grants = await verifiedRead(() => options.offboardedGrants?.({
        tenant: actor.tenant, campus: actor.campus, ...payload.data,
      }));
      if (!Array.isArray(grants) || grants.some(g => !id.safeParse(g).success)) throw new ServiceError('UNAVAILABLE');
      await current(actor);
    } else {
      throw new ServiceError('INVALID_INPUT');
    }
    if (duplicate()) return;
    for (const grant of grants) revoked.add(grantKey(actor, principal, grant));
    seen.set(key, structuredClone(event));
  }
  return { current, worker, check, consume, isRevoked };
}
