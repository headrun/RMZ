import { randomUUID } from 'node:crypto';
import type { Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import { z } from 'zod';
import { matches, type GrantBinding, type GrantRecord } from '../../../packages/auth-rbac/src/grant.ts';
import { ServiceError } from '../../../packages/service-runtime/src/index.ts';
import type { companyMembers } from '../../../services/identity-and-tenancy/src/company-members.ts';
import type { createPostgresService, Options } from '../../../services/identity-and-tenancy/src/index.ts';
import type { MemberIdentity } from '../auth/store.ts';
import { isCompanyRecipient } from '../edge/otp.ts';
import { memberSession } from '../runtime/grants.ts';

type HostCheck = (signal: AbortSignal) => Promise<boolean>;
type Dependencies = {
  site: { tenant: string; campus: string };
  directory: Awaited<ReturnType<typeof companyMembers>>;
  login(ids: readonly string[], callbacks: Pick<Options, 'onSession' | 'sendOtp'>,
    isCurrent?: () => Promise<boolean>): ReturnType<typeof createPostgresService>;
  adminEnabled: boolean;
  hostCheck(current: HostCheck, signal?: AbortSignal): () => Promise<boolean>;
  tenantBinding(sessionId: string, signal?: AbortSignal): Promise<GrantBinding>;
  issueCode(target: { uid: string; resourceId: string; grantId: string; level: 1 }, tenantSessionId: string,
    operationId: string, current: HostCheck, signal?: AbortSignal): Promise<Output<'issueLoginCode'>>;
  revokeSession(binding: GrantBinding): Promise<void>;
};
const uuid = z.uuidv4();
const displayName = (id: string) => 'Employee ' + id.slice(0, 8).toUpperCase();
const operations = domain.operations;
function refuse(): never { throw new ServiceError('FORBIDDEN'); }

/** The caller authenticates the browser and binds the recipient. The directory
 * resolves every assignment under S01's lock. No input selects a grant. */
export function memberFactor({ site, directory, login, adminEnabled, hostCheck, tenantBinding,
  issueCode, revokeSession }: Dependencies): MemberIdentity {
  async function employer(sessionId: string, signal?: AbortSignal) {
    if (!adminEnabled || !uuid.safeParse(sessionId).success) return refuse();
    return tenantBinding(sessionId, signal);
  }

  async function current(principal: string, sessionId: string, signal?: AbortSignal, touch = false) {
    if (!uuid.safeParse(principal).success || !uuid.safeParse(sessionId).success) return null;
    return directory.current(principal, sessionId, signal, touch);
  }

  async function verify(ids: string[], proof: { kind: 'OTP'; challengeId: string; otp: string } |
    { kind: 'CODE'; code: string }, isCurrent?: () => Promise<boolean>) {
    const correlationId = randomUUID();
    const operationId = randomUUID();
    let attached: GrantRecord | undefined;
    const service = login(ids, {
      onSession(records, completion) {
        const { result } = completion;
        const [record] = records;
        if (ids.length !== 1 || records.length !== 1 || !uuid.safeParse(result.uid).success ||
          completion.tenant !== site.tenant || completion.campus !== site.campus ||
          completion.operationId !== operationId || completion.correlationId !== correlationId ||
          record.authority.grantId !== ids[0] || record.authority.principal !== result.uid ||
          record.authority.sessionId !== result.sessionId) return;
        attached = record;
      },
    }, isCurrent);
    const { result } = operations.verifySignIn.output.parse(await service.dispatch({
      domain: domain.name, operation: 'verifySignIn', ...site, correlationId, operationId, input: { proof },
    }));
    if (result.state === 'REVIEW' && proof.kind === 'OTP' && !ids.length && !attached) return result;
    if (result.state !== 'SIGNED_IN' || !attached) throw new ServiceError('UNKNOWN_OUTCOME');
    const record = await current(result.uid, result.sessionId);
    if (!record || !matches(attached.authority, record.authority)) throw new ServiceError('UNKNOWN_OUTCOME');
    return { state: 'SIGNED_IN' as const, record };
  }

  return {
    async request(address, deliver) {
      const workEmail = address.trim().toLowerCase();
      if (!isCompanyRecipient(workEmail)) return refuse();
      let delivered: string | undefined;
      const service = login(await directory.forAddress(workEmail), {
        async sendOtp({ uid, challengeId, otp, expiresAt, workEmail: recipient }) {
          if (delivered || !uuid.safeParse(uid).success || recipient?.trim().toLowerCase() !== workEmail) return refuse();
          await deliver({ challengeId, otp, expiresAt });
          delivered = challengeId;
        },
      });
      const result = operations.requestOtp.output.parse(await service.dispatch({
        domain: domain.name, operation: 'requestOtp', ...site, correlationId: randomUUID(), operationId: randomUUID(),
        input: { target: { kind: 'DOMAIN', workEmail } },
      }));
      if (delivered !== result.challengeId) throw new ServiceError('UNAVAILABLE');
    },
    async verify({ challengeId, otp }, host) {
      const ids = await directory.forChallenge(challengeId);
      return verify(ids, { kind: 'OTP', challengeId, otp }, host && hostCheck(host));
    },
    current,
    async currentWithDirectory(scope, signal) {
      if (!memberSession(scope)) return null;
      const { principal, sessionId } = scope;
      if (!uuid.safeParse(principal).success || !uuid.safeParse(sessionId).success) return null;
      const result = await directory.currentWithDirectory(principal, sessionId, signal);
      if (!result || signal.aborted) return null;
      // Do not make an earlier directory a source for later writer checks.
      let consumed = false;
      return {
        record: result.record,
        takeDirectory(session, check) {
          if (consumed || scope !== session || signal !== check || check.aborted ||
            !memberSession(scope) || scope.principal !== principal || scope.sessionId !== sessionId) return refuse();
          consumed = true;
          return result.directory;
        },
      };
    },
    async profile(principal, sessionId, signal) {
      const record = await current(principal, sessionId, signal);
      return record ? { displayName: displayName(record.authority.resource) } : null;
    },
    async revoke(principal, sessionId) {
      const record = await current(principal, sessionId);
      if (record) await revokeSession(record.authority);
    },
    async roster(tenantSessionId, signal) {
      const rows = await directory.roster(await employer(tenantSessionId, signal), signal);
      return rows.map(row => ({ ...row, displayName: displayName(row.employmentId) }));
    },
    directory: directory.directory,
    async findEmploymentIdForDuty(address, signal) {
      const email = address.trim().toLowerCase();
      if (!isCompanyRecipient(email)) return;
      return directory.findEmploymentIdForDuty(email, signal);
    },
    async codeTarget(tenantSessionId, employmentId, signal) {
      const target = await directory.codeTarget(await employer(tenantSessionId, signal), employmentId, signal);
      if (!target || target.workEmail && !isCompanyRecipient(target.workEmail)) return null;
      const { principal, workEmail } = target;
      return { principal, ...(workEmail && { workEmail }) };
    },
    async issueEmployerCode(tenantSessionId, employmentId, operationId, host, signal) {
      const target = await directory.codeTarget(await employer(tenantSessionId, signal), employmentId, signal);
      if (!target || target.workEmail && !isCompanyRecipient(target.workEmail)) return refuse();
      const { principal, grantId, level } = target;
      return issueCode({ uid: principal, resourceId: employmentId, grantId, level }, tenantSessionId, operationId, host, signal);
    },
    async verifyEmployerCode(principal, code, host, signal) {
      if (!adminEnabled || typeof host !== 'function' || signal?.aborted) return refuse();
      const ids = await directory.forCode(principal);
      const result = await verify(ids, { kind: 'CODE', code }, hostCheck(host, signal));
      if (result.state !== 'SIGNED_IN' || result.record.authority.principal !== principal) return refuse();
      return result.record;
    },
  };
}
