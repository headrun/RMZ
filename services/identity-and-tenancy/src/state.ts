import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Records } from '@rmz/db-core';
import type { GrantBinding, GrantRecord, GrantWriter } from '@rmz/auth-rbac';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import { id } from '@rmz/contracts/core';
import type { Authority, Input, Output } from '@rmz/contracts';
import { ServiceError, type Context } from '@rmz/service-runtime';
import { employeeAccessPermissions, employeeResources, type EmployeeResourceGrant, type EmployeeResourceSource, type ResourceIndex } from './resources.ts';
import { isVisitorGrant, visitorGrants, type VisitIndex, type Visitor, type VisitorActive, type VisitSession } from './visitor.ts';
import { createAuthority, type AuthorityOptions, type Controls, type Grant, type GrantSeed, type Role, type Scope } from './authority.ts';
import { firstAdministrators, type Registration } from './first-administrator.ts';

export type Site = { tenant: string; campus: string };
type Member = Site & { uid: string; employmentId: string; version: number; invitationId?: string };
type Session = Site & {
  sessionId: string; token: string; uid: string; version: number; mfa: boolean;
  ids: Set<string>; invitationId?: string; resources?: Map<string, number>; visit?: VisitSession;
};
type Notice = Site & { purposeId: string; noticeVersion: number; title: string; text: string };
type EmployeePolicy = Site & {
  minimumLevel: GrantSeed['level']; permissions: readonly (typeof employeeAccessPermissions[number])[];
};
type SignInContext = Pick<Context, 'tenant' | 'campus' | 'correlationId' | 'operationId'>;
export type SessionCompletion = Required<SignInContext> & {
  result: Extract<Output<'verifySignIn'>['result'], { state: 'SIGNED_IN' }>;
};
export interface Options extends Partial<Omit<AuthorityOptions, 'sendOtp' | 'createCustomToken'>> {
  /** Trusted server selection, bound at challenge creation and sign-in. Never copy it from a public request. */
  narrowSessionGrantIds?: readonly string[];
  sendOtp?: (delivery: Parameters<AuthorityOptions['sendOtp']>[0] & { workEmail?: string }) => Promise<void> | void;
  onSession?: (records: GrantRecord[], completion: SessionCompletion) => void;
  /** A private exercise deployment isolates registration, policy and duty
   * records from the live directory. A client cannot opt in to this mode. */
  administrationExercise?: (actor: Authority, operation: string, input: unknown, nowMs: number) => boolean;
  /** Mandatory for an exercise deployment. Evaluated under the S01 lock
   * before importing any rows, independently of gateway policy. */
  employeeImportEligible?: (source: Input<'importEmployees'>['source']) => boolean;
  /** A private deployment can further restrict who may issue an employee
   * credential. The normal grant and sole-employment checks always apply. */
  loginCodeEligible?: (actor: Authority, uid: string, employmentId: string) => boolean;
  registrations?: Registration[];
  assignments?: (Site & Input<'assignOperatorDuty'> & { uid: string; level: GrantSeed['level']; permissions: string[] })[];
  employeeGrantPolicy?: readonly EmployeePolicy[];
  employeeResources?: EmployeeResourceSource;
  notices?: Notice[];
  visitors?: (Visitor & { proof: string; expiresAt: number })[];
  visitorActive?: VisitorActive;
  privacyDestinations?: string[];
}
export const key = (s: Site, ...parts: string[]) => JSON.stringify([s.tenant, s.campus, ...parts]);
export const same = (a: Site, b: Site) => a.tenant === b.tenant && a.campus === b.campus;
export const scope = (s: Site): Scope => ({ tenantId: s.tenant, campusId: s.campus });
export const iso = (n: number) => new Date(n).toISOString();
export const isAdmin = (role: string) => role === 'site-admin' || role === 'tenant-admin';
export function check(ok: unknown, code: ConstructorParameters<typeof ServiceError>[0] = 'FORBIDDEN'): asserts ok {
  if (!ok) throw new ServiceError(code);
}
export function version(row: { version: number }, expected: number) {
  check(row.version === expected, 'VERSION_CONFLICT');
}
export function page<T>(rows: T[], { cursor, limit = 50 }: { cursor?: string; limit?: number }) {
  const start = cursor ? Number(cursor) : 0;
  check(Number.isSafeInteger(start) && start >= 0 && start <= rows.length, 'INVALID_INPUT');
  return { items: rows.slice(start, start + limit), ...(start + limit < rows.length ? { nextCursor: String(start + limit) } : {}) };
}
export function grantView(g: Grant, version = 1) {
  return {
    grantId: g.grantId, version, role: g.role, resourceId: g.resourceId ?? g.tenantId,
    level: g.level, startsAt: iso(g.startsAt), ...(g.shiftId ? { shiftId: g.shiftId } : {}),
    ...(g.endsAt < Number.MAX_SAFE_INTEGER ? { endsAt: iso(g.endsAt) } : {}),
  };
}

