import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority, type Input, type Output } from '@rmz/contracts';
import { domain as access } from '@rmz/contracts/access-and-safety';
import { domain as identity } from '@rmz/contracts/identity-and-tenancy';
import { checkGrant, type GrantRecord } from '../../../packages/auth-rbac/src/grant.ts';
import { withScope } from '../../../packages/db-core/src/index.ts';
import { createPostgresService as createAccess, type Site } from '../../../services/access-and-safety/src/index.ts';
import { createAdminPasswordVerifier, createPostgresService as createIdentity,
  type Options } from '../../../services/identity-and-tenancy/src/index.ts';
import type { pilotPools } from '../database/index.ts';

type Pools = ReturnType<typeof pilotPools>['pool'];
type Scope = Pick<Authority, 'tenant' | 'campus'>;
type IdentityAction = keyof typeof identity.operations;
type AccessAction = keyof typeof access.operations;
const start = Date.parse('2026-12-16T03:00:00Z');
export const duty = {
  assignmentRef: 'morning', operatorRef: 'security-operator', resourceId: 'gate-a', targetRole: 'guard',
  startsAt: new Date(start).toISOString(), endsAt: new Date(start + 8 * 3_600_000).toISOString(),
} as const;

async function administrator() {
  const password = randomBytes(32).toString('base64url');
  const credentials = {
    uid: randomUUID(), totpSecret: randomBytes(32), passwordVerifier: await createAdminPasswordVerifier(password),
  };
  return { credentials, factors(now: number) {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
    const mac = createHmac('sha256', credentials.totpSecret).update(counter).digest();
    const totp = String((mac.readUInt32BE(mac[31] & 15) & 0x7fffffff) % 100_000_000).padStart(8, '0');
    return { password, totp };
  } };
}

async function appointment(scope: Scope) {
  const nominee = await administrator();
  const registration = { ...scope, registrationRef: randomUUID(), firstAdminRef: randomUUID(),
    firstAdministrator: { ...nominee.credentials, grantId: randomUUID() } };
  return { nominee, registration };
}

/** The Headrun host is intentionally single-site. Exercise the real S01 and
 * S03 writers with synthetic upstream credentials and no external delivery. */
