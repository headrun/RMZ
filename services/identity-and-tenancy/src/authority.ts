import { createHmac, randomBytes, randomInt, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import type { Records } from '@rmz/db-core';
import { role as roleSchema } from '@rmz/contracts/identity-and-tenancy';

export type Role = typeof roleSchema._output;
export interface Scope { tenantId: string; campusId: string }
export interface GrantSeed extends Scope {
  role: Role;
  level: 1 | 2 | 3;
  startsAt?: number;
  endsAt?: number;
  grantId?: string;
  resourceId?: string;
  shiftId?: string;
  permissions?: string[];
}
export interface AccountSeed {
  uid: string;
  grants: GrantSeed[];
  totpSecret?: Buffer;
  passwordVerifier?: { salt: Buffer; digest: Buffer };
}
export interface AuthorityOptions {
  accounts: AccountSeed[];
  sendOtp: (input: { uid: string; otp: string; challengeId: string; expiresAt: number }, scope?: Scope) => Promise<unknown> | void;
  createCustomToken?: (uid: string) => Promise<string> | string;
  clock?: () => number;
}
export type Grant = ReturnType<typeof readGrant>;
type Account = {
  uid: string; grants: Grant[]; admin?: boolean; otherScope?: boolean;
  challengeId?: string; codeKey?: string; verifying?: boolean;
};
export type Limits = { lastStep: number; sends: number[]; failures: number[]; generation?: string };
export type PasswordCheck = { uid: string; challengeId: string; digest: Buffer };
export type Controls = { load(uid: string): Promise<Limits>; candidate?: PasswordCheck };
type Challenge = { uid: string; intent?: 'otp-v1'; expiresAt: number; digest: Buffer; ready: boolean; scope?: Scope; employmentId?: string;
  grantIds?: readonly string[] };
type Audit = Scope & { actor: string; action: string; ok: boolean; at: number; target?: string; role?: Role };
type Otp = { challengeId: string; otp: string };
type Session = { uid: string; expiresAt: number; idleUntil: number; grantIds?: readonly string[] };
type Target = Scope & { uid: string; role?: Role; grantId?: string };

const MINUTE = 60_000;
const adminRoles = new Set(['site-admin', 'tenant-admin']);
const isId = (value: string) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const validLevel = (value: number) => [1, 2, 3].includes(value);
const opaqueToken = () => randomBytes(32).toString('base64url');
const sameScope = (a: Scope, b: Scope) => a.tenantId === b.tenantId && a.campusId === b.campusId;
const active = (grant: Grant, now: number) => grant.startsAt <= now && now < grant.endsAt;
function deny(): never { throw new Error('Access denied'); }

// OWASP Password Storage Cheat Sheet, scrypt 128 MiB profile. Never take costs from user input.
const pendingHashes = new Set<string>();
const scryptOptions = Object.freeze({ N: 2 ** 17, r: 8, p: 1, maxmem: 160 * 1024 * 1024 });

function passwordDigest(password: string, salt: Buffer) {
  if (typeof password !== 'string' || password.length > 512 || /[\uD800-\uDFFF]/u.test(password)) deny();
  const normalized = password.normalize('NFC');
  const size = [...normalized].length;
  if (size < 15 || size > 128) deny();
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(normalized, salt, 32, scryptOptions, (error, digest) => error ? reject(error) : resolve(digest));
  });
}

/** Trusted enrolment only. The account record never receives the plaintext password. */
export async function createAdminPasswordVerifier(password: string) {
  const salt = randomBytes(32);
  return { salt, digest: await passwordDigest(password, salt) };
}