const shared = ['getIdentitySession', 'revokeIdentitySession', 'getIdentityOperation'] as const;
const manage = ['configureCampusAccess', 'importEmployees', 'getEmployeeImport', 'resolveImportRow', 'confirmEmployeeImport',
  'issueLoginCode', 'revokeGrant', 'offboardEmployee', 'getEmployeeDeparture'] as const;
const privacy = ['getConsentChoices', 'setConsentChoice', 'requestIdentityPrivacy', 'getIdentityPrivacy'] as const;
const permissions = {
  'site-admin': [...manage, 'registerTenant', 'listVerificationCases', 'decideVerification', 'assignOperatorDuty'],
  'tenant-admin': [...manage, 'resolveGuestContacts', 'listRecentGuests'],
  employee: [...privacy, 'requestAccessReview', 'getMyAccessReview', 'resolveGuestContacts', 'listRecentGuests'],
  visitor: [...privacy, 'issueVisitorHandoff'],
} as const;

export function allowed(role: Role): string[] {
  const specific = role in permissions ? permissions[role as keyof typeof permissions] : [];
  return [...shared, ...specific].map(name => domain.operations[name].permission);
}
const shiftDuty = new Set(['guard', 'supervisor', 'parking', 'valet', 'runner', 'facilities', 'reception', 'lobby-manager']);
type Rule = Input<'configureCampusAccess'>['rules'][number];
export type State = ReturnType<typeof createState>;
export function createState(options: Options, records?: Records, controls?: Controls) {
  function map<V>(name: string) {
    return records?.map<string, V>(name) ?? new Map<string, V>();
  }
  function set(name: string) {
    return records?.set<string>(name) ?? new Set<string>();
  }
  const fresh = !records?.set<string>('initialized').has('accounts');
  const clock = options.clock ?? Date.now;
  const pepper = records?.secret('identity-v1') ?? randomBytes(32);
  const digest = (s: string) => createHmac('sha256', pepper).update(s).digest('hex');
  const contacts = map<string>('contacts');
  const members = map<Member>('members');
  const sessions = map<Session>('sessions');
  const rules = map<Rule[]>('rules');
  const subjects = map<string>('subjects');
  const visitIndex = map<VisitIndex>('visitIndex');
  const visitBindings = visitorGrants(options.visitorActive, visitIndex, set('closedVisits'), digest, clock);
  const resources = map<ResourceIndex>('resourceIndex');
  const expand = employeeResources(options.employeeResources, resources, digest, clock);
  const appointments = firstAdministrators(options.registrations, options.accounts ?? [], records?.actor, digest,
    map<string>('firstAdministrators'));
  const accounts = [...options.accounts ?? [], ...appointments.active];
  const employeePolicies = new Map<string, EmployeePolicy>();
  for (const policy of options.employeeGrantPolicy ?? []) {
    if (records && !same(policy, records.actor)) continue;
    check(id.safeParse(policy.tenant).success && id.safeParse(policy.campus).success &&
      !employeePolicies.has(key(policy)) && [1, 2, 3].includes(policy.minimumLevel) &&
      Array.isArray(policy.permissions) && policy.permissions.every(p => employeeAccessPermissions.includes(p)), 'INVALID_INPUT');
    employeePolicies.set(key(policy), structuredClone(policy));
  }
  function employeePermissions(site: Site, level: number) {
    const policy = employeePolicies.get(key(site));
    return policy && level >= policy.minimumLevel ? [...new Set(policy.permissions)] : [];
  }
  const engine = createAuthority({
    clock, accounts,
    async sendOtp(message, target) {
      check(options.sendOtp, 'UNAVAILABLE');
      const workEmail = target && contacts.get(key({ tenant: target.tenantId, campus: target.campusId }, message.uid));
      await options.sendOtp({ ...message, ...(workEmail ? { workEmail } : {}) });
    },
  }, records, controls, true, options.narrowSessionGrantIds);
  function index(uid: string, grant: Grant, invitationId?: string) {
    const { tenantId: tenant, campusId: campus, role, grantId, resourceId } = grant;
    const site = { tenant, campus };
    check(!subjects.has(key(site, grantId)) && !resources.has(grantId) && tenant !== 'identity-vault' && campus !== 'identity-vault', 'CONFLICT');
    check(!shiftDuty.has(role) || (grant.shiftId && grant.endsAt !== Number.MAX_SAFE_INTEGER), 'INVALID_INPUT');
    check(!isAdmin(role) || resourceId === tenant, 'INVALID_INPUT');
    check(resourceId && id.safeParse(resourceId).success && id.safeParse(grantId).success
      && (!grant.shiftId || (id.safeParse(grant.shiftId).success && grant.endsAt < Number.MAX_SAFE_INTEGER)), 'INVALID_INPUT');
    subjects.set(key(site, grantId), uid);
    if (role === 'employee') {
      check(!members.has(key(site, resourceId)), 'CONFLICT');
      members.set(key(site, resourceId), { ...site, uid, employmentId: resourceId, version: 1, invitationId });
    }
  }
  if (fresh) for (const { uid } of accounts) for (const grant of engine.grantsFor(uid)) index(uid, grant);
  function appointAdministrator(registration: Registration) {
    appointments.activate(registration, account => {
      const { grantId } = account.grants[0];
      check(grantId && !subjects.has(key(registration, grantId)) && !resources.has(grantId), 'CONFLICT');
      engine.appointTenantAdministrator(account);
      index(account.uid, engine.grantsFor(account.uid)[0]);
    });
  }
  function addGrant(uid: string, seed: GrantSeed, invitationId?: string) {
    // Only trusted provisioning supplies a stable assignment ID. Enrolment and
    // duty handlers construct their own seeds without a caller-selected ID.
    const grantId = seed.grantId ?? randomUUID();
    engine.assignDuty(uid, { ...seed, grantId });
    const grant = engine.grantsFor(uid).find(g => g.grantId === grantId);
    check(grant, 'INTERNAL');
    index(uid, grant, invitationId);
    return grant;
  }
  function token(s: Session) {
    return records ? records.open<string>('session-' + s.sessionId, s.token) : s.token;
  }
  function bindings(s: Session, refresh = false) {
    const current = engine.inspect(token(s));
    check(current.uid === s.uid);
    return current.grants.flatMap(g => {
      if (g.tenantId !== s.tenant || g.campusId !== s.campus || !s.ids.has(g.grantId) || !g.resourceId) return [];
      if (current.adminAccount && !s.mfa) return [];
      if (g.role === 'visitor' && !s.visit && (!s.invitationId || options.visitorActive?.({
        tenant: s.tenant, campus: s.campus, invitationId: s.invitationId, uid: s.uid,
      }) !== true)) return [];
      const policy = rules.get(key(s)) ?? [];
      // A guest account is a membership anchor only. Never inherit service
      // permissions shared with another invitation or an earlier visit.
      const extra = g.role === 'visitor' ? [] : g.permissions.filter(p => !p.startsWith(domain.name + '.'));
      const permitted = [...allowed(g.role), ...extra]
        .filter(p => !policy.some(r => r.targetRole === g.role && r.permission === p && r.minimumLevel > g.level));
      const authority: Authority = {
        tenant: s.tenant, campus: s.campus, principal: current.uid, sessionId: s.sessionId,
        grantId: g.grantId, grantVersion: 1, role: g.role, resource: g.resourceId, permissions: permitted,
        ...(g.shiftId ? { shiftId: g.shiftId } : {}),
      };
      const record: GrantRecord = {
        authority, sessionActive: true, grantActive: true, level: g.level, mfaVerified: s.mfa,
        adminAccount: current.adminAccount,
        sessionExpiresAtMs: Math.min(current.expiresAt, current.idleUntil), grantStartsAtMs: g.startsAt,
        ...(g.endsAt !== Number.MAX_SAFE_INTEGER ? { grantEndsAtMs: g.endsAt } : {}),
      };
      if (g.role === 'visitor' && s.visit && s.invitationId) {
        return visitBindings(g, record, s.visit, s.invitationId, refresh);
      }
      if (g.role !== 'employee') return [{ record, grant: g }];
      const member = members.get(key(s, g.resourceId));
      if (!member || member.uid !== current.uid || member.employmentId !== g.resourceId) return [];
      const secondary = expand(g, record, s.resources ??= new Map<string, number>(), refresh);
      return [{ record, grant: g }, ...secondary.filter(b => !subjects.has(key(s, b.grant.grantId)))];
    });
  }
  function lookup(binding: GrantBinding) {
    const s = sessions.get(binding.sessionId);
    if (!s || s.uid !== binding.principal || !same(s, binding)) return null;
    try {
      return bindings(s).find(({ record: { authority: a } }) =>
        a.grantId === binding.grantId && a.grantVersion === binding.grantVersion &&
        a.role === binding.role && a.shiftId === binding.shiftId && a.resource === binding.resource)?.record ?? null;
    } catch {
      return null;
    }
  }
  function refreshResources(primary: GrantBinding): EmployeeResourceGrant[] {
    const session = sessions.get(primary.sessionId);
    if (!session || primary.role !== 'employee' || primary.shiftId ||
      !lookup(primary)?.authority.permissions.includes(domain.operations.getIdentitySession.permission)) return [];
    return bindings(session, true).map(b => b.record)
      .filter((record): record is EmployeeResourceGrant => 'parentGrantId' in record &&
        record.parentGrantId === primary.grantId && record.authority.principal === primary.principal);
  }
  const resourceGrants = async (primary: GrantBinding, signal: AbortSignal) =>
    signal.aborted ? [] : refreshResources(primary);
  function refreshParking(primary: GrantBinding) {
    const session = sessions.get(primary.sessionId);
    if (!session || primary.role !== 'visitor' || primary.shiftId || session.visit?.assignment.kind !== 'VISIT') return null;
    const parent = lookup(primary);
    if (!isVisitorGrant(parent) || parent.kind !== 'VISIT' || !parent.services?.includes('PARKING')) return null;
    const child = bindings(session, true).map(b => b.record).find(record =>
      isVisitorGrant(record) && record.kind === 'VISIT_PARKING_PAYMENT' && record.parentGrantId === primary.grantId);
    return isVisitorGrant(child) ? child : null;
  }
  const parkingGrant = async (primary: GrantBinding, signal: AbortSignal) =>
    signal.aborted ? null : refreshParking(primary);
  const writer: GrantWriter = async (binding, signal) => signal.aborted ? null : lookup(binding);
  function active(c: Pick<Context, 'operation' | 'authority'>) {
    const a = c.authority;
    const record = lookup(a);
    const s = sessions.get(a.sessionId);
    check(s && record?.authority.permissions.includes(domain.name + '.' + c.operation));
    engine.inspect(token(s), true);
    return s;
  }
  function signedIn(site: SignInContext, login: { uid: string; sessionToken: string; expiresAt: number; employmentId?: string }, mfa: boolean,
    visitor?: Visitor & { expiresAt: number }) {
    const { tenant, campus } = site;
    const { invitationId, assignment } = visitor ?? {};
    const { uid, sessionToken: token, expiresAt } = login;
    const ids = new Set(engine.inspect(token).grants.filter(g => {
      if (invitationId) return g.role === 'visitor' && g.tenantId === tenant && g.campusId === campus &&
        (!assignment || assignment.memberId === g.resourceId);
      if (login.employmentId) return g.role === 'employee' && g.resourceId === login.employmentId;
      return g.role !== 'visitor';
    }).map(g => g.grantId));
    const sessionId = randomUUID();
    const s: Session = { sessionId, tenant, campus, uid, mfa, version: 1, ids, invitationId,
      token: records ? records.seal('session-' + sessionId, token) : token };
    if (assignment && visitor) s.visit = {
      assignment: structuredClone(assignment),
      until: assignment.kind === 'VISIT' ? expiresAt : Math.min(expiresAt, visitor.expiresAt, clock() + 300000),
    };
    try {
      const records = bindings(s, true).map(b => b.record);
      check(records.length, 'UNAUTHENTICATED');
      sessions.set(sessionId, s);
      const { correlationId, operationId } = site;
      check(operationId, 'INVALID_INPUT');
      const result = { state: 'SIGNED_IN', uid, sessionId, version: 1, expiresAt: iso(s.visit?.until ?? expiresAt) } as const;
      options.onSession?.(records, { tenant, campus, correlationId, operationId, result: { ...result } });
      return { result };
    } catch (error) {
      sessions.delete(sessionId);
      engine.signOut(token);
      throw error;
    }
  }
  function requireReceipt(site: Site, id: string, permission: string) {
    if (records) {
      const actor = records.actor;
      check(same(site, actor) && actor.role === 'identity-reconciler' && actor.resource === id &&
        actor.permissions.includes(domain.name + '.' + permission));
    }
  }
  return { options, clock, digest, engine, map, set, token, requireReceipt, records, sessions, members, subjects, rules, contacts,
    visitIndex, addGrant, appointAdministrator, active, writer, lookup, bindings, signedIn, employeePermissions, resources, refreshResources, resourceGrants,
    parkingGrant, refreshParking };
}
