import { operations, type Authority } from '@rmz/contracts';
import { z } from 'zod';

const uuid = z.uuid().lowercase();

// Only the authenticated host can supply an appointment. These guards narrow
// the host's active assignments and never infer a role from the principal.
export function tenantAdministrator(actor: Authority, approvedDomain?: 'headrun.com') {
  return actor.role === 'tenant-admin' && actor.tenant === 'headrun' && actor.campus === 'headrun-pilot'
    && actor.resource === actor.tenant && !actor.shiftId && !!actor.grantVersion
    && actor.permissions.includes(operations.getIdentitySession.permission)
    && (actor.principal === 'pilot-administrator' || (approvedDomain === 'headrun.com'
      && uuid.safeParse(actor.principal).success && uuid.safeParse(actor.grantId).success));
}