function readGrant({ tenantId, campusId, role, level, startsAt = 0, endsAt = Number.MAX_SAFE_INTEGER,
  grantId = randomUUID(), resourceId, shiftId, permissions = [] }: GrantSeed) {
  if (!isId(tenantId) || !isId(campusId) || !roleSchema.safeParse(role).success || !validLevel(level)
    || !Number.isSafeInteger(startsAt) || !Number.isSafeInteger(endsAt) || startsAt >= endsAt
    || (adminRoles.has(role) && level !== 3)) throw new Error('Invalid grant');
  return { tenantId, campusId, role, level, startsAt, endsAt, grantId, resourceId, shiftId, permissions: [...permissions] };
}

// RFC 6238, SHA-256, 8 digits, current 30-second step only. No seed or generator is exported.
function verifyTotp(account: Limits, secret: Buffer, value: string, now: number) {
  const step = Math.floor(now / 30_000);
  if (typeof value !== 'string' || !/^\d{8}$/.test(value) || step <= account.lastStep) return false;
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha256', secret).update(counter).digest();
  const truncated = mac.readUInt32BE(mac[mac.length - 1] & 15) & 0x7fffffff;
  const expected = String(truncated % 100_000_000).padStart(8, '0');
  if (!timingSafeEqual(Buffer.from(value), Buffer.from(expected))) return false;
  account.lastStep = step;
  return true;
}

