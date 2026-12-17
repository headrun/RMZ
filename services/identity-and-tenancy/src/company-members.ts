import { randomUUID } from 'node:crypto';
import type { GrantBinding } from '@rmz/auth-rbac';
import { id, type Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import { withRecords } from '@rmz/db-core';
import type { PersistenceOptions } from '@rmz/service-runtime';
import { check, createState, iso, key, same, type Options, type Site, type State } from './state.ts';

type Persistence = Pick<PersistenceOptions, 'pool' | 'key'>;
type Company = Site & { companyDomain: string; verifiedDomainRef: string };
type Assignment = {
  tenant: string; campus: string; principal: string; employmentId: string; grantId: string;
  grantVersion: number; level: 1; hasWorkEmail: boolean; grantStartsAtMs: number; grantEndsAtMs?: number;
};

const emailKey = (state: State, site: Site, address: string) =>
  key(site, 'email', state.digest(address.trim().toLowerCase()));

/** Private installation and projections. A verified domain enables requesting
 * an OTP. Only the existing import and site review commands create employment. */
export async function companyMembers(options: Options, persistence: Persistence, company: Company) {
  const { tenant, campus, companyDomain, verifiedDomainRef } = company;
  const site = { tenant, campus };
  const registrations = options.registrations?.filter(row => same(row, site) && row.verifiedDomainRef);
  check(registrations?.length === 1 && registrations[0].verifiedDomainRef === verifiedDomainRef &&
    registrations[0].companyDomain === companyDomain && id.safeParse(verifiedDomainRef).success &&
    /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(companyDomain) &&
    ![tenant, campus].some(value => value === 'bootstrap' || value === 'identity-vault'));
  const actor = (role: string): Authority => ({
    ...site, principal: role, role, resource: tenant, sessionId: randomUUID(),
    grantId: verifiedDomainRef, grantVersion: 1, permissions: [],
  });
  const { pool, key: root } = persistence;
  const installer = actor('identity-provisioner');
  await withRecords(pool, installer, domain.name, root, async records => {
    const companies = records.map<string, string>('companies');
    const existing = companies.get(key(site));
    check(!existing || existing === companyDomain, 'CONFLICT');
    if (existing) return;
    companies.set(key(site), companyDomain);
    records.list('audit').push({ ...site, actor: installer.principal, operation: 'provisionCompanyDomain',
      correlationId: installer.sessionId, at: iso((options.clock ?? Date.now)()), ok: true });
  });

  function read<T>(work: (state: State) => T, reader = actor('identity-directory')) {
    return withRecords(pool, reader, domain.name, root, async records => {
      check(same(site, reader) && records.map<string, string>('companies').get(key(site)) === companyDomain);
      return work(createState(options, records));
    });
  }

  async function tenantRead<T>(binding: GrantBinding, signal: AbortSignal | undefined, permission: string,
    work: (state: State) => T) {
    check(!signal?.aborted && same(site, binding) && binding.role === 'tenant-admin' &&
      binding.resource === tenant && !binding.shiftId);
    const result = await read(state => {
      const admin = state.lookup(binding);
      check(!signal?.aborted && admin?.adminAccount && admin.mfaVerified && admin.level === 3 &&
        admin.authority.permissions.includes(permission));
      return work(state);
    }, { ...binding, permissions: [permission] });
    check(!signal?.aborted);
    return result;
  }

  function assignment(state: State, employmentId: string): Assignment | undefined {
    const member = state.members.get(key(site, employmentId));
    if (!member || !same(member, site) || member.employmentId !== employmentId ||
      state.map('departures').has(key(site, employmentId))) return;
    const principal = member.uid;
    const email = state.contacts.get(key(site, principal))?.trim().toLowerCase();
    if (email) {
      if (!email.endsWith('@' + companyDomain)) return;
      const address = emailKey(state, site, email);
      if (state.map<string>('identities').get(address) !== employmentId ||
        state.set('retiredDomains').has(address) || state.map('pending').has(address)) return;
    } else if (state.map<string>('companyCodes').get(key(site, employmentId)) !== companyDomain) return;
    const matches = state.engine.grantsFor(principal).filter(grant => grant.tenantId === tenant &&
      grant.campusId === campus && grant.role === 'employee');
    const [grant] = matches;
    const now = state.clock();
    if (matches.length !== 1 || grant.shiftId || grant.level !== 1 || grant.resourceId !== employmentId ||
      state.subjects.get(key(site, grant.grantId)) !== principal || grant.startsAt > now || now >= grant.endsAt) return;
    return { ...site, employmentId, principal, grantId: grant.grantId, grantVersion: 1,
      level: grant.level, hasWorkEmail: !!email, grantStartsAtMs: grant.startsAt,
      ...(grant.endsAt !== Number.MAX_SAFE_INTEGER && { grantEndsAtMs: grant.endsAt }) };
  }

  function byPrincipal(state: State, principal: string) {
    const resource = state.engine.grantsFor(principal).find(g => g.role === 'employee' &&
      g.tenantId === tenant && g.campusId === campus)?.resourceId;
    const item = resource && assignment(state, resource);
    return item && item.principal === principal ? item : undefined;
  }

  function current(state: State, principal: string, sessionId: string, signal: AbortSignal | undefined, touch: boolean) {
    const session = state.sessions.get(sessionId);
    if (!session || session.uid !== principal || !same(session, site) || session.mfa ||
      session.ids.size !== 1 || signal?.aborted) return null;
    const member = byPrincipal(state, principal);
    if (!member || !session.ids.has(member.grantId)) return null;
    const binding = { ...site, principal, sessionId, resource: member.employmentId, role: 'employee',
      grantId: member.grantId, grantVersion: member.grantVersion };
    const active = state.lookup(binding);
    if (!active || active.adminAccount !== false || active.mfaVerified || active.level !== member.level ||
      !active.authority.permissions.includes(domain.operations.getIdentitySession.permission)) return null;
    if (!touch) return active;
    state.active({ authority: active.authority, operation: 'getIdentitySession' });
    return state.lookup(binding);
  }

  function directory(state: State) {
    const rows: Assignment[] = [];
    for (const { employmentId } of state.members.values()) {
      const member = assignment(state, employmentId);
      if (member) rows.push(member);
    }
    return rows;
  }

  // Select zero grants for a new applicant, one for a current employee. S01
  // locks, checks and binds this exact selection to both challenge and session.
  function selection(state: State, email: string, principal?: string) {
    check(email.trim().toLowerCase().endsWith('@' + companyDomain), 'UNAUTHENTICATED');
    const address = emailKey(state, site, email);
    const id = state.map<string>('identities').get(address);
    if (!id) {
      check(!principal || state.map<string>('pending').get(address) === principal, 'UNAUTHENTICATED');
      return [];
    }
    const member = assignment(state, id);
    check(member && (!principal || member.principal === principal), 'UNAUTHENTICATED');
    return [member.grantId];
  }

  return {
    forAddress(email: string) { return read(state => selection(state, email)); },
    async findEmploymentIdForDuty(email: string, signal: AbortSignal) {
      if (signal.aborted) return;
      const id = await read(state => {
        const index = state.map<string>('identities').get(emailKey(state, site, email));
        const item = index && assignment(state, index);
        return item && item.hasWorkEmail ? item.employmentId : undefined;
      });
      return signal.aborted ? undefined : id;
    },
    forChallenge(challengeId: string) {
      return read(state => {
        const challenge = state.map<{ uid: string }>('challenges').get(challengeId);
        const email = challenge && state.contacts.get(key(site, challenge.uid));
        check(challenge && email, 'UNAUTHENTICATED');
        return selection(state, email, challenge.uid);
      });
    },

    async current(principal: string, sessionId: string, signal?: AbortSignal, touch = false) {
      if (signal?.aborted) return null;
      const record = await read(state => current(state, principal, sessionId, signal, touch));
      return signal?.aborted ? null : record;
    },

    // The pilot needs both private projections at the same verification point.
    // Use one new locked repository read, never a touch or a cached grant.
    async currentWithDirectory(principal: string, sessionId: string, signal: AbortSignal) {
      if (signal.aborted) return null;
      const result = await read(state => {
        const record = current(state, principal, sessionId, signal, false);
        return record && { record, directory: directory(state) };
      });
      return signal.aborted ? null : result;
    },

    forCode(principal: string) {
      return read(state => {
        const member = byPrincipal(state, principal);
        check(member && state.engine.grantsFor(principal).length === 1, 'UNAUTHENTICATED');
        return [member.grantId];
      });
    },

    codeTarget(binding: GrantBinding, employmentId: string, signal?: AbortSignal) {
      return tenantRead(binding, signal, domain.operations.issueLoginCode.permission, state => {
        const member = assignment(state, employmentId);
        if (!member || state.engine.grantsFor(member.principal).length !== 1) return null;
        const workEmail = state.contacts.get(key(site, member.principal))?.trim().toLowerCase();
        return { ...member, ...(workEmail && { workEmail }) };
      });
    },

    roster(binding: GrantBinding, signal?: AbortSignal) {
      return tenantRead(binding, signal, domain.operations.getEmployeeImport.permission, state => {
        const retired = state.map<string>('retiredEmployers');
        const rows = [];
        for (const { employmentId, version } of state.members.values()) {
          const departed = retired.get(key(site, employmentId)) === companyDomain;
          if (departed) {
            rows.push({ employmentId, version, status: 'DEPARTED' as const });
            continue;
          }
          const member = assignment(state, employmentId);
          if (member) rows.push({ employmentId, version, status: 'ACTIVE' as const,
            principal: member.principal, codeEligible: state.engine.grantsFor(member.principal).length === 1 });
        }
        return rows;
      });
    },

    async directory(signal: AbortSignal) {
      signal.throwIfAborted();
      const result = await read(directory);
      signal.throwIfAborted();
      return result;
    },
  };
}
