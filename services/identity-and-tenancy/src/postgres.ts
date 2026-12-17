import type { GrantBinding, GrantRecord, GrantWriter } from '@rmz/auth-rbac';
import { authority, commandHeaders, type Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import { withRecords } from '@rmz/db-core';
import { ServiceError, type DurableContext, type GatewayCall, type PersistenceOptions } from '@rmz/service-runtime';
import { limitsFor } from './factor-limits.ts';
import { acknowledgeOtp, adminCandidate, checkPassword, takeOtpIntent } from './authority.ts';
import { createState, key, type Options, type Site } from './state.ts';
import { isVisitorGrant } from './visitor.ts';

export function postgresAdapters(options: Options, persistence: PersistenceOptions) {
  const { pool } = persistence;
  const root = Buffer.from(persistence.key);
  const now = options.clock ?? Date.now;

  // Writer lookups never take a session, grant or permission from an old
  // service instance. No recursive call to the gateway verifier under the lock.
  async function current(actor: Authority, candidates: Authority[]) {
    return withRecords(pool, actor, domain.name, root, async records => {
      if (!records.set<string>('initialized').has('accounts')) return [];
      const state = createState(options, records);
      const active: GrantRecord[] = [];
      for (const binding of candidates) {
        const match = state.lookup(binding);
        if (match) active.push(match);
      }
      return active;
    });
  }
  const writer: GrantWriter = async (binding, signal) => {
    const parsed = authority.safeParse({ ...binding, permissions: [] });
    if (!parsed.success || signal.aborted || parsed.data.role === 'bootstrap' ||
      parsed.data.tenant === 'identity-vault' || parsed.data.campus === 'identity-vault') return null;
    const [record] = await current(parsed.data, [parsed.data]);
    return signal.aborted ? null : record ?? null;
  };

  async function resourceGrants(primary: GrantBinding, signal: AbortSignal) {
    const parsed = authority.safeParse({ ...primary, permissions: [] });
    if (!parsed.success || signal.aborted || parsed.data.role !== 'employee' || parsed.data.shiftId ||
      parsed.data.tenant === 'identity-vault' || parsed.data.campus === 'identity-vault') return [];
    const grants = await withRecords(pool, parsed.data, domain.name, root, async records => {
      if (signal.aborted || !records.set<string>('initialized').has('accounts')) return [];
      return createState(options, records).refreshResources(parsed.data);
    });
    if (signal.aborted || !grants.length) return [];
    const active = await current(parsed.data, grants.map(record => record.authority));
    return signal.aborted ? [] : grants.flatMap(row => {
      const fresh = active.find(candidate => candidate.authority.grantId === row.authority.grantId &&
        candidate.authority.grantVersion === row.authority.grantVersion);
      return fresh ? [{ ...row, ...fresh }] : [];
    });
  }

  async function parkingGrant(primary: GrantBinding, signal: AbortSignal) {
    const parsed = authority.safeParse({ ...primary, permissions: [] });
    if (!parsed.success || signal.aborted || parsed.data.role !== 'visitor' || parsed.data.shiftId ||
      parsed.data.tenant === 'identity-vault' || parsed.data.campus === 'identity-vault') return null;
    const grant = await withRecords(pool, parsed.data, domain.name, root, async records => {
      if (signal.aborted || !records.set<string>('initialized').has('accounts')) return null;
      return createState(options, records).refreshParking(parsed.data);
    });
    if (signal.aborted || !grant) return null;
    const current = await writer(grant.authority, signal);
    return isVisitorGrant(current) && current.kind === 'VISIT_PARKING_PAYMENT' &&
      current.parentGrantId === primary.grantId ? current : null;
  }

  function scoped(state: DurableContext): Options {
    return {
      ...options,
      onSession(grants, completion) {
        if (!options.onSession) return;
        const candidates = grants.map(g => g.authority);
        state.afterCommit(async () => {
          const active = await current(candidates[0], candidates);
          if (active.length) await options.onSession?.(active, completion);
        });
      },
    };
  }

  // Closed, targeted worker. A request cannot select its actor or supply an OTP.
  async function deliver(site: Site, challengeId: string) {
    if (!options.sendOtp) return;
    const actor: Authority = { ...site, principal: 'identity-sender', role: 'identity-sender',
      resource: challengeId, sessionId: challengeId, grantId: 'identity-otp', grantVersion: 1, permissions: [] };
    const message = await withRecords(pool, actor, domain.name, root, async records => {
      const intent = await takeOtpIntent(records, challengeId, now(), uid => limitsFor(records, root, uid));
      if (!intent) return;
      const workEmail = records.map<string, string>('contacts').get(key(site, intent.uid));
      return workEmail ? { ...intent, workEmail } : intent;
    });
    if (!message) return;
    let delivered = false;
    try {
      if (now() < message.expiresAt) {
        await options.sendOtp(message);
        delivered = true;
      }
    } finally {
      await withRecords(pool, actor, domain.name, root, async records => {
        await acknowledgeOtp(records, challengeId, now(), delivered, uid => limitsFor(records, root, uid));
      });
    }
  }
  function load(state: DurableContext, uid: string) {
    return limitsFor(state, root, uid, state);
  }

  // Resolve only the current verifier's salt inside a read transaction. The
  // expensive password hash runs after release and before the command lock.
  async function preflight(call: GatewayCall) {
    const op = domain.operations.verifySignIn;
    const parsed = op.input.safeParse(call.input);
    if (!parsed.success || parsed.data.proof.kind !== 'ADMIN' || call.domain !== domain.name ||
      call.authority !== undefined || call.tenant === 'identity-vault' || call.campus === 'identity-vault' ||
      !commandHeaders.safeParse({ 'x-tenant-id': call.tenant, 'x-campus-id': call.campus,
        'x-correlation-id': call.correlationId, 'idempotency-key': call.operationId }).success) return;
    const { proof } = parsed.data;
    const actor: Authority = { tenant: call.tenant, campus: call.campus, principal: 'bootstrap', role: 'bootstrap',
      resource: 'bootstrap', sessionId: 'bootstrap', grantId: 'bootstrap', grantVersion: 0, permissions: [op.permission] };
    try {
      if (!await persistence.verify(structuredClone(actor), op.permission)) throw new ServiceError('FORBIDDEN');
      const uid = await withRecords(pool, actor, domain.name, root, async records => {
        const account = adminCandidate(records, proof, now());
        if (!account) return;
        const limits = await limitsFor(records, root, account);
        if (limits.failures.filter(time => now() - time < 600000).length >= 5) return;
        return account;
      });
      const salt = options.accounts?.find(a => a.uid === uid)?.passwordVerifier?.salt ??
        options.registrations?.find(r => r.tenant === call.tenant && r.campus === call.campus &&
          r.firstAdministrator?.uid === uid)?.firstAdministrator?.passwordVerifier.salt;
      if (uid && salt) return await checkPassword(uid, proof.challengeId, proof.password, salt);
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      throw new ServiceError('UNAVAILABLE');
    }
  }
  return { writer, resourceGrants, parkingGrant, deliver, scoped, load, preflight };
}