/** All links between independently stored rows resolve by ID against this transaction. */
export function createAuthority({ accounts, sendOtp, createCustomToken, clock = Date.now }: AuthorityOptions,
  records?: Records, controls?: Controls, memberScopedVisitors = false, narrowSessionGrantIds?: readonly string[]) {
  // This trusted request-local filter can only remove grants. Bind it to the
  // challenge and persist it with the engine session, including across restarts.
  const grantIds = narrowSessionGrantIds && [...new Set(narrowSessionGrantIds)].sort();
  const selected = (grant: Grant) => !grantIds || grantIds.includes(grant.grantId);
  if (typeof sendOtp !== 'function') throw new Error('OTP transport required');
  type Code = { uid: string; expiresAt: number; scope: Scope };
  const directory = records?.map<string, Account>('accounts') ?? new Map<string, Account>();
  const challenges = records?.map<string, Challenge>('challenges') ?? new Map<string, Challenge>();
  const codes = records?.map<string, Code>('codes') ?? new Map<string, Code>();
  const sessions = records?.map<string, Session>('engineSessions') ?? new Map<string, Session>();
  const audit = records?.list<Audit>('authAudit') ?? [];
  const pepper = records?.secret('authority-v1') ?? randomBytes(32);
  // Credentials remain with the trusted provisioning adapter, separate from account rows.
  const factors = new Map<string, { secret: Buffer; salt: Buffer; digest: Buffer }>();
  const hash = (value: string | Buffer) => createHmac('sha256', pepper).update(value).digest();
  function tokenKey(token: string) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) deny();
    return hash(token).toString('hex');
  }

  const seeds = new Set();
  const salts = new Set();
  const configured = new Map(accounts.map(a => [a.uid, a]));
  function provision({ uid, grants, totpSecret, passwordVerifier }: AccountSeed, fresh = true) {
    if (!isId(uid) || (fresh && directory.has(uid)) || !Array.isArray(grants) || !grants.length) {
      throw new Error('Invalid or duplicate account');
    }
    const selected = records ? grants.filter(g => g.tenantId === records.actor.tenant && g.campusId === records.actor.campus) : grants;
    // A trusted duty can be the first grant at this campus for someone
    // already administering another one. Reload their factor only if the
    // durable local account exists. Never copy the foreign grants.
    if (!selected.length && !directory.get(uid)?.admin) return;
    const assignments = selected.map(readGrant);
    const unique = new Set(assignments.map(g => JSON.stringify([
      g.campusId, g.tenantId, g.role, memberScopedVisitors && g.role === 'visitor' ? g.resourceId : undefined,
    ])));
    if (unique.size !== assignments.length) throw new Error('Duplicate grant');
    const admin = grants.some(g => adminRoles.has(g.role));
    if (admin) {
      if (!Buffer.isBuffer(totpSecret) || totpSecret.length !== 32) throw new Error('Admin TOTP seed required');
      const fingerprint = hash(totpSecret).toString('hex');
      if (seeds.has(fingerprint)) throw new Error('Duplicate admin TOTP seed');
      seeds.add(fingerprint);
      const { salt, digest } = passwordVerifier ?? {};
      if (!Buffer.isBuffer(salt) || salt.length !== 32 || !Buffer.isBuffer(digest) || digest.length !== 32
        || salts.has(salt.toString('hex'))) throw new Error('Unique admin password verifier required');
      salts.add(salt.toString('hex'));
      factors.set(uid, { secret: Buffer.from(totpSecret), salt: Buffer.from(salt), digest: Buffer.from(digest) });
    }
    if (fresh) directory.set(uid, { uid, grants: assignments, admin, otherScope: selected.length !== grants.length });
  }

  const initialized = records?.set<string>('initialized');
  for (const account of accounts) provision(account, !initialized?.has('accounts'));
  initialized?.add('accounts');

  function record(actor: Account, action: string, ok: boolean, scope?: Scope, target?: string, role?: Role) {
    if (!actor.admin) return;
    for (const grant of actor.grants) {
      if (!adminRoles.has(grant.role) || (scope && !sameScope(grant, scope))) continue;
      const { campusId, tenantId } = grant;
      audit.push({ at: clock(), actor: actor.uid, tenantId, campusId, action, ok, target, role });
    }
  }

  // Keep failure limits on the account, including across resends and challenge replacements.
  const budgets = new Map<string, Limits>();
  function budget(uid: string) {
    const loaded = budgets.get(uid);
    if (loaded) return loaded;
    if (records) deny();
    const limits: Limits = { lastStep: -1, sends: [], failures: [] };
    budgets.set(uid, limits);
    return limits;
  }
  async function prepareChallenge(challengeId: string) {
    const challenge = challenges.get(challengeId);
    if (controls && challenge) budgets.set(challenge.uid, await controls.load(challenge.uid));
  }
  function locked(account: Limits, now: number) {
    account.failures = account.failures.filter(at => now - at < 10 * MINUTE);
    return account.failures.length >= 5;
  }

  async function requestOtp(uid: string, scope?: Scope, enrolling = false, employmentId?: string) {
    const now = clock();
    if (enrolling && !directory.has(uid)) {
      directory.set(uid, { uid, grants: [] });
    }
    const account = directory.get(uid);
    const challengeId = randomUUID();
    const response = { challengeId };
    if (!account || (account.admin && !factors.has(uid)) || (enrolling ? account.grants.length > 0
      : !account.grants.some(g => selected(g) && active(g, now) && (!scope || sameScope(g, scope))
        && (!employmentId || (g.role === 'employee' && g.resourceId === employmentId))))) return response;
    if (controls) budgets.set(uid, await controls.load(uid));
    const limits = budget(uid);
    if (locked(limits, now)) return response;
    limits.sends = limits.sends.filter(at => now - at < MINUTE);
    if (limits.sends.length >= 3) return response;
    limits.sends.push(now);
    limits.generation = generation(records, challengeId);
    if (account.challengeId) challenges.delete(account.challengeId);
    account.challengeId = challengeId;
    const otp = records ? deriveOtp(records, challengeId) : String(randomInt(1_000_000)).padStart(6, '0');
    const expiresAt = now + 5 * MINUTE;
    const challenge: Challenge = { uid, expiresAt, scope, employmentId, grantIds, digest: hash(challengeId + otp), ready: false };
    challenges.set(challengeId, challenge);
    if (records) {
      challenge.intent = 'otp-v1';
      return response;
    }
    try {
      await sendOtp({ uid, otp, challengeId, expiresAt }, scope);
      // Offboarding or a newer request may have removed this challenge during delivery.
      challenge.ready = true;
    } catch {
      challenges.delete(challengeId);
    }
    return response;
  }

  function endPending(account: Account) {
    if (account.challengeId) challenges.delete(account.challengeId);
    if (account.codeKey) codes.delete(account.codeKey);
  }

  function startSession(account: Account, now: number) {
    if (!account.grants.some(g => selected(g) && active(g, now))) deny();
    const expiresAt = now + 8 * 60 * MINUTE;
    const sessionToken = opaqueToken();
    for (const [key, s] of sessions) {
      if (s.expiresAt <= now || s.idleUntil <= now) sessions.delete(key);
    }
    sessions.set(tokenKey(sessionToken), { uid: account.uid, expiresAt, idleUntil: now + 15 * MINUTE, grantIds });
    record(account, 'sign-in', true);
    return { uid: account.uid, sessionToken, expiresAt };
  }

  function failedSignIn(account: Account): never {
    budget(account.uid).failures.push(clock());
    record(account, 'sign-in', false);
    deny();
  }

  function checkOtp(challengeId: string, otp: string, admin: boolean, scope?: Scope) {
    const now = clock();
    const challenge = challenges.get(challengeId);
    if (!challenge?.ready || now >= challenge.expiresAt || JSON.stringify(challenge.grantIds) !== JSON.stringify(grantIds)
      || (scope && (!challenge.scope || !sameScope(scope, challenge.scope)))) deny();
    const { uid, digest, employmentId } = challenge;
    const account = directory.get(uid);
    if (!account || account.challengeId !== challengeId) deny();
    if (employmentId && (!scope || !account.grants.some(g => sameScope(g, scope)
      && g.role === 'employee' && g.resourceId === employmentId && active(g, now)))) deny();
    const limits = budget(uid);
    if (limits.generation !== generation(records, challengeId) || account.verifying || locked(limits, now)) deny();
    if (Boolean(account.admin) !== admin || typeof otp !== 'string' || !/^\d{6}$/.test(otp)
      || !timingSafeEqual(hash(challengeId + otp), digest)) failedSignIn(account);
    return { account, challenge, limits };
  }

  function signInWithOtp({ challengeId, otp }: Otp, scope?: Scope) {
    const { account, limits, challenge: { employmentId } } = checkOtp(challengeId, otp, false, scope);
    limits.failures = [];
    delete limits.generation;
    challenges.delete(challengeId);
    if (!account.grants.length) return { uid: account.uid, review: true as const };
    const login = startSession(account, clock());
    return employmentId ? { ...login, employmentId } : login;
  }

  async function signInAdmin({ challengeId, otp, password, totp }: Otp & { password: string; totp: string }, scope?: Scope) {
    const { account, challenge, limits } = checkOtp(challengeId, otp, true, scope);
    const factor = factors.get(account.uid);
    if (!factor) deny();
    let valid = false;
    if (records) {
      // scrypt ran on a detached snapshot. Consume it only for the very same
      // challenge, account and current credential, with all factors locked again.
      const candidate = controls?.candidate;
      valid = !!candidate && candidate.uid === account.uid && candidate.challengeId === challengeId &&
        timingSafeEqual(factor.digest, candidate.digest);
    } else {
      account.verifying = true;
      try {
        const candidate = await checkPassword(account.uid, challengeId, password, factor.salt);
        if (candidate) {
          valid = timingSafeEqual(factor.digest, candidate.digest);
          candidate.digest.fill(0);
        }
      } finally { account.verifying = false; }
    }
    const now = clock();
    if (!valid || challenges.get(challengeId) !== challenge || now >= challenge.expiresAt
      || limits.generation !== generation(records, challengeId) || !verifyTotp(limits, factor.secret, totp, now)) failedSignIn(account);
    limits.failures = [];
    delete limits.generation;
    challenges.delete(challengeId);
    return startSession(account, now);
  }

  function signInWithCode({ code }: { code: string }, scope?: Scope) {
    const now = clock();
    const key = tokenKey(code);
    const entry = codes.get(key);
    if (scope && (!entry || !sameScope(entry.scope,scope))) deny();
    const account = entry && directory.get(entry.uid);
    // A different private portal or browser account must not consume the
    // credential before the intended employment can redeem it.
    if (grantIds && !account?.grants.some(selected)) deny();
    codes.delete(key);
    // Only a sole, scoped employee grant can receive a code. Admins must complete all factors.
    if (!entry || now >= entry.expiresAt || !account || account.admin || account.codeKey !== key) deny();
    return startSession(account, now);
  }

  function current(token: string, now: number, touch = true) {
    const key = tokenKey(token);
    const session = sessions.get(key);
    const account = session && directory.get(session.uid);
    const grants = session?.grantIds
      ? account?.grants.filter(g => session.grantIds?.includes(g.grantId)) : account?.grants;
    if (!session || now >= session.expiresAt || now >= session.idleUntil
      || !account || (account.admin && !factors.has(account.uid)) || !grants?.some(g => active(g, now))) {
      sessions.delete(key);
      deny();
    }
    if (touch) session.idleUntil = Math.min(session.expiresAt, now + 15 * MINUTE);
    return { ...account, grants };
  }

  // This is deliberately private to S01. Only a live administrator session
  // can consume a new step. The account lock and budget are shared with login.
  function confirmAdminFactor(token: string, grantId: string, value: string, limits: Limits) {
    const now = clock();
    const account = current(token, now, false);
    const grant = account.grants.find(g => g.grantId === grantId && adminRoles.has(g.role) && active(g, now));
    const factor = factors.get(account.uid);
    if (!records || !grant || !account.admin || !factor || grant.level !== 3) deny();
    const available = !locked(limits, now);
    const ok = available && verifyTotp(limits, factor.secret, value, now);
    if (available && !ok) limits.failures.push(now);
    record(account, 'step-up', ok, grant, undefined, grant.role);
    return ok;
  }

  function authorize(token: string, { tenantId, campusId, role, minLevel = 1 }: Scope & { role: Role; minLevel?: number }) {
    const now = clock();
    const account = current(token, now);
    const grant = account.grants.find(g => sameScope(g, { tenantId, campusId }) && g.role === role
      && active(g, now) && validLevel(minLevel) && g.level >= minLevel);
    record(account, 'authorize', Boolean(grant), grant, undefined, grant?.role);
    if (!grant) deny();
    return { uid: account.uid, tenantId, campusId, role, level: grant.level };
  }

  function signOut(token: string) {
    const key = tokenKey(token);
    const session = sessions.get(key);
    const account = session && directory.get(session.uid);
    if (account) record(account, 'sign-out', true);
    sessions.delete(key);
  }

  async function issueFirebaseToken(token: string) {
    const account = current(token, clock());
    if (typeof createCustomToken !== 'function') deny();
    let value;
    try {
      value = await createCustomToken(account.uid);
    } catch {
      record(account, 'firebase-token', false);
      deny();
    }
    current(token, clock()); // Discard a late issuer result after logout or offboarding.
    if (typeof value !== 'string' || !value.trim()) deny();
    record(account, 'firebase-token', true);
    return value;
  }

  function manage(token: string, scope: Scope, action: 'read-audit'): Audit[];
  function manage(token: string, scope: Target, action: 'issue-code'): { code: string; expiresAt: number };
  function manage(token: string, scope: Target, action: 'offboard' | 'revoke-grant'): void;
  function manage(token: string, scope: Scope & Partial<Target>, action: string) {
    const now = clock();
    const actor = current(token, now);
    const admins = actor.grants.filter(g => sameScope(g, scope) && adminRoles.has(g.role) && active(g, now));
    if (!admins.length) {
      record(actor, action, false);
      deny();
    }
    if (action === 'read-audit') {
      record(actor, action, true, scope);
      return audit.filter(event => sameScope(event, scope)).map(event => ({ ...event }));
    }
    if (!scope.uid) deny();
    const target = directory.get(scope.uid);
    const siteAdmin = admins.some(g => g.role === 'site-admin');
    const eligible = (g: Grant) => !adminRoles.has(g.role) && (siteAdmin || g.role === 'employee');
    const selected = target?.grants.filter(g => sameScope(g, scope)
      && (action !== 'revoke-grant' || (g.role === scope.role && (!scope.grantId || g.grantId === scope.grantId))));
    if (!target || !selected?.length || actor.uid === target.uid || !selected.every(eligible)
      || (action === 'issue-code' && (target.otherScope || target.admin || target.grants.length !== 1
        || selected[0].role !== 'employee' || !active(selected[0], now)))) {
      record(actor, action, false, scope);
      deny();
    }
    record(actor, action, true, scope, target.uid, action === 'revoke-grant' ? scope.role : undefined);
    if (action === 'issue-code') {
      const code = opaqueToken();
      const expiresAt = now + 10 * MINUTE;
      if (target.codeKey) codes.delete(target.codeKey);
      target.codeKey = tokenKey(code);
      codes.set(target.codeKey, { uid: target.uid, expiresAt, scope });
      return { code, expiresAt };
    }

    endPending(target);
    target.grants = target.grants.filter(g => !selected.includes(g));
    if (!target.grants.length) {
      for (const [key, session] of sessions) {
        if (session.uid === target.uid) sessions.delete(key);
      }
    }
  }

  function assignDuty(uid: string, seed: GrantSeed) {
    if (adminRoles.has(seed.role)) deny();
    const account = directory.get(uid);
    if (!account) {
      const previous = configured.get(uid);
      provision(previous ? { ...previous, grants: [...previous.grants, seed] } : { uid, grants: [seed] });
      return;
    }
    if (account.grants.some(g => sameScope(g, seed) && g.role === seed.role)) deny();
    account.grants.push(readGrant(seed));
    endPending(account);
  }

  // Internal registration capability. Ordinary duty and employee provisioning
  // cannot add an administrator or promote an account with unrelated grants.
  function appointTenantAdministrator(account: AccountSeed) {
    const [grant] = account.grants;
    if (account.grants.length !== 1 || grant.role !== 'tenant-admin' || grant.level !== 3 ||
      grant.resourceId !== grant.tenantId || grant.shiftId || directory.has(account.uid)) deny();
    provision(account);
  }

  function inspect(token: string, touch = false) {
    const account = current(token, clock(), touch);
    const session = sessions.get(tokenKey(token));
    if (!session) deny();
    return { uid: account.uid, adminAccount: Boolean(account.admin), expiresAt: session.expiresAt, idleUntil: session.idleUntil,
      grants: structuredClone(account.grants.filter(g => active(g, clock()))) };
  }

  // Server-only extension for the separately verified, one-member browser exchange.
  function beginVisit(uid: string, scope: Scope, memberId?: string) {
    const account = directory.get(uid);
    const eligible = account?.grants.filter(g => g.role === 'visitor' && sameScope(g, scope) &&
      (!memberId || g.resourceId === memberId));
    if (!account || account.admin || eligible?.length !== 1 || !active(eligible[0], clock())) deny();
    return startSession(account, clock());
  }

  return Object.freeze({
    assignDuty, appointTenantAdministrator, inspect, beginVisit, prepareChallenge, confirmAdminFactor,
    grantsFor: (uid: string) => structuredClone(directory.get(uid)?.grants ?? []),
    requestOtp, signInWithOtp, signInAdmin, signInWithCode, authorize, signOut, issueFirebaseToken,
    issueLoginCode: (token: string, scope: Target) => manage(token, scope, 'issue-code'),
    revokeGrant: (token: string, scope: Target) => manage(token, scope, 'revoke-grant'),
    offboard: (token: string, scope: Target) => manage(token, scope, 'offboard'),
    readAudit: (token: string, scope: Scope) => manage(token, scope, 'read-audit'),
  });
}


