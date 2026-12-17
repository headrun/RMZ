import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import type { Authority, Input } from '@rmz/contracts';
import { z } from 'zod';
import { matches, type GrantBinding, type GrantRecord } from '../../../packages/auth-rbac/src/grant.ts';
import { ServiceError, type PersistenceOptions } from '../../../packages/service-runtime/src/index.ts';
import { createPostgresService, type Options as IdentityOptions } from '../../../services/identity-and-tenancy/src/index.ts';
import { companyMembers } from '../../../services/identity-and-tenancy/src/company-members.ts';
import { employeeCodeVersion } from '../../../services/identity-and-tenancy/src/employer-code.ts';
import { provisionEmployee } from '../../../services/identity-and-tenancy/src/provision-employee.ts';
import { confirmAdminStepUp } from '../../../services/identity-and-tenancy/src/step-up.ts';
import type { IdentityFactor } from '../auth/store.ts';
import { headrunDomain, isCompanyRecipient } from '../edge/otp.ts';
import { memberFactor } from './members.ts';
import { sampleDuty, samplePolicy, sampleRegistration } from './samples.ts';

type Options = IdentityOptions & Required<Pick<IdentityOptions, 'onSession' | 'sendOtp' | 'employeeResources' | 'visitorActive'>>;
type PilotOptions = Options & Required<Pick<IdentityOptions, 'employeeImportEligible'>>;
type Persistence = Pick<PersistenceOptions, 'pool' | 'key'>;
export interface AdminFactors {
  totpSecret: Buffer;
  passwordVerifier: { salt: Buffer; digest: Buffer };
}
export type FirstAdministrator = AdminFactors & Input<'registerTenant'> & {
  uid: string; grantId: string; workEmail: string;
};
type Nominee = Pick<NonNullable<IdentityFactor['nominee']>, 'principal' | 'grantId'>;

const site = { tenant: 'headrun', campus: 'headrun-pilot' } as const;
const company = { ...site, companyDomain: headrunDomain, verifiedDomainRef: 'headrun-pilot-company-v1' } as const;
const administrator = 'pilot-administrator';
const employee = 'pilot-employee';
const employment = {
  tenantId: site.tenant, campusId: site.campus, resourceId: 'employment-headrun', role: 'employee',
  level: 2, grantId: 'pilot-employee-employment-headrun',
} as const;
const operations = domain.operations;
const sessionRead = operations.getIdentitySession.permission;
const revoke = operations.revokeIdentitySession.permission;
const bootstrap = operations.verifySignIn.permission;
function refuse(): never { throw new ServiceError('FORBIDDEN'); }

function assignment(portal: string) {
  const role = portal === 'admin' ? 'site-admin' : portal === 'tenant' ? 'tenant-admin' : refuse();
  return { tenantId: site.tenant, campusId: site.campus, resourceId: site.tenant, role,
    level: 3, grantId: 'pilot-' + role + '-' + site.tenant } as const;
}

export function adminBinding(portal: string, sessionId: string, nominee?: Nominee): GrantBinding {
  const { role, grantId, resourceId } = assignment(portal);
  if (nominee && portal !== 'tenant') return refuse();
  return { ...site, principal: nominee?.principal ?? administrator, sessionId,
    grantId: nominee?.grantId ?? grantId, role, resource: resourceId, grantVersion: 1 };
}

export function employeeBinding(sessionId: string): GrantBinding {
  const { role, grantId, resourceId } = employment;
  return { ...site, principal: employee, sessionId, grantId, role, resource: resourceId, grantVersion: 1 };
}

function bindingFor(portal: string, sessionId: string, nominee?: Nominee) {
  return portal === 'customer' ? employeeBinding(sessionId) : adminBinding(portal, sessionId, nominee);
}

function validRecord(binding: GrantBinding, row: GrantRecord) {
  const admin = binding.role === 'tenant-admin' || binding.role === 'site-admin';
  return row.sessionActive && row.grantActive && row.adminAccount === admin && row.mfaVerified === admin &&
    row.level === (admin ? 3 : employment.level) && matches(binding, row.authority) &&
    row.authority.permissions.includes(sessionRead);
}

export function importRecipientAllowed(address: string, memberDomain?: typeof headrunDomain) {
  return address.endsWith('@example.invalid') ||
    memberDomain === headrunDomain && isCompanyRecipient(address.toLowerCase());
}

