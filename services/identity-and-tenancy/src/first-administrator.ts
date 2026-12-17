import type { Input } from '@rmz/contracts';
import { id } from '@rmz/contracts/core';
import { ServiceError } from '@rmz/service-runtime';
import type { AccountSeed } from './authority.ts';
import type { Site } from './state.ts';

/** Supplied by private provisioning, never a registerTenant request field.
 * An opaque nominee identity is distinct from both approval references. */
export type Nominee = {
  uid: string; grantId: string; workEmail?: string;
  totpSecret: Buffer; passwordVerifier: { salt: Buffer; digest: Buffer };
};
export type Registration = Site & Input<'registerTenant'> & {
  verifiedDomainRef?: string; companyDomain?: string; firstAdministrator?: Nominee;
};

/** Bind the approved references, destination and principal together. An
 * unrelated deployment cannot attach a different nominee to an old approval.
 * The durable directory never contains recoverable administrator factors. */
export function firstAdministrators(registrations: Registration[] | undefined, seeds: AccountSeed[],
  local: Site | undefined, digest: (value: string) => string, approved: Map<string, string>) {
  const active: AccountSeed[] = [];
  const candidates = new Map<Registration, { account: AccountSeed; reference: string }>();
  const identities = new Set(seeds.map(seed => seed.uid));
  const factors = seeds.flatMap(seed => seed.totpSecret && seed.passwordVerifier ?
    [seed.totpSecret, seed.passwordVerifier.salt, seed.passwordVerifier.digest] : []);
  for (const row of registrations ?? []) {
    const { tenant, campus, registrationRef, firstAdminRef, firstAdministrator: nominee } = row;
    if (!nominee || local && (tenant !== local.tenant || campus !== local.campus)) continue;
    const { uid, grantId, totpSecret, passwordVerifier, workEmail } = nominee;
    const credentials = [totpSecret, passwordVerifier?.salt, passwordVerifier?.digest];
    if (![uid, grantId, registrationRef, firstAdminRef].every(value => id.safeParse(value).success) ||
      new Set([uid, grantId, registrationRef, firstAdminRef]).size !== 4 ||
      identities.has(uid) || uid === 'bootstrap' || uid === 'identity-vault' ||
      credentials.some(value => !Buffer.isBuffer(value) || value.length !== 32 || factors.some(other => other.equals(value)))) {
      throw new ServiceError('INVALID_INPUT');
    }
    identities.add(uid);
    factors.push(...credentials);
    const reference = digest(JSON.stringify(['first-administrator-v1', tenant, campus, registrationRef, firstAdminRef,
      uid, grantId, workEmail]));
    const account: AccountSeed = { uid, totpSecret, passwordVerifier, grants: [{
      tenantId: tenant, campusId: campus, resourceId: tenant, grantId, role: 'tenant-admin', level: 3,
    }] };
    candidates.set(row, { account, reference });
    if (approved.get(uid) === reference) active.push(account);
  }
  function activate(row: Registration, provision: (account: AccountSeed) => void) {
    const candidate = candidates.get(row);
    if (!candidate || approved.has(candidate.account.uid)) throw new ServiceError('CONFLICT');
    provision(candidate.account);
    approved.set(candidate.account.uid, candidate.reference);
  }
  return { active, activate };
}
