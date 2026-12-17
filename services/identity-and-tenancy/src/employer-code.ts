import type { Authority } from '@rmz/contracts';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import { withRecords } from '@rmz/db-core';
import type { PersistenceOptions } from '@rmz/service-runtime';
import { check, createState, key, type Options } from './state.ts';

/** Private preflight for the fixed employment chosen by an authenticated
 * employer. Read the version only. The command checks it again under lock. */
export async function employeeCodeVersion(options: Options, persistence: PersistenceOptions, actor: Authority,
  target: { uid: string; resourceId: string; grantId: string; level: 1 | 2 }) {
  const permission = domain.operations.issueLoginCode.permission;
  check(actor.role === 'tenant-admin' && actor.resource === actor.tenant && !actor.shiftId &&
    actor.permissions.includes(permission) && await persistence.verify(actor, permission) === true);
  return withRecords(persistence.pool, actor, domain.name, persistence.key, async records => {
    check(records.set<string>('initialized').has('accounts'));
    const state = createState(options, records);
    const issuer = state.lookup(actor);
    check(issuer?.adminAccount && issuer.mfaVerified && issuer.level === 3 &&
      issuer.authority.permissions.includes(permission));
    const { uid, resourceId, grantId, level } = target;
    const member = state.members.get(key(actor, resourceId));
    const grants = state.engine.grantsFor(uid);
    const [grant] = grants;
    check(member && member.uid === uid && member.employmentId === resourceId &&
      state.subjects.get(key(actor, grantId)) === uid &&
      grants.length === 1 && grant.grantId === grantId && grant.role === 'employee' && !grant.shiftId &&
      grant.tenantId === actor.tenant && grant.campusId === actor.campus && grant.resourceId === resourceId &&
      grant.level === level && grant.startsAt <= state.clock() && state.clock() < grant.endsAt);
    return member.version;
  });
}