export function importSourceAllowed(source: Input<'importEmployees'>['source'], memberDomain?: typeof headrunDomain) {
  if (source.kind === 'INDIVIDUAL') return importRecipientAllowed(source.employee.workEmail, memberDomain);
  if (source.kind === 'BULK') return source.rows.every(row => !row.workEmail || importRecipientAllowed(row.workEmail, memberDomain));
  return source.kind === 'CODES';
}

/** Legacy exercises remain isolated. A company deployment admits only the
 * exact approved registration, and no appointment without a real nominee. */
export function allowedIdentitySample(actor: Authority, operation: string, input: unknown, nowMs = Date.now(),
  registration?: Input<'registerTenant'> | null) {
  if (operation !== 'registerTenant' && operation !== 'assignOperatorDuty' && operation !== 'configureCampusAccess') {
    return true;
  }
  if (!matches(adminBinding('admin', actor.sessionId), actor) ||
      !actor.permissions.includes(operations[operation].permission)) return false;
  if (registration !== undefined) {
    return registration !== null && operation === 'registerTenant' && isDeepStrictEqual(input, registration);
  }
  const sample = operation === 'registerTenant' ? sampleRegistration
    : operation === 'assignOperatorDuty' ? sampleDuty(nowMs) : samplePolicy(1);
  return isDeepStrictEqual(input, sample);
}

/** The public campus dispatcher has no login or provider capability. Only the
 * private adapter below may ask S01 to deliver a challenge or attach a session. */
export function identityOptions(admin?: AdminFactors, memberDomain?: typeof headrunDomain,
  firstAdministrator?: FirstAdministrator): PilotOptions {
  if (memberDomain !== undefined && memberDomain !== headrunDomain) return refuse();
  const registration = firstAdministrator && {
    registrationRef: firstAdministrator.registrationRef, firstAdminRef: firstAdministrator.firstAdminRef,
  };
  if (firstAdministrator) {
    const { uid, grantId, workEmail, totpSecret, passwordVerifier } = firstAdministrator;
    if (!admin || !memberDomain || !isCompanyRecipient(workEmail) ||
      !z.uuidv4().safeParse(uid).success || !z.uuidv4().safeParse(grantId).success ||
      !operations.registerTenant.input.safeParse(registration).success ||
      isDeepStrictEqual(registration, sampleRegistration) ||
      ![totpSecret, passwordVerifier?.salt, passwordVerifier?.digest].every(value => Buffer.isBuffer(value) && value.length === 32) ||
      totpSecret.equals(admin.totpSecret) || passwordVerifier.salt.equals(admin.passwordVerifier.salt)) return refuse();
  }
  const accounts: NonNullable<Options['accounts']> = [{ uid: employee, grants: [{ ...employment }] }];
  const options: PilotOptions = {
    accounts, narrowSessionGrantIds: [], employeeResources: () => [], visitorActive: () => false,
    sendOtp: refuse, onSession: refuse,
    registrations: [{ ...site, ...(registration ?? sampleRegistration), ...(memberDomain && company),
      ...(firstAdministrator && { firstAdministrator: {
        uid: firstAdministrator.uid, grantId: firstAdministrator.grantId, workEmail: firstAdministrator.workEmail,
        totpSecret: Buffer.from(firstAdministrator.totpSecret),
        passwordVerifier: { salt: Buffer.from(firstAdministrator.passwordVerifier.salt),
          digest: Buffer.from(firstAdministrator.passwordVerifier.digest) },
      } }) }],
    administrationExercise: (actor, operation, input, now) =>
      allowedIdentitySample(actor, operation, input, now, memberDomain ? registration ?? null : undefined),
    employeeImportEligible: source => importSourceAllowed(source, memberDomain),
    loginCodeEligible: () => false,
    notices: [
      { ...site, purposeId: 'indoor-location', noticeVersion: 1, title: 'Indoor location',
        text: 'Use your indoor position to guide you around campus. The pilot saves this choice without tracking your device.' },
      { ...site, purposeId: 'personalised-offers', noticeVersion: 1, title: 'Personalised offers',
        text: 'Use campus purchases to suggest offers. The pilot saves this choice and shows everyone the same offers.' },
    ],
  };
  if (!admin) return options;
  const { salt, digest } = admin.passwordVerifier;
  if (![admin.totpSecret, salt, digest].every(value => Buffer.isBuffer(value) && value.length === 32)) {
    throw new TypeError('Invalid administrator factors');
  }
  accounts.unshift({
    uid: administrator, grants: [assignment('admin'), assignment('tenant')], totpSecret: Buffer.from(admin.totpSecret),
    passwordVerifier: { salt: Buffer.from(salt), digest: Buffer.from(digest) },
  });
  return options;
}