// Preserve the original fixture API without exposing provisioning or guest exchange.
export function createIdentityService(options: AuthorityOptions) {
  const { requestOtp, signInWithOtp, signInAdmin, signInWithCode, authorize, signOut, issueFirebaseToken,
    issueLoginCode, revokeGrant, offboard, readAudit } = createAuthority(options);
  return Object.freeze({
    requestOtp: (uid: string) => requestOtp(uid),
    signInWithOtp: (input: Otp) => signInWithOtp(input),
    signInAdmin: (input: Otp & { password: string; totp: string }) => signInAdmin(input),
    signInWithCode: (input: { code: string }) => signInWithCode(input),
    authorize, signOut, issueFirebaseToken, issueLoginCode, revokeGrant, offboard, readAudit,
  });
}

function pendingChallenge(records: Records, id: string, now: number) {
  const challenges = records.map<string, Challenge>('challenges');
  const row = challenges.get(id);
  if (!row || row.ready) return;
  const account = records.map<string, Account>('accounts').get(row.uid);
  if (!account || account.challengeId !== id || !row.scope || row.scope.tenantId !== records.actor.tenant ||
    row.scope.campusId !== records.actor.campus || now >= row.expiresAt ||
    (row.employmentId && !account.grants.some(g => g.role === 'employee' &&
      g.resourceId === row.employmentId && active(g, now)))) {
    challenges.delete(id);
    return;
  }
  return row;
}

