import { operations, type Authority } from '@rmz/contracts';
import { importReview } from '@rmz/contracts/identity-and-tenancy';
import { ServiceError } from '@rmz/service-runtime';
import { importRecovery } from '../../../services/identity-and-tenancy/src/import-recovery.ts';
import type { Security } from './authorization.ts';
import { campus, tenant } from './grants.ts';
import type { CampusOptions, CampusPersistence, CampusSession } from './types.ts';

const service = 'identity-and-tenancy';
const denied = () => new ServiceError('FORBIDDEN');

export function importReviews(security: Security, options: CampusOptions, persistence: CampusPersistence) {
  const recovery = importRecovery(options[service], {
    ...persistence[service],
    // The identity writer checks its own MFA grant while holding the same
    // transaction lock as import dispatch. Check the separate host writer here.
    verify: (actor, permission) => security.verify(actor, permission, undefined, service),
  });

  async function scoped<T>(session: CampusSession, grantId: string, portal: 'admin' | 'tenant',
    work: (actor: Authority) => Promise<T>): Promise<T> {
    if (session.portal !== portal || session.mfaVerified !== true) throw denied();
    const signal = AbortSignal.timeout(10_000);
    const { rows, owners } = await security.select(session, signal);
    const [grant] = rows;
    const actor = grant?.authority;
    const permission = portal === 'admin' ? operations.decideVerification.permission : operations.importEmployees.permission;
    if (!actor || actor.grantId !== grantId || actor.sessionId !== session.sessionId ||
        actor.tenant !== tenant || actor.campus !== campus || actor.resource !== tenant || actor.shiftId ||
        actor.role !== (portal === 'admin' ? 'site-admin' : 'tenant-admin') ||
        !grant.mfaVerified || !grant.adminAccount || grant.level !== 3 ||
        !actor.permissions.includes(permission) || rows.filter(row => row.authority.grantId === grantId).length !== 1) {
      throw denied();
    }
    return security.requests.run({ session, grant, rows, signal, owners }, async () => {
      if (!await security.bindDuty(actor, signal) || !await security.verify(actor, permission, signal)) throw denied();
      const result = await work(actor);
      if (!await security.verify(actor, permission, signal)) throw denied();
      return result;
    });
  }

  return {
    async importStatus(session: CampusSession, grantId: string, id: string) {
      const operation = 'importEmployees' as const;
      try {
        const status = await scoped(session, grantId, 'tenant', actor => recovery.status(actor, id));
        return importReview.outcome.parse({ operation, id, ...status });
      } catch (error) {
        // As with other outcomes, do not reveal a reference outside its scope.
        if (error instanceof ServiceError && error.code === 'FORBIDDEN') return { operation, id, status: 'PENDING' as const };
        throw error;
      }
    },
    requestImportReview(session: CampusSession, grantId: string, id: string) {
      return scoped(session, grantId, 'tenant', actor => recovery.request(actor, id));
    },
    listImportReviews(session: CampusSession, grantId: string) {
      return scoped(session, grantId, 'admin', actor => recovery.list(actor));
    },
    acceptImportReview(session: CampusSession, grantId: string, caseId: string) {
      return scoped(session, grantId, 'admin', actor => recovery.accept(actor, caseId));
    },
  };
}