export async function isolationFixture(scopes: Scope[]) {
  const rmz = await administrator();
  const guardUid = randomUUID();
  const sites: Site[] = [];
  const nominees: Awaited<ReturnType<typeof appointment>>[] = [];
  for (const scope of scopes) {
    nominees.push(await appointment(scope));
    sites.push({ ...scope, teamId: duty.resourceId, escalationMs: 60_000, locationMaxAgeMs: 90_000,
      readers: [], rounds: [], duties: [] });
  }
  const identityKey = randomBytes(32);
  const accessKey = randomBytes(32);
  const delivered = new Map<string, { uid: string; otp: string }>();
  const issued = new Map<string, GrantRecord>();
  let now = start;
  const options: Options = {
    clock: () => now,
    accounts: [{ ...rmz.credentials, grants: scopes.map(({ tenant, campus }) => ({
      tenantId: tenant, campusId: campus, role: 'site-admin', level: 3, resourceId: tenant,
    })) }],
    registrations: nominees.map(item => item.registration),
    assignments: scopes.map(scope => ({ ...scope, ...duty, uid: guardUid, level: 2, permissions: [
      operations.listIncidentAlerts.permission, operations.acceptIncident.permission,
      operations.getIncident.permission, operations.recordIncidentResponse.permission,
    ] })),
    employeeGrantPolicy: scopes.map(scope => ({ ...scope, minimumLevel: 1,
      permissions: [operations.createIncident.permission, operations.getIncident.permission,
        operations.listIncidentAlerts.permission, operations.getAccessOperationStatus.permission] })),
    sendOtp({ challengeId, uid, otp }) { delivered.set(challengeId, { uid, otp }); },
    onSession(records, { result }) {
      if (records.length === 1) issued.set(result.sessionId, records[0]);
    },
  };
  const issuedTo = (actor: Authority) => isDeepStrictEqual(issued.get(actor.sessionId)?.authority, actor);

  function connect(pool: Pools) {
    const directory = createIdentity(options, {
      key: identityKey, pool: pool(identity.name),
      // Inside the S01 lock the service must check even a previously issued grant.
      verify: (actor, permission) => actor.role === 'bootstrap'
        ? permission === operations.verifySignIn.permission : issuedTo(actor),
    });
    const current = (actor: Authority) => directory.writer(actor, AbortSignal.timeout(5_000));
    const safety = createAccess({
      sites, now: () => now,
      // Keep the issued session and roster snapshots unchanged after revocation.
      // The Access transaction must still reject them via the Identity writer.
      active: issuedTo,
      onDuty: (scope, shift) => sites.some(site => site.tenant === scope.tenant && site.campus === scope.campus &&
        site.duties.some(row => isDeepStrictEqual(row, shift))),
      entitlement: actor => actor.role === 'employee' && issuedTo(actor) ? {
        tenant: actor.tenant, campus: actor.campus, kind: 'EMPLOYEE', holder: actor.principal,
        employmentId: actor.resource, entitlementId: actor.grantId, version: actor.grantVersion,
        expiresAt: new Date(issued.get(actor.sessionId)!.sessionExpiresAtMs).toISOString(),
      } : undefined,
    }, {
      key: accessKey, pool: pool(access.name),
      async verify(actor, permission) {
        const record = await current(actor);
        return !!record && checkGrant(record, now).permissions.includes(permission);
      },
    });

    async function identityCall<K extends IdentityAction>(scope: Scope, operation: K, input: Input<K>,
      authority?: Authority, operationId: string = randomUUID()) {
      const { tenant, campus } = scope;
      return await directory.dispatch({ tenant, campus, domain: identity.name, operation, input, authority,
        operationId, correlationId: randomUUID() }) as Output<K>;
    }
    function manage<K extends IdentityAction>(actor: Authority, operation: K, input: Input<K>,
      scope: Scope = actor, operationId?: string) {
      return identityCall(scope, operation, input, actor, operationId);
    }
    async function incident<K extends AccessAction>(authority: Authority, operation: K, input: Input<K>,
      operationId: string = randomUUID()) {
      const { tenant, campus } = authority;
      return await safety.dispatch({ tenant, campus, domain: access.name, operation, input, authority,
        operationId, correlationId: randomUUID() }) as Output<K>;
    }
    async function challenge(scope: Scope, uid: string) {
      const { challengeId } = await identityCall(scope, 'requestOtp', { target: { kind: 'ACCOUNT', uid } });
      const message = delivered.get(challengeId);
      delivered.delete(challengeId);
      if (!message) return;
      assert.equal(message.uid, uid);
      return { challengeId, otp: message.otp };
    }
    async function signIn(scope: Scope, proof: Input<'verifySignIn'>['proof']) {
      const { result } = await identityCall(scope, 'verifySignIn', { proof });
      assert.equal(result.state, 'SIGNED_IN');
      const actor = checkGrant(issued.get(result.sessionId) ?? null, now);
      assert.equal(actor.principal, result.uid);
      assert.equal(actor.tenant, scope.tenant);
      assert.equal(actor.campus, scope.campus);
      return actor;
    }
    async function adminLogin(scope: Scope, person: typeof rmz) {
      const message = await challenge(scope, person.credentials.uid);
      assert(message, 'Missing administrator challenge');
      await assert.rejects(signIn(scope, { kind: 'OTP', ...message }), { code: 'UNAUTHENTICATED' });
      const actor = await signIn(scope, { kind: 'ADMIN', ...message, ...person.factors(now) });
      assert.equal((await current(actor))?.mfaVerified, true);
      return actor;
    }
    async function register(scope: Scope) {
      const candidate = nominees.find(({ registration: row }) => row.tenant === scope.tenant && row.campus === scope.campus);
      assert(candidate);
      const { registration, nominee } = candidate;
      now += 30_000; // Each use of the site administrator needs a fresh TOTP step.
      const site = await adminLogin(scope, rmz);
      assert.equal(site.role, 'site-admin');
      const { registrationRef, firstAdminRef, firstAdministrator } = registration;
      assert(!await challenge(scope, firstAdministrator.uid), 'An unappointed administrator received a code');
      const input = { registrationRef, firstAdminRef };
      const key = randomUUID();
      const result = await manage(site, 'registerTenant', input, scope, key);
      assert.deepEqual(await manage(site, 'registerTenant', input, scope, key), result);
      assert.equal(result.tenantId, scope.tenant);
      assert.equal(result.campusId, scope.campus);
      const admin = await adminLogin(scope, nominee);
      assert.equal(admin.role, 'tenant-admin');
      assert.equal(admin.grantId, firstAdministrator.grantId);
      return { site, admin, registration: result };
    }
    async function assign(site: Authority) {
      const grant = await manage(site, 'assignOperatorDuty', duty);
      const message = await challenge(site, guardUid);
      assert(message, 'Missing Security challenge');
      const guard = await signIn(site, { kind: 'OTP', ...message });
      assert(guard.role === 'guard' && guard.shiftId && guard.shiftId === grant.shiftId);
      assert.equal(guard.grantId, grant.grantId);
      const roster = sites.find(row => row.tenant === site.tenant && row.campus === site.campus);
      assert(roster);
      roster.duties.push({ principal: guard.principal, dutyId: grant.grantId, shiftId: guard.shiftId, zoneId: 'north' });
      return guard;
    }
    async function employeeLogin(admin: Authority) {
      const batch = await manage(admin, 'importEmployees', { batchRef: 'employees', source: { kind: 'CODES', count: 1 } });
      const id = batch.importId;
      await manage(admin, 'confirmEmployeeImport', { id, expectedVersion: batch.version });
      const { rows: [row] } = await manage(admin, 'getEmployeeImport', { id });
      assert(row.employmentId && row.version);
      const { code } = await manage(admin, 'issueLoginCode', { id: row.employmentId, expectedVersion: row.version });
      const employee = await signIn(admin, { kind: 'CODE', code });
      assert.equal(employee.role, 'employee');
      assert.equal(employee.resource, row.employmentId);
      return { employee, importId: id };
    }
    async function events(actor: Authority, service: typeof access.name | typeof identity.name) {
      const verified = checkGrant(await current(actor), now);
      return withScope(pool(service), verified, async client => {
        const { rows } = await client.query(`SELECT tenant_id, campus_id, event_type, envelope->'data' AS payload
          FROM outbox_events`);
        return rows;
      });
    }
    return { manage, incident, current, register, assign, employeeLogin, events };
  }
  return connect;
}