function generation(records: Records | undefined, challengeId: string) {
  return records ? createHmac('sha256', records.secret('generation-v1')).update(challengeId).digest('hex') : challengeId;
}

// A fresh 122-bit challenge and separate keyed derivation avoid ever storing the OTP.
function deriveOtp(records: Records, id: string) {
  const key = records.secret('otp-v1');
  for (let counter = 0; ; counter++) {
    const candidate = createHmac('sha256', key).update(id + '/' + counter).digest().readUInt32BE();
    if (candidate < 4294000000) return String(candidate % 1000000).padStart(6, '0');
  }
}

export async function checkPassword(uid: string, challengeId: string, password: string, salt: Buffer) {
  if (pendingHashes.size >= 2 || pendingHashes.has(uid)) deny();
  pendingHashes.add(uid);
  try { return { uid, challengeId, digest: await passwordDigest(password, salt) }; }
  catch { return undefined; }
  finally { pendingHashes.delete(uid); }
}

// A stale snapshot can at most trigger unnecessary work. This grants no authority.
export function adminCandidate(records: Records, { challengeId, otp }: Otp, now: number) {
  const row = records.map<string, Challenge>('challenges').get(challengeId);
  if (!row?.ready || row.expiresAt <= now || !records.map<string, Account>('accounts').get(row.uid)?.admin) return;
  const digest = createHmac('sha256', records.secret('authority-v1')).update(challengeId + otp).digest();
  return timingSafeEqual(row.digest, digest) ? row.uid : undefined;
}

// Consume the intent before handing it to an adapter. An uncertain delivery
// requires a replacement challenge, never another send of the old code.
export async function takeOtpIntent(records: Records, challengeId: string, now: number, load: Controls['load']) {
  const row = pendingChallenge(records, challengeId, now);
  if (!row?.intent) return;
  if ((await load(row.uid)).generation !== generation(records, challengeId)) return;
  const otp = deriveOtp(records, challengeId);
  delete row.intent;
  return { uid: row.uid, challengeId, otp, expiresAt: row.expiresAt };
}

export async function acknowledgeOtp(records: Records, challengeId: string, now: number, delivered: boolean, load: Controls['load']) {
  const row = pendingChallenge(records, challengeId, now);
  if (!row || row.intent) return;
  if (delivered && (await load(row.uid)).generation === generation(records, challengeId)) row.ready = true;
  else records.map<string, Challenge>('challenges').delete(challengeId);
}
