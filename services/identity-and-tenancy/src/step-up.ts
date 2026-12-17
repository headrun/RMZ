import type { GrantBinding } from '@rmz/auth-rbac';
import { authority, type Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import { withRecords } from '@rmz/db-core';
import type { PersistenceOptions } from '@rmz/service-runtime';
import { limitsFor } from './factor-limits.ts';
import { createState, isAdmin, type Options } from './state.ts';

/**
 * Private factor check for a browser session already authenticated by the
 * gateway. Never issues a grant or returns a token. The factor table accepts
 * writes only under the same bootstrap scope used for sign-in.
 */
export async function confirmAdminStepUp(options: Options, persistence: Pick<PersistenceOptions, 'pool' | 'key'>,
  binding: GrantBinding, totp: string, signal?: AbortSignal) {
  const parsed = authority.safeParse({ ...binding, permissions: [] });
  if (signal?.aborted || !parsed.success || !isAdmin(parsed.data.role) || parsed.data.shiftId) return false;
  const { tenant, campus, principal, sessionId, grantId } = parsed.data;
  if (tenant === 'identity-vault' || campus === 'identity-vault') return false;
  const actor: Authority = { tenant, campus, principal: 'bootstrap', role: 'bootstrap', resource: 'bootstrap',
    sessionId: 'bootstrap', grantId: 'bootstrap', grantVersion: 0, permissions: [domain.operations.verifySignIn.permission] };
  const key = Buffer.from(persistence.key);
  try {
    const accepted = await withRecords(persistence.pool, actor, domain.name, key, async records => {
      if (signal?.aborted || !records.set<string>('initialized').has('accounts')) return false;
      const state = createState(options, records);
      const session = state.sessions.get(sessionId);
      const live = state.lookup(parsed.data);
      if (!session || !live?.adminAccount || !live.mfaVerified || live.level !== 3 ||
          !live.authority.permissions.includes(domain.operations.getIdentitySession.permission)) return false;
      const writes: (() => Promise<void>)[] = [];
      const limits = await limitsFor(records, key, principal, { beforeCommit: write => writes.push(write) });
      // A live administrator always has a committed sign-in step. A missing
      // factor row is not a newly enrolled account and cannot reset replay protection.
      if (!Number.isSafeInteger(limits.lastStep) || limits.lastStep < 0 || signal?.aborted ||
          !state.lookup(parsed.data)) return false;
      const ok = state.engine.confirmAdminFactor(state.token(session), grantId, totp, limits);
      // A negative result still commits the failed-attempt count and audit.
      for (const write of writes) await write();
      return ok;
    });
    return accepted && !signal?.aborted;
  } finally {
    key.fill(0);
  }
}
