import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Output } from '@rmz/contracts';
import { id, type Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import { z } from 'zod';
import { checkGrant, grantVersionKey, type GrantRecord } from '../../../packages/auth-rbac/src/grant.ts';
import { withScope } from '../../../packages/db-core/src/index.ts';
import { isCompanyRecipient, isStaffPortal } from '../edge/otp.ts';
import { grants as portalGrants, selectsDuty, staffGrantId } from '../runtime/grants.ts';
import type { CampusSession } from '../runtime/types.ts';
import { activeStaff, activeStaffByPrincipal, activeStaffAtWriter, staffDirectory, type StaffDuty } from '../staff/registry.ts';
import type { GuestLinkAssignment } from '../visits/index.ts';
import { cookieRouter } from './routing.ts';

export interface CodeMessage {
  staffGrantId?: string;
  to: string;
  code: string;
  portal: string;
  expiresInMinutes: number;
}

type Deliver = (message: { challengeId: string; otp: string; expiresAt: number }) => Promise<void>;

export type DirectoryRead = (session: CampusSession | undefined, signal: AbortSignal) =>
  Awaited<ReturnType<MemberIdentity['directory']>>;

export interface MemberIdentity {
  request(workEmail: string, deliver: Deliver): Promise<void>;
  verify(proof: { challengeId: string; otp: string }, current?: (signal: AbortSignal) => Promise<boolean>):
    Promise<{ state: 'REVIEW'; caseId: string } | { state: 'SIGNED_IN'; record: GrantRecord }>;
  current(principal: string, sessionId: string, signal?: AbortSignal, touch?: boolean): Promise<GrantRecord | null>;
  currentWithDirectory(session: CampusSession, signal: AbortSignal):
    Promise<{ record: GrantRecord; takeDirectory: DirectoryRead } | null>;
  revoke(principal: string, sessionId: string): Promise<void>;
  codeTarget(tenantSessionId: string, employmentId: string, signal: AbortSignal):
    Promise<{ principal: string; workEmail?: string } | null>;
  issueEmployerCode(tenantSessionId: string, employmentId: string, operationId: string,
    current: (signal: AbortSignal) => Promise<boolean>, signal?: AbortSignal): Promise<Output<'issueLoginCode'>>;
  verifyEmployerCode(principal: string, code: string, current: (signal: AbortSignal) => Promise<boolean>,
    signal?: AbortSignal): Promise<GrantRecord>;
  profile(principal: string, sessionId: string, signal?: AbortSignal): Promise<{ displayName: string } | null>;
  roster(tenantSessionId: string, signal?: AbortSignal): Promise<{
    employmentId: string; version: number; displayName: string; status: 'ACTIVE' | 'DEPARTED';
    principal?: string; codeEligible?: boolean;
  }[]>;
  findEmploymentIdForDuty(workEmail: string, signal: AbortSignal): Promise<string | undefined>;
  directory(signal: AbortSignal): Promise<{
    principal: string; tenant: string; campus: string; grantId: string; grantVersion: number;
    employmentId: string; hasWorkEmail: boolean; level: 1 | 2; grantStartsAtMs: number; grantEndsAtMs?: number;
  }[]>;
}

export interface IdentityFactor {
  members?: MemberIdentity;
  nominee?: {
    workEmail: string; principal: string; grantId: string;
    registration: { registrationRef: string; firstAdminRef: string };
    request(deliver: Deliver): Promise<void>;
    verify(proof: { challengeId: string; otp: string; password?: string; totp?: string }): Promise<Verified>;
  };
  request(portal: string, deliver: Deliver): Promise<void>;
  verify(portal: string, proof: {
    challengeId: string; otp: string; password?: string; totp?: string;
  }): Promise<{ sessionId: string; principal: string }>;
  issueEmployerCode(tenantSessionId: string, operationId: string, current: (signal: AbortSignal) => Promise<boolean>,
    signal?: AbortSignal): Promise<Output<'issueLoginCode'>>;
  verifyEmployerCode(code: string, current: (signal: AbortSignal) => Promise<boolean>,
    signal?: AbortSignal): Promise<{ sessionId: string; principal: string }>;
  current(portal: string, sessionId: string, signal?: AbortSignal, touch?: boolean, principal?: string): Promise<boolean>;
  revoke(portal: string, sessionId: string): Promise<void>;
  stepUp(portal: string, sessionId: string, totp: string, signal?: AbortSignal): Promise<boolean>;
}

export interface PilotAuthOptions {
  pool: Pool;
  secret: string;
  email: string;
  memberDomain?: 'headrun.com';
  staffEnabled?: true;
  firstAdministratorEmail?: string;
  portals: Readonly<Record<string, string>>;
  campus?: string;
  origin?: string;
  identity: IdentityFactor;
  sendCode(message: CodeMessage): Promise<void>;
}

// This server-only routing hint survives object spread, never JSON. The
// browser itself must always present an authenticated credential.
const subject = Symbol('pilot-member-subject');
const admin = Symbol('pilot-admin-scope');
export function adminScope(session: PilotSession): Authority | undefined {
  return session[admin];
}
export interface PilotSession {
  [subject]?: string;
  [admin]?: Authority;
  staff?: StaffDuty;
  guestLink?: GuestLinkAssignment;
  evaluator?: true;
  sessionId: string;
  principal: string;
  tenant: 'headrun';
  campus: string;
  portal: string;
  role: string;
  mfaVerified: boolean;
  expiresAt: string;
  expiresAtMs: number;
  idleUntilMs: number;
  portals: readonly string[];
}

export type ExpectedSession = Pick<PilotSession, 'portal' | 'mfaVerified' | 'expiresAtMs'>
  & Partial<Pick<PilotSession, 'principal' | 'staff' | 'guestLink' | typeof subject>>;

type Account = { revision: number; disabled: boolean };
type Challenge = {
  delivery_id: string; verifier: Buffer | null; identity_challenge: string | null; revision: number; intent: 'register' | 'login';
};
type Context = { db: PoolClient; now: number; actor: Authority };
type StoredSession = { session_id: string; principal: string; expires_at: Date; mfa_verified: boolean };
type BrowserCredentials = ReadonlyMap<string, string>;
const conflict = { state: 'CONFLICT' } as const;
type Verified = { sessionId: string; principal: string; staff?: StaffDuty };
const minute = 60_000;
const emailAddress = z.email().max(254);
const nominated = (actor: Authority) => actor.principal.startsWith('tenant-');
const member = (actor: Authority) => actor.principal.startsWith('member-');
const customerOnly = Object.freeze(['customer']);

function verifiedMember(record: GrantRecord | null): Verified | null {
  if (!record || record.level !== 1 || record.adminAccount || record.mfaVerified) return null;
  const authority = checkGrant(record, Date.now());
  const { principal, sessionId } = authority;
  if (authority.tenant !== 'headrun' || authority.campus !== 'headrun-pilot' ||
      authority.role !== 'employee' || authority.shiftId || authority.grantVersion !== 1 ||
      !z.uuid().safeParse(principal).success || !z.uuid().safeParse(sessionId).success) return null;
  return { principal, sessionId };
}

function privileged(actor: Authority) {
  return ['admin', 'tenant'].includes(actor.resource) || ['site-admin', 'tenant-admin'].includes(actor.role);
}

async function account({ db }: Context) {
  const { rows } = await db.query<Account>(
    'SELECT revision, disabled FROM pilot_auth.accounts FOR UPDATE');
  return rows[0] as Account | undefined;
}

// All writers take the same account transaction lock before consulting these
// bounded sliding windows. A different portal or process cannot reset them.
async function withinLimit({ db, now }: Context, bucket: string, limit: number, duration: number, charge = true) {
  const { rows } = await db.query<{ events: string[] }>(
    'SELECT events FROM pilot_auth.limits WHERE bucket=$1', [bucket]);
  const events = (rows[0]?.events ?? []).map(Number).filter(time => time > now - duration);
  if (events.length >= limit) return false;
  if (charge) {
    events.push(now);
    await db.query(`INSERT INTO pilot_auth.limits (bucket,events,expires_at)
      VALUES ($1,$2,$3) ON CONFLICT (tenant,campus,subject,bucket)
      DO UPDATE SET events=excluded.events, expires_at=excluded.expires_at`, [bucket, events, new Date(now + duration)]);
  }
  return true;
}

export function createPilotStore(options: PilotAuthOptions, origin: string) {
  const { pool, secret, sendCode, identity } = options;
  const campus = id.parse(options.campus ?? 'headrun-pilot');
  if (campus !== 'headrun-pilot') throw new Error('Unsupported pilot campus');
  if (!identity) throw new Error('Pilot identity authority required');
  const email = options.email.trim().toLowerCase();
  if (!emailAddress.safeParse(email).success || !/^(?:[a-f\d]{64}|[\w-]{43}|[\w+/]{43}=)$/i.test(secret)
      || typeof sendCode !== 'function') throw new Error('Invalid pilot credentials or transport');
  const digest = (label: string, ...values: string[]) => createHmac('sha256', secret)
    .update(JSON.stringify(['headrun-auth-v1', origin, campus, label, ...values])).digest();
  const hash = (label: string, ...values: string[]) => digest(label, ...values).toString('hex');
  const principal = hash('tester', email);
  const members = options.memberDomain === 'headrun.com' ? identity.members : undefined;
  if (options.memberDomain !== undefined && !members) throw new Error('Invalid pilot member configuration');
  if (options.staffEnabled !== undefined && (options.staffEnabled !== true || !members))
    throw new Error('Invalid pilot staff configuration');
  const staffEnabled = options.staffEnabled === true;
  const supportsMember = (portal: string) => !!members && (portal === 'customer' || (staffEnabled && isStaffPortal(portal)));
  const first = options.firstAdministratorEmail;
  const nominee = first === undefined ? undefined : identity.nominee;
  if (first !== undefined && (!members || !nominee || !isCompanyRecipient(first) || first === email ||
      nominee.workEmail !== first || !z.uuid().safeParse(nominee.principal).success || !id.safeParse(nominee.grantId).success))
    throw new Error('Invalid first administrator');
  const tenantSubject = nominee && 'tenant-' + hash('tenant-nominee', nominee.workEmail, nominee.principal, nominee.grantId);
  const cookies = cookieRouter(principal, portal => supportsMember(portal) || (!!nominee && portal === 'tenant'),
    (portal, kind) => digest('member-cookie-v1', portal, kind, principal));
  const grants = new Map<string, Authority>();
  for (const [portal, role] of Object.entries(options.portals)) {
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(portal) || !id.safeParse(role).success)
      throw new Error('Invalid pilot portal assignment');
    const actor: Authority = {
      principal, tenant: 'headrun', campus, role, resource: portal, sessionId: 'bootstrap',
      grantId: 'bootstrap', grantVersion: 1, permissions: [],
    };
    if (privileged(actor) && !((portal === 'admin' && role === 'site-admin')
      || (portal === 'tenant' && role === 'tenant-admin'))) throw new Error('Invalid privileged assignment');
    actor.grantId = hash('assignment', principal, portal, role);
    grants.set(portal, actor);
  }
  if (grants.get('customer')?.role !== 'employee') throw new Error('Customer employee assignment required');
  const portals = Object.freeze([...grants.keys()]);

  function identityPrincipal(actor: Authority) {
    if (member(actor)) return;
    if (nominated(actor)) return nominee!.principal;
    if (actor.resource === 'customer') return 'pilot-employee';
    if (privileged(actor)) return 'pilot-administrator';
  }

  function assignment(portal: string, owner: string) {
    const invited = grants.get(portal);
    if (!invited || owner === principal) return invited;
    if (owner === tenantSubject) {
      if (portal !== 'tenant' || invited.role !== 'tenant-admin') return;
    } else if (!supportsMember(portal) || !/^member-[a-f0-9]{64}$/.test(owner)) return;
    return { ...invited, principal: owner, grantId: hash('assignment', owner, portal, invited.role) };
  }

  // The subject and RLS binding continue to identify the invitation and
  // portal. For multi-duty sessions the principal column is a keyed marker,
  // first for the unassigned session and then for one exact operator/shift.
  // A legacy cookie has neither marker and requires a fresh sign-in.
  const unassigned = (actor: Authority, sessionId: string) =>
    hash('unassigned-duty', actor.grantId, sessionId);
  function dutyChoices(actor: Authority, session: CampusSession) {
    return portalGrants(session).filter(({ authority, sessionActive, grantActive }) =>
      sessionActive && grantActive && authority.shiftId && authority.tenant === actor.tenant &&
      authority.campus === actor.campus && authority.sessionId === session.sessionId)
      .map(({ authority }) => ({
        grantId: authority.grantId,
        marker: hash('selected-duty', actor.grantId, session.sessionId,
          grantVersionKey(authority), String(authority.grantVersion)),
      }));
  }
  const dutyProof = (duty: StaffDuty) => digest('staff-duty', staffGrantId(duty), duty.principal, duty.employmentId,
    duty.portal, duty.role, duty.resource, String(duty.revision), String(duty.startsAtMs), String(duty.endsAtMs));
  const storedDuty = (duty: StaffDuty) => duty.principal + '.' + dutyProof(duty).toString('hex');
  const employeeId = (value: string) => value.split('.')[0];

  function validPrincipal(actor: Authority, row: StoredSession, duty?: StaffDuty) {
    const portal = actor.resource;
    if (member(actor)) {
      if (portal === 'customer') return !duty && z.uuid().safeParse(row.principal).success;
      return !!duty && duty.portal === portal && row.principal === storedDuty(duty);
    }
    if (!selectsDuty({ portal })) return row.principal === (identityPrincipal(actor) ?? principal);
    if (row.principal === unassigned(actor, row.session_id)) return true;
    return dutyChoices(actor, {
      portal, sessionId: row.session_id, mfaVerified: row.mfa_verified, expiresAtMs: row.expires_at.getTime(),
    }).some(choice => choice.marker === row.principal);
  }

  async function transaction<T>(scope: string | Authority, work: (context: Context) => Promise<T>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const actor = typeof scope === 'string' ? grants.get(scope) : scope;
    if (!actor) throw new Error('Unknown pilot portal');
    return withScope(pool, actor, async db => {
      // Includes pre-registration, when there is no account row to lock yet.
      await db.query(`SELECT set_config('pilot.session_lookup','',true),
        pg_advisory_xact_lock(hashtextextended($1,0))`, [actor.principal]);
      signal?.throwIfAborted();
      const { rows } = await db.query<{ now: Date }>('SELECT clock_timestamp() AS now');
      const result = await work({ db, actor, now: rows[0].now.getTime() });
      signal?.throwIfAborted();
      return result;
    });
  }

  const accepts = (row: Account | undefined, actor: Authority, intent: Challenge['intent']) =>
    nominated(actor) ? intent === 'login' && !row?.disabled
      : member(actor) ? !row?.disabled && (actor.resource === 'customer' || (!!row && intent === 'login'))
      : intent === 'register' ? !row && actor.resource === 'customer'
      : !!row && !row.disabled;

  // Charge the source across addresses and portals before route selection.
  // The per-subject lock then independently enforces send and failure limits.
  function sourceAllowed(portal: string, ip: string, action: 'request' | 'verify') {
    return transaction(portal, async context => {
      await context.db.query('DELETE FROM pilot_auth.limits WHERE expires_at <= clock_timestamp()');
      return withinLimit(context, hash(action + '-source', ip), action === 'request' ? 30 : 60, 15 * minute);
    });
  }

  async function reserve(portal: string, address: string, intent: Challenge['intent'], previous: string | undefined,
    ip: string, companyCode?: string) {
    const recipient = address.trim().toLowerCase();
    const invited = timingSafeEqual(digest('tester', recipient), Buffer.from(principal, 'hex'));
    const administrator = tenantSubject && portal === 'tenant' && recipient === first;
    const ownerId = administrator ? tenantSubject : !invited && supportsMember(portal)
      ? 'member-' + hash('member', recipient) : principal;
    const scope = assignment(portal, ownerId)!;
    const fresh = cookies.challenge(portal, ownerId);
    // Reject non-ASCII and control characters before normalization, including
    // Unicode case folds which would otherwise produce a different address.
    if (!await sourceAllowed(portal, ip, 'request') || !/^[ -~]+$/.test(address) ||
        (!invited && !administrator && (!member(scope) || !isCompanyRecipient(recipient))) ||
        (companyCode !== undefined && (portal !== 'customer' || intent !== 'register' ||
          companyCode.trim().toLowerCase() !== scope.tenant))) return { browser: fresh.browser };
    let duty: StaffDuty | undefined;
    if (member(scope) && portal !== 'customer') {
      // This lookup can suppress a delivery, never create an assignment.
      // Require the employee's own prior customer registration as well.
      if (intent !== 'login') return { browser: fresh.browser };
      const signal = AbortSignal.timeout(10_000);
      const employment = await members!.findEmploymentIdForDuty(recipient, signal);
      duty = employment ? await activeStaff(pool, members!, employment, portal, signal) : undefined;
      if (!duty || duty.portal !== portal) return { browser: fresh.browser };
    }
    const code = member(scope) || identityPrincipal(scope) ? undefined : String(randomInt(1_000_000)).padStart(6, '0');
    const delivery = randomUUID();
    const allowed = await transaction(scope, async context => {
      const { db, actor } = context;
      if (member(actor)) await db.query('DELETE FROM pilot_auth.limits WHERE expires_at <= clock_timestamp()');
      const owner = await account(context);
      if (!accepts(owner, actor, intent)) return false;
      const recent = await db.query(`SELECT 1 FROM pilot_auth.challenges
        WHERE issued_at > clock_timestamp() - interval '60 seconds'`);
      if (recent.rowCount || !await withinLimit(context, hash('sends'), 12, 15 * minute)) return false;
      await db.query('DELETE FROM pilot_auth.challenges');
      await db.query(`INSERT INTO pilot_auth.challenges
        (revision,intent,delivery_id,browser_hash,verifier) VALUES ($1,$2,$3,$4,$5)`,
      [owner?.revision ?? 0, intent, delivery, hash('browser', portal, fresh.secret),
        code ? digest('otp', portal, delivery, code) : duty ? dutyProof(duty) : null]);
      return true;
    });
    if (!allowed) return { browser: cookies.challenge(portal, ownerId, previous).browser };
    // The challenge is inert until this exact delivery is acknowledged. Never
    // retain plaintext mail, replay an uncertain send or hold SQL over I/O.
    const deliver = async () => {
      let challengeId: string | undefined;
      if (code) {
        await sendCode({ to: email, portal, code, expiresInMinutes: 5 });
      } else {
        // S01 owns the employee OTP and all three administrator factors.
        // Never emit a second code or downgrade a failed proof.
        const send: Deliver = async message => {
          if (challengeId || !z.uuid().safeParse(message.challengeId).success || !/^\d{6}$/.test(message.otp)
            || !Number.isSafeInteger(message.expiresAt) || message.expiresAt <= Date.now())
            throw new Error('Invalid identity delivery');
          if (duty && !await activeStaffAtWriter(pool, duty)) throw new Error('Inactive staff assignment');
          challengeId = message.challengeId;
          await sendCode({ to: recipient, portal, code: message.otp, expiresInMinutes: 5,
            ...(duty && { staffGrantId: staffGrantId(duty) }) });
        };
        if (member(scope)) await members!.request(recipient, send);
        else if (nominated(scope)) await nominee!.request(send);
        else await identity.request(portal, send);
        if (!challengeId) return;
      }
      await transaction(scope, async ({ db }) => {
        await db.query(`UPDATE pilot_auth.challenges SET delivered=true, identity_challenge=$2
          WHERE delivery_id=$1 AND expires_at > clock_timestamp()`, [delivery, challengeId ?? null]);
      });
    };
    return { browser: fresh.browser, deliver };
  }

  function compatible(owner: string, credentials: BrowserCredentials) {
    for (const [portal, value] of credentials) {
      if (cookies.open(portal, 'session', value)?.subject !== owner) return false;
    }
    return true;
  }

  const failures = hash('failures');
  async function issue({ db, actor }: Context, revision: number, { sessionId, principal: uid, staff }: Verified) {
    const credential = cookies.session(actor.resource, actor.principal);
    const stored = staff ? storedDuty(staff) : selectsDuty({ portal: actor.resource }) ? unassigned(actor, sessionId) : uid;
    const { rows: [previous] } = await db.query<{ session_id: string; principal: string }>(
      'DELETE FROM pilot_auth.sessions RETURNING session_id, principal');
    await db.query('DELETE FROM pilot_auth.challenges');
    await db.query(`INSERT INTO pilot_auth.sessions
      (revision,session_id,principal,credential_hash,mfa_verified,expires_at,idle_until)
      SELECT $1,$2,$3,$4,$5,deadline,least(deadline,clock_timestamp() + interval '15 minutes')
      FROM (SELECT least(clock_timestamp() + interval '8 hours',
        CASE WHEN $6 = 'visitor' THEN
          ((clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata'
        ELSE 'infinity'::timestamptz END) AS deadline) bounds`,
    [revision, sessionId, stored, hash('session', actor.resource, credential), privileged(actor), actor.resource]);
    return { credential, previous: previous && (member(actor) || previous.principal === identityPrincipal(actor))
      ? { sessionId: previous.session_id, principal: employeeId(previous.principal) } : undefined };
  }

  async function verify(portal: string, browser: string,
    proof: { code: string; totp?: string; password?: string }, ip: string, credentials: BrowserCredentials) {
    const binding = cookies.open(portal, 'challenge', browser);
    const scope = binding && assignment(portal, binding.subject);
    if (!binding || !scope || !await sourceAllowed(portal, ip, 'verify')) return null;
    const claimed = await transaction(scope, async context => {
      const { db, actor } = context;
      const owner = await account(context);
      const { rows } = await db.query<Challenge>(`SELECT delivery_id, verifier, identity_challenge, revision, intent
        FROM pilot_auth.challenges WHERE delivered AND NOT verifying AND browser_hash=$1
        AND expires_at > clock_timestamp() FOR UPDATE`, [hash('browser', portal, binding.secret)]);
      const row = rows[0];
      if (!row || row.revision !== (owner?.revision ?? 0) || !accepts(owner, actor, row.intent)
        || !await withinLimit(context, failures, 5, 10 * minute, false)) return null;
      const uid = identityPrincipal(actor);
      if (uid || member(scope)) {
        const operational = member(scope) && portal !== 'customer';
        if (!row.identity_challenge || (operational ? row.verifier?.length !== 32 : !!row.verifier)) return null;
        const elevated = privileged(actor);
        if (elevated ? !proof.totp || !proof.password : proof.totp || proof.password) return null;
        await db.query('UPDATE pilot_auth.challenges SET verifying=true');
        return { delivery: row.delivery_id, challengeId: row.identity_challenge, revision: row.revision,
          intent: row.intent, uid, elevated, staffProof: row.verifier };
      }
      if (!owner || row.identity_challenge || !row.verifier ||
        !timingSafeEqual(row.verifier, digest('otp', portal, row.delivery_id, proof.code))) {
        await withinLimit(context, failures, 5, 10 * minute);
        return null;
      }
      if (!compatible(actor.principal, credentials)) {
        await db.query('DELETE FROM pilot_auth.challenges');
        return conflict;
      }
      return issue(context, owner.revision, { sessionId: randomUUID(), principal });
    });
    if (!claimed) return null;
    if ('credential' in claimed) return claimed.credential;
    if ('state' in claimed) return claimed;

    const confirm = async (context: Context) => {
      const owner = await account(context);
      if ((owner?.revision ?? 0) !== claimed.revision || !accepts(owner, context.actor, claimed.intent)) return false;
      const active = await context.db.query(`SELECT 1 FROM pilot_auth.challenges WHERE verifying
        AND delivery_id=$1 AND identity_challenge=$2 AND expires_at > clock_timestamp()`,
      [claimed.delivery, claimed.challengeId]);
      return active.rowCount === 1;
    };

    // Release the pilot connection before entering S01. A concurrent logout,
    // disable or replacement request fences issuance at the second transaction.
    let verified: Verified;
    try {
      const input = { challengeId: claimed.challengeId, otp: proof.code };
      if (member(scope)) {
        const result = await members!.verify(input, signal => transaction(scope, confirm, signal));
        if (result.state === 'REVIEW') {
          if (portal !== 'customer' || !z.uuid().safeParse(result.caseId).success) throw new Error('Invalid review reference');
          return transaction(scope, async context => {
            if (!await confirm(context)) return null;
            await context.db.query('DELETE FROM pilot_auth.challenges');
            return compatible(scope.principal, credentials) ? { state: 'REVIEW' as const, caseId: result.caseId } : conflict;
          });
        }
        const active = verifiedMember(result.record);
        if (!active) throw new Error('Invalid member session');
        verified = active;
        if (claimed.staffProof) {
          try {
            const duty = await activeStaffByPrincipal(pool, members!, active.principal, portal, AbortSignal.timeout(10_000));
            if (!duty || duty.principal !== active.principal || duty.portal !== portal ||
                !timingSafeEqual(claimed.staffProof, dutyProof(duty))) throw new Error('Inactive duty');
            verified.staff = duty;
          } catch (error) {
            await revoke(scope, active);
            throw error;
          }
        }
      } else {
        const factors = { ...input, ...(claimed.elevated && { password: proof.password, totp: proof.totp }) };
        verified = nominated(scope) ? await nominee!.verify(factors) : await identity.verify(portal, factors);
        if (!z.uuid().safeParse(verified.sessionId).success || verified.principal !== claimed.uid)
          throw new Error('Invalid identity session');
      }
    } catch (error) {
      const code = typeof error === 'object' && error && 'code' in error ? error.code : undefined;
      await transaction(scope, async context => {
        await withinLimit(context, failures, 5, 10 * minute);
        // Do not replay uncertain proofs. A definitive refusal permits a new
        // manual entry within the same challenge and attempt budget.
        if (code === 'UNAUTHENTICATED' || code === 'INVALID_INPUT' || code === 'FORBIDDEN')
          await context.db.query('UPDATE pilot_auth.challenges SET verifying=false WHERE delivery_id=$1',
            [claimed.delivery]);
      });
      return null;
    }

    return attach(scope, verified, credentials, async context => {
      if (!await confirm(context)) return null;
      return register(context, claimed.revision);
    });
  }

  // Registration commits with the first binding. Never overwrite an account
  // hidden by RLS, nor create an account for a pending verification case.
  async function register({ db, actor }: Context, revision: number) {
    if (revision) return revision;
    const inserted = await db.query(`INSERT INTO pilot_auth.accounts (subject) VALUES ($1)
      ON CONFLICT DO NOTHING`, [actor.principal]);
    return inserted.rowCount ? 1 : null;
  }

  function revoke(scope: Authority, verified: Verified) {
    return member(scope) ? members!.revoke(verified.principal, verified.sessionId)
      : identity.revoke(scope.resource, verified.sessionId);
  }

  async function attach(scope: Authority, verified: Verified, credentials: BrowserCredentials,
    confirm: (context: Context) => Promise<number | null>, signal?: AbortSignal) {
    if (!compatible(scope.principal, credentials)) {
      await revoke(scope, verified);
      return conflict;
    }
    const issued = await transaction(scope, async context => {
      const revision = await confirm(context);
      return revision === null ? null : issue(context, revision, verified);
    }, signal).catch(async error => {
      // No cookie was returned. Retire the verified session even if the local
      // writer lost its commit acknowledgement. Never replay the proof.
      await revoke(scope, verified);
      throw error;
    });
    if (!issued) {
      await revoke(scope, verified);
      return null;
    }
    if (issued.previous) await revoke(scope, issued.previous);
    return issued.credential;
  }

  // The identity writer owns the credential. The pilot writer grants exactly
  // one verification attempt for its keyed digest and account revision. Keep
  // this budget separate from email OTPs, so issuing a code never sends mail
  // or invalidates a pending email challenge.
  const employerBudget = (revision: number, code: string) =>
    'employer:' + hash('code-attempt', principal, String(revision), code);

  async function targetForCode(issuer: PilotSession, employmentId: string, signal: AbortSignal) {
    const target = await members?.codeTarget(issuer.sessionId, employmentId, signal);
    if (!target || !z.uuid().safeParse(target.principal).success) return;
    const { workEmail, principal: uid } = target;
    if (workEmail !== undefined && (!isCompanyRecipient(workEmail) || workEmail === email)) return;
    const owner = 'member-' + (workEmail ? hash('member', workEmail) : hash('code-only', uid));
    const scope = assignment('customer', owner)!;
    return transaction(scope, async context => {
      const row = await account(context);
      if (!row?.disabled) return { employmentId, owner, uid, revision: row?.revision ?? 0 };
    }, signal);
  }

  async function issueEmployerCode(issuer: PilotSession, operationId: string, signal: AbortSignal,
    employmentId?: string) {
    if (issuer.portal !== 'tenant' || issuer.role !== 'tenant-admin' || !issuer.mfaVerified ||
        issuer.tenant !== 'headrun' || issuer.campus !== campus || !z.uuid().safeParse(operationId).success)
      throw new Error('Invalid issuer');
    const issuerScope = assignment('tenant', issuer[subject] ?? principal);
    if (!issuerScope || issuer.principal !== identityPrincipal(issuerScope) ||
      (nominated(issuerScope) && !employmentId)) return null;
    const target = employmentId ? await targetForCode(issuer, employmentId, signal) : undefined;
    if (employmentId && !target) return null;
    const prefix = target ? 'member-code:' + hash('code-recipient', target.uid) + ':' : 'employer:';
    const pending = prefix + hash('code-issuance', principal, issuer.sessionId, operationId);
    const currentIssuer = async ({ db, actor }: Context) => {
      const { rows: [active] } = await db.query<{ revision: number; expires_at: Date }>(`
        SELECT revision, expires_at FROM pilot_auth.sessions s
        JOIN pilot_auth.accounts a USING (tenant,campus,subject,revision)
        WHERE session_id=$1 AND principal=$2 AND mfa_verified AND NOT disabled AND NOT revoked
          AND idle_until > clock_timestamp() AND expires_at > clock_timestamp() FOR UPDATE OF s,a`,
      [issuer.sessionId, identityPrincipal(actor)]);
      return active?.expires_at.getTime() === issuer.expiresAtMs ? active.revision : undefined;
    };
    const revision = await transaction(issuerScope, async context => {
      const active = await currentIssuer(context);
      if (!active) throw new Error('Inactive issuer');
      if (!await withinLimit(context, hash('code-issuance-operation', operationId), 1, 24 * 60 * minute)
        || !await withinLimit(context, hash('code-issuances'), 5, 15 * minute)) return null;
      // A deliberate rotation immediately retires the previous attempt budget.
      // A delayed acknowledgement may only activate its own pending issuance.
      await context.db.query('DELETE FROM pilot_auth.limits WHERE starts_with(bucket, $1)', [prefix]);
      await context.db.query(`INSERT INTO pilot_auth.limits (bucket,events,expires_at)
        VALUES ($1,'{}',clock_timestamp() + interval '30 seconds')`, [pending]);
      return active;
    }, signal);
    if (revision === null) return null;
    // S01 invokes this under its own writer lock. Check only the local
    // session and issuance here, including concurrent rotations and logout.
    const current = (check: AbortSignal) => transaction(issuerScope, async context => {
      if (await currentIssuer(context) !== revision) return false;
      const reserved = await context.db.query(`SELECT 1 FROM pilot_auth.limits
        WHERE bucket=$1 AND expires_at>clock_timestamp()`, [pending]);
      return reserved.rowCount === 1;
    }, check);
    const result = domain.operations.issueLoginCode.output.safeParse(target
      ? await members!.issueEmployerCode(issuer.sessionId, target.employmentId, operationId, current, signal)
      : await identity.issueEmployerCode(issuer.sessionId, operationId, current, signal));
    if (!result.success) throw new Error('Unconfirmed issuance');
    await transaction(issuerScope, async context => {
      if (await currentIssuer(context) !== revision) throw new Error('Issuer changed');
      const key = employerBudget(revision, result.data.code);
      const budget = target ? prefix + cookies.codeRoute(result.data.code, target.owner, target.uid, target.revision)
        + ':' + key : key;
      const updated = await context.db.query(`UPDATE pilot_auth.limits
        SET bucket=$1,expires_at=least($2::timestamptz,clock_timestamp() + interval '10 minutes')
        WHERE bucket=$3 AND expires_at>clock_timestamp() AND $2::timestamptz>clock_timestamp()`,
      [budget, result.data.expiresAt, pending]);
      if (!updated.rowCount) throw new Error('Issuance superseded');
    }, signal);
    return result.data;
  }

  async function verifyEmployerCode(code: string, ip: string, signal: AbortSignal, credentials: BrowserCredentials) {
    const allowed = await transaction('customer', async context => {
      await context.db.query('DELETE FROM pilot_auth.limits WHERE expires_at <= clock_timestamp()');
      return await withinLimit(context, hash('code-attempts'), 60, 15 * minute) &&
        await withinLimit(context, hash('code-source', ip), 10, 10 * minute);
    }, signal);
    if (!allowed) return null;
    const claim = (issuer: Authority) => transaction(issuer, async context => {
      const owner = await account(context);
      if (!owner || owner.disabled) return null;
      const bucket = employerBudget(owner.revision, code);
      const updated = await context.db.query<{ bucket: string }>(`UPDATE pilot_auth.limits SET events=ARRAY[$2::bigint]
        WHERE (bucket=$1 OR (starts_with(bucket,'member-code:') AND right(bucket,length($1)+1)=':' || $1))
          AND cardinality(events)=0 AND expires_at>clock_timestamp() RETURNING bucket`, [bucket, context.now]);
      if (updated.rowCount !== 1) return null;
      const key = updated.rows[0].bucket;
      const target = key === bucket ? undefined : cookies.codeTarget(code, key.split(':')[2]);
      if (key !== bucket && !target) return null;
      if (!target && nominated(issuer)) return null;
      return { bucket: key, revision: owner.revision, target, issuer };
    }, signal);
    const alternate = tenantSubject && assignment('tenant', tenantSubject);
    const claimed = await claim(grants.get('customer')!) ?? (alternate ? await claim(alternate) : null);
    if (!claimed) return null;
    // Claim before contacting S01. An interrupted exchange must never retry a
    // submitted credential. The issuer can deliberately rotate to a fresh code.
    const valid = async (context: Context) => {
      const owner = await account(context);
      if (!owner || owner.disabled || owner.revision !== claimed.revision) return false;
      const active = await context.db.query(`SELECT 1 FROM pilot_auth.limits
        WHERE bucket=$1 AND cardinality(events)=1 AND expires_at>clock_timestamp()`, [claimed.bucket]);
      return active.rowCount === 1;
    };
    const target = claimed.target;
    const scope = assignment('customer', target?.subject ?? principal);
    if (!scope) return null;
    const eligible = async (context: Context) => {
      const owner = await account(context);
      return !owner?.disabled && (owner?.revision ?? 0) === target?.revision;
    };
    const current = async (check: AbortSignal) => await transaction(claimed.issuer, valid, check) &&
      (!target || await transaction(scope, eligible, check));
    let verified: Verified;
    try {
      if (target) {
        const active = verifiedMember(await members!.verifyEmployerCode(target.principal, code, current, signal));
        if (!active || active.principal !== target.principal) throw new Error('Unconfirmed member session');
        verified = active;
      } else verified = await identity.verifyEmployerCode(code, current, signal);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error &&
        (error.code === 'UNAUTHENTICATED' || error.code === 'FORBIDDEN' || error.code === 'INVALID_INPUT')) return null;
      throw error;
    }
    if (!z.uuid().safeParse(verified.sessionId).success ||
        verified.principal !== (target?.principal ?? identityPrincipal(scope))) throw new Error('Unconfirmed employee session');
    const consume = async (context: Context) => {
      if (!await valid(context)) return false;
      await context.db.query('DELETE FROM pilot_auth.limits WHERE bucket=$1', [claimed.bucket]);
      return true;
    };
    if (target) {
      const consumed = await transaction(claimed.issuer, consume, signal).catch(async error => {
        await revoke(scope, verified);
        throw error;
      });
      if (!consumed) {
        await revoke(scope, verified);
        return null;
      }
    }
    return attach(scope, verified, credentials, async context => {
      if (target) return await eligible(context) ? register(context, target.revision) : null;
      return await consume(context) ? claimed.revision : null;
    }, signal);
  }

  async function read(context: Context, credential: string, touch: boolean, expected?: string, duty?: StaffDuty) {
    const { db, actor } = context;
    const portal = actor.resource;
    const { rows } = await db.query<StoredSession & { idle_until: Date }>(`
      SELECT session_id, principal, expires_at, idle_until, mfa_verified FROM pilot_auth.sessions s
      JOIN pilot_auth.accounts a USING (tenant,campus,subject,revision)
      WHERE NOT a.disabled AND NOT revoked AND credential_hash=$1
        AND mfa_verified=$2 AND expires_at > clock_timestamp() AND idle_until > clock_timestamp()
      FOR UPDATE OF s`, [hash('session', portal, credential), privileged(actor)]);
    const row = rows[0];
    if (!row || (expected !== undefined && row.session_id !== expected)) return null;
    // An operational session needs the active assignment before it can be
    // returned. The first read resolves only its S01 lookup, without a touch.
    const pendingStaff = member(actor) && portal !== 'customer' && !duty && !touch;
    if (pendingStaff ? !z.uuid().safeParse(employeeId(row.principal)).success : !validPrincipal(actor, row, duty)) return null;
    if (touch) {
      const { rows: touched } = await db.query<{ idle_until: Date }>(`UPDATE pilot_auth.sessions
        SET idle_until=least(expires_at,clock_timestamp() + interval '15 minutes')
        WHERE session_id=$1 RETURNING idle_until`, [row.session_id]);
      row.idle_until = touched[0].idle_until;
    }
    const session: PilotSession = {
      sessionId: row.session_id, principal: member(actor) ? employeeId(row.principal) : identityPrincipal(actor) ?? principal,
      tenant: 'headrun', campus, portal, role: duty?.role ?? actor.role,
      ...(nominated(actor) ? { [subject]: actor.principal, portals: ['tenant'] }
        : member(actor) ? { [subject]: actor.principal, portals: duty ? ['customer', portal] : customerOnly }
        : { evaluator: true, portals }),
      ...(duty && { staff: duty }),
      ...(portal === 'admin' && row.mfa_verified && { [admin]: { ...actor, sessionId: row.session_id } }),
      mfaVerified: row.mfa_verified, expiresAt: row.expires_at.toISOString(),
      expiresAtMs: row.expires_at.getTime(), idleUntilMs: row.idle_until.getTime(),
    };
    return session;
  }

  async function current(portal: string, credential: string, touch: boolean, expected: string | undefined,
    credentials: BrowserCredentials, discoverPortals = false) {
    const binding = cookies.open(portal, 'session', credential);
    const scope = binding && assignment(portal, binding.subject);
    if (!scope || !compatible(scope.principal, credentials)) return null;
    const linked = member(scope) || identityPrincipal(scope);
    const active = await transaction(scope, context => read(context, credential, touch && !linked, expected));
    if (!active || !linked) return active;
    let duty: StaffDuty | undefined;
    let eligible: string[] | undefined;
    if (member(scope)) {
      const signal = AbortSignal.timeout(10_000);
      const record = await members!.current(active.principal, active.sessionId, signal, touch);
      const verified = verifiedMember(record);
      if (!record || !verified || verified.principal !== active.principal || verified.sessionId !== active.sessionId)
        return null;
      if (portal !== 'customer') {
        duty = await activeStaffByPrincipal(pool, members!, active.principal, portal, signal);
        if (!duty || duty.principal !== active.principal || duty.portal !== portal ||
            duty.employmentId !== record.authority.resource) return null;
      } else if (discoverPortals && staffEnabled) {
        // Discovery never changes the employee grant. A separate OTP and the
        // live assignment are still required before any operational request.
        const assignments = await staffDirectory(pool, await members!.directory(signal), signal);
        eligible = assignments.filter(item => item.principal === active.principal &&
          item.employmentId === record.authority.resource && grants.has(item.portal) && isStaffPortal(item.portal))
          .map(item => item.portal);
      }
    } else if (!await identity.current(portal, active.sessionId, undefined, touch, active.principal)) return null;
    const confirmed = await transaction(scope, context => read(context, credential, touch, active.sessionId, duty));
    if (!confirmed || confirmed.principal !== active.principal) return null;
    if (eligible?.length) confirmed.portals = Object.freeze(['customer', ...eligible]);
    return confirmed;
  }

  // Called under S01's own grant lock. Only recheck the host writer here,
  // never recursively call Identity or treat a session ID as a credential.
  async function byId(sessionId: string, signal?: AbortSignal, expected?: ExpectedSession) {
    if (!z.uuid().safeParse(sessionId).success) return false;
    const owner = expected?.[subject] ?? principal;
    const scope = assignment(owner === tenantSubject ? 'tenant' : 'customer', owner);
    if (!scope || (expected?.staff && (!member(scope) || !staffEnabled ||
        !await activeStaffAtWriter(pool, expected.staff, signal)))) return false;
    return transaction(scope, async ({ db }) => {
      await db.query("SELECT set_config('pilot.session_lookup',$1,true)", [sessionId]);
      const { rows } = await db.query<StoredSession & { portal: string; role_name: string; binding: string }>(`
        SELECT session_id, portal, role_name, binding, principal, mfa_verified, expires_at FROM pilot_auth.sessions
        JOIN pilot_auth.accounts USING (tenant,campus,subject,revision)
        WHERE session_id=$1 AND NOT disabled AND NOT revoked AND expires_at > clock_timestamp()
          AND idle_until > clock_timestamp()`, [sessionId]);
      const row = rows[0];
      const actor = row && assignment(row.portal, owner);
      return !!actor && actor.role === row.role_name && actor.grantId === row.binding
        && validPrincipal(actor, row, expected?.staff)
        && (member(actor) ? expected?.principal === employeeId(row.principal)
          : !expected?.principal || expected.principal === (identityPrincipal(actor) ?? principal))
        && row.mfa_verified === privileged(actor)
        && (!expected || (row.portal === expected.portal && row.mfa_verified === expected.mfaVerified
          && row.expires_at.getTime() === expected.expiresAtMs));
    }, signal);
  }

  // Internal only, after the gateway has verified the operation and authority.
  // A context read must never select an operator. The same lock used by logout
  // and replacement sign-in serializes concurrent tabs and independent hosts.
  async function bindDuty(session: CampusSession, grantId: string, signal?: AbortSignal) {
    const { portal, sessionId, expiresAtMs, mfaVerified } = session;
    if (signal?.aborted || !grants.has(portal) || !selectsDuty(session) || mfaVerified !== false ||
      !z.uuid().safeParse(sessionId).success || !Number.isSafeInteger(expiresAtMs)) return false;
    if (session.staff) return staffGrantId(session.staff) === grantId && byId(sessionId, signal, session);
    return transaction(portal, async ({ db, actor }) => {
      const choices = dutyChoices(actor, { portal, sessionId, expiresAtMs, mfaVerified })
        .filter(choice => choice.grantId === grantId);
      if (choices.length !== 1) return false;
      const { marker } = choices[0];
      const { rows: [active] } = await db.query<{ principal: string; expires_at: Date }>(`
        SELECT s.principal, s.expires_at FROM pilot_auth.sessions s
        JOIN pilot_auth.accounts a USING (tenant,campus,subject,revision)
        WHERE session_id=$1 AND NOT a.disabled AND NOT revoked AND NOT mfa_verified
          AND expires_at > clock_timestamp() AND idle_until > clock_timestamp()
        FOR UPDATE OF s,a`, [sessionId]);
      if (!active || active.expires_at.getTime() !== expiresAtMs) return false;
      if (active.principal === marker) return true;
      if (active.principal !== unassigned(actor, sessionId)) return false;
      const updated = await db.query(`UPDATE pilot_auth.sessions SET principal=$1
        WHERE session_id=$2 AND principal=$3 AND NOT revoked
          AND expires_at > clock_timestamp() AND idle_until > clock_timestamp()`,
      [marker, sessionId, active.principal]);
      return updated.rowCount === 1;
    }, signal);
  }

  async function stepUp(portal: string, credential: string, totp: string, signal?: AbortSignal, expected?: string) {
    const binding = cookies.open(portal, 'session', credential);
    const scope = binding && assignment(portal, binding.subject);
    if (!scope || !privileged(scope)) return false;
    const active = await transaction(scope, context => read(context, credential, false, expected), signal);
    if (!active?.mfaVerified || !await identity.stepUp(portal, active.sessionId, totp, signal)) return false;
    return byId(active.sessionId, signal, active);
  }

  async function logout(portal: string, credential?: string, browser?: string, expected?: string) {
    const sessionBinding = cookies.open(portal, 'session', credential);
    const pending = cookies.open(portal, 'challenge', browser);
    const scope = assignment(portal, sessionBinding?.subject ?? pending?.subject ?? principal);
    if (!scope) return 'cleared';
    const retireChallenge = async (db: PoolClient) => {
      if (pending) await db.query('DELETE FROM pilot_auth.challenges WHERE browser_hash=$1',
        [hash('browser', portal, pending.secret)]);
    };
    const outcome = await transaction(scope, async ({ db, actor }) => {
      const { rows: [session] } = await db.query<{
        session_id: string; matches: boolean; principal: string; live: boolean;
      }>(`SELECT session_id, credential_hash=$1 AS matches, principal,
        NOT revoked AND idle_until>clock_timestamp() AND expires_at>clock_timestamp() AS live
        FROM pilot_auth.sessions FOR UPDATE`,
      [credential ? hash('session', portal, credential) : null]);
      // An old tab can confirm retirement but must never clear a newer login.
      if (expected && session?.session_id !== expected) return { result: 'retired' };
      if (expected && !session.matches) return { result: session.live ? 'conflict' : 'retired' };
      if (pending?.subject === scope.principal) await retireChallenge(db);
      if (session?.matches) {
        // Fence first. Keep the revoked binding until S01 acknowledges so a
        // lost upstream reply can be retried without reopening local access.
        if (member(actor) || session.principal === identityPrincipal(actor)) {
          await db.query('UPDATE pilot_auth.sessions SET revoked=true');
          return { result: 'cleared', revoke: { sessionId: session.session_id, principal: employeeId(session.principal) } };
        }
        await db.query('DELETE FROM pilot_auth.sessions');
      }
      return { result: 'cleared' };
    });
    if (outcome.result === 'cleared' && pending && pending.subject !== scope.principal) {
      const target = assignment(portal, pending.subject);
      if (target) await transaction(target, ({ db }) => retireChallenge(db));
    }
    if (outcome.revoke) {
      await revoke(scope, outcome.revoke);
      await transaction(scope, async ({ db }) => {
        await db.query('DELETE FROM pilot_auth.sessions WHERE revoked AND session_id=$1', [outcome.revoke!.sessionId]);
      });
    }
    return outcome.result;
  }

  return { portals, reserve, verify, issueEmployerCode, verifyEmployerCode, current, byId, bindDuty, stepUp, logout };
}