/** Only the server's browser authenticator may call this adapter after checking
 * the invitation, portal, account revision and browser credential or challenge.
 * Session IDs and grant metadata are never credentials. */
export async function setupIdentity(options: Options, persistence: Persistence): Promise<IdentityFactor> {
  if (typeof options.employeeImportEligible !== 'function') return refuse();
  const admin = options.accounts?.find(account => account.uid === administrator);
  const customer = options.accounts?.find(account => account.uid === employee);
  // The one invitation has exactly one employee and at most one administrator.
  // Never choose a matching record from a larger or ambiguous directory.
  const exactAccounts = options.accounts?.length === Number(!!admin) + Number(!!customer);
  const adminEnabled = exactAccounts && !!admin?.totpSecret && !!admin.passwordVerifier &&
    isDeepStrictEqual(admin.grants, [assignment('admin'), assignment('tenant')]);
  const customerEnabled = exactAccounts && isDeepStrictEqual(customer, { uid: employee, grants: [employment] });
  const enabled = (portal: string) => portal === 'customer' ? customerEnabled
    : (portal === 'tenant' || portal === 'admin') && adminEnabled;
  const database = { pool: persistence.pool, key: Buffer.from(persistence.key) };
  const configured = options.registrations?.find(row => row.firstAdministrator);
  const appointee = configured?.firstAdministrator;
  if (appointee && (!adminEnabled || !customerEnabled || !isCompanyRecipient(appointee.workEmail) ||
    configured?.companyDomain !== headrunDomain || configured.verifiedDomainRef !== company.verifiedDomainRef ||
    configured.tenant !== site.tenant || configured.campus !== site.campus)) return refuse();
  if (customerEnabled) {
    const { grantId, resourceId, level } = employment;
    await provisionEmployee(database, { ...site, uid: employee, grantId, resourceId, level });
  }

  function login(portal: string, callbacks: Pick<Partial<Options>, 'onSession' | 'sendOtp'>,
    isCurrent?: () => boolean | Promise<boolean>) {
    if (!enabled(portal)) return refuse();
    const { grantId } = portal === 'customer' ? employment : assignment(portal);
    return bootstrapService([grantId], callbacks, isCurrent);
  }

  function bootstrapService(ids: readonly string[], callbacks: Pick<Partial<Options>, 'onSession' | 'sendOtp'>,
    isCurrent: () => boolean | Promise<boolean> = () => true) {
    return createPostgresService({ ...options, ...callbacks, narrowSessionGrantIds: ids }, {
      ...database,
      verify: (actor, permission) => permission === bootstrap && actor.role === 'bootstrap' &&
        actor.tenant === site.tenant && actor.campus === site.campus && actor.principal === 'bootstrap' &&
        actor.resource === 'bootstrap' && actor.grantId === 'bootstrap' && actor.grantVersion === 0 &&
        actor.sessionId === 'bootstrap' && !actor.shiftId && isCurrent(),
    });
  }

  function authenticated(binding: GrantBinding, action: typeof sessionRead | typeof revoke, signal?: AbortSignal) {
    if (binding.role === 'employee' ? !customerEnabled : !adminEnabled) return refuse();
    const actor: Authority = { ...binding, permissions: [action] };
    const service = createPostgresService(options, {
      ...database,
      verify: (candidate, permission) => !signal?.aborted && permission === action && matches(binding, candidate),
    });
    return { service, actor };
  }

  async function tenantBinding(sessionId: string, signal?: AbortSignal) {
    if (appointee) {
      const binding = adminBinding('tenant', sessionId, { principal: appointee.uid, grantId: appointee.grantId });
      const row = await authenticated(binding, sessionRead, signal).service.writer(binding, signal ?? new AbortController().signal);
      if (row && validRecord(binding, row)) return binding;
    }
    return adminBinding('tenant', sessionId);
  }

  // Host eligibility is checked before acquiring the S01 lock, under it and
  // again at commit. The callback reads only the separate browser-session DB.
  function hostCheck(current: (signal: AbortSignal) => Promise<boolean>, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(10_000);
    const budget = signal ? AbortSignal.any([signal, timeout]) : timeout;
    return async () => !budget.aborted && await current(budget) === true && !budget.aborted;
  }

  async function verifyProof(portal: string, proof: unknown, isCurrent?: () => Promise<boolean>, nominee?: Nominee) {
    const principal = nominee?.principal ?? (portal === 'customer' ? employee : administrator);
    const correlationId = randomUUID();
    const operationId = randomUUID();
    let attached: string | undefined;
    const onSession: Options['onSession'] = (records, completion) => {
      const { result } = completion;
      const [record] = records;
      if (records.length !== 1 || !validRecord(bindingFor(portal, result.sessionId, nominee), record) ||
        completion.tenant !== site.tenant || completion.campus !== site.campus || result.uid !== principal ||
        completion.correlationId !== correlationId || completion.operationId !== operationId) return;
      attached = result.sessionId;
    };
    const service = nominee ? bootstrapService([nominee.grantId], { onSession }, isCurrent)
      : login(portal, { onSession }, isCurrent);
    const { result } = operations.verifySignIn.output.parse(await service.dispatch({
      domain: domain.name, operation: 'verifySignIn', ...site, correlationId, operationId, input: { proof },
    }));
    if (result.state !== 'SIGNED_IN' || result.uid !== principal || result.sessionId !== attached) {
      throw new ServiceError('UNKNOWN_OUTCOME');
    }
    return { sessionId: attached, principal };
  }

  async function issueCode(target: { uid: string; resourceId: string; grantId: string; level: 1 | 2 },
    tenantSessionId: string, operationId: string, current: (signal: AbortSignal) => Promise<boolean>, signal?: AbortSignal) {
    if (!adminEnabled || !customerEnabled || typeof current !== 'function') return refuse();
    const issuer = target.uid === employee ? adminBinding('tenant', tenantSessionId) :
      await tenantBinding(tenantSessionId, signal);
    const permission = operations.issueLoginCode.permission;
    const actor: Authority = { ...issuer, permissions: [permission] };
    const isCurrent = hostCheck(current, signal);
    const config: PersistenceOptions = {
      ...database,
      verify: (candidate, action) => action === permission && matches(issuer, candidate) && isCurrent(),
    };
    const { resourceId } = target;
    const expectedVersion = await employeeCodeVersion(options, config, actor, target);
    const service = createPostgresService({
      ...options, loginCodeEligible: (candidate, uid, id) =>
        matches(issuer, candidate) && uid === target.uid && id === resourceId,
    }, config);
    try {
      return operations.issueLoginCode.output.parse(await service.dispatch({
        domain: domain.name, operation: 'issueLoginCode', ...site, authority: actor, operationId,
        correlationId: randomUUID(), input: { id: resourceId, expectedVersion },
      }));
    } catch (error) {
      // An earlier issuance already advanced the version. Reusing its ID
      // must never disclose the previous credential or issue a replacement.
      if (error instanceof ServiceError && error.code === 'IDEMPOTENCY_CONFLICT') {
        throw new ServiceError('UNKNOWN_OUTCOME');
      }
      throw error;
    }
  }

  async function revokeSession(binding: GrantBinding) {
    const { sessionId } = binding;
    const { service, actor } = authenticated(binding, revoke);
    // Reconcile a lost logout acknowledgement against the writer. Do not
    // re-submit a credential or revoke a newer session on the same account.
    if (!await service.writer(binding, new AbortController().signal)) return;
    await service.dispatch({
      domain: domain.name, operation: 'revokeIdentitySession', ...site, authority: actor,
      operationId: randomUUID(), correlationId: randomUUID(), input: { id: sessionId, expectedVersion: 1 },
    });
  }

  const optedIn = options.registrations?.some(row => row.companyDomain || row.verifiedDomainRef);
  const members = optedIn && customerEnabled ? memberFactor({
    site, login: bootstrapService, hostCheck, issueCode, revokeSession, adminEnabled,
    tenantBinding,
    directory: await companyMembers(options, database, company),
  }) : undefined;

  async function request(portal: string, deliver: Parameters<IdentityFactor['request']>[1], nominee?: Nominee) {
    const principal = nominee?.principal ?? (portal === 'customer' ? employee : administrator);
    let delivered: string | undefined;
    const sendOtp: Options['sendOtp'] = async ({ uid, challengeId, otp, expiresAt, workEmail }) => {
      if (uid !== principal || workEmail || delivered) return refuse();
      await deliver({ challengeId, otp, expiresAt });
      delivered = challengeId;
    };
    const service = nominee ? bootstrapService([nominee.grantId], { sendOtp }) : login(portal, { sendOtp });
    const result = operations.requestOtp.output.parse(await service.dispatch({
      domain: domain.name, operation: 'requestOtp', ...site, correlationId: randomUUID(), operationId: randomUUID(),
      input: { target: { kind: 'ACCOUNT', uid: principal } },
    }));
    // S01 deliberately conceals throttling, missing accounts and failed
    // delivery from public callers. Never let the host mark these as sent.
    if (delivered !== result.challengeId) throw new ServiceError('UNAVAILABLE');
  }

  const subject = appointee && { principal: appointee.uid, grantId: appointee.grantId };
  const nominee: IdentityFactor['nominee'] = subject && configured && appointee?.workEmail ? {
    ...subject, workEmail: appointee.workEmail,
    registration: { registrationRef: configured.registrationRef, firstAdminRef: configured.firstAdminRef },
    request: deliver => request('tenant', deliver, subject),
    verify: ({ challengeId, otp, password, totp }) =>
      verifyProof('tenant', { kind: 'ADMIN', challengeId, otp, password, totp }, undefined, subject),
  } : undefined;

  return {
    ...(members && { members }),
    ...(nominee && { nominee }),
    request: (portal, deliver) => request(portal, deliver),

    verify(portal, { challengeId, otp, password, totp }) {
      return verifyProof(portal, portal === 'customer' ? { kind: 'OTP', challengeId, otp }
        : { kind: 'ADMIN', challengeId, otp, password, totp });
    },

    issueEmployerCode(tenantSessionId, operationId, current, signal) {
      return issueCode({ ...employment, uid: employee }, tenantSessionId, operationId, current, signal);
    },

    async verifyEmployerCode(code, current, signal) {
      if (!adminEnabled || !customerEnabled || typeof current !== 'function') return refuse();
      return verifyProof('customer', { kind: 'CODE', code }, hostCheck(current, signal));
    },

    async current(portal, sessionId, signal, touch = false, principal) {
      if (!enabled(portal) || signal?.aborted) return false;
      const binding = portal === 'tenant' ? await tenantBinding(sessionId, signal) : bindingFor(portal, sessionId);
      if (principal !== undefined && principal !== binding.principal) return false;
      const { service, actor } = authenticated(binding, sessionRead, signal);
      try {
        // Internal rechecks (including while committing another service's
        // operation) must not keep an idle browser alive.
        if (!touch) {
          const row = await service.writer(binding, signal ?? new AbortController().signal);
          return !!row && !signal?.aborted && validRecord(binding, row);
        }
        // Touch the S01 idle deadline only on a browser-authenticated request.
        const result = operations.getIdentitySession.output.parse(await service.dispatch({
          domain: domain.name, operation: 'getIdentitySession', ...site, authority: actor,
          correlationId: randomUUID(), input: {},
        }));
        const [grant] = result.grants;
        return !signal?.aborted && result.uid === binding.principal && result.sessionId === sessionId &&
          result.grants.length === 1 && !result.nextCursor && grant.grantId === binding.grantId &&
          grant.level === (portal === 'customer' ? employment.level : 3) && !grant.shiftId &&
          grant.role === binding.role && grant.resourceId === binding.resource && grant.version === binding.grantVersion;
      } catch (error) {
        if (error instanceof ServiceError && ['FORBIDDEN', 'UNAUTHENTICATED'].includes(error.code)) return false;
        throw error;
      }
    },

    async revoke(portal, sessionId) {
      return revokeSession(portal === 'tenant' ? await tenantBinding(sessionId) : bindingFor(portal, sessionId));
    },

    async stepUp(portal, sessionId, totp, signal) {
      if (!adminEnabled || signal?.aborted || (portal !== 'tenant' && portal !== 'admin')) return false;
      const binding = portal === 'tenant' ? await tenantBinding(sessionId, signal) : adminBinding(portal, sessionId);
      return confirmAdminStepUp(options, database, binding, totp, signal);
    },
  };
}
