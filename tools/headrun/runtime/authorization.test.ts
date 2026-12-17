import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { operations, type Authority, type OperationName } from '@rmz/contracts';
import type { GrantRecord } from '../../../packages/auth-rbac/src/grant.ts';
import { identityOptions } from '../identity/index.ts';
import { sampleDuty, samplePolicy, sampleRegistration } from '../identity/samples.ts';
import { workshopPrice } from '../options/commerce/catalogue.ts';
import { access as accessPolicy } from '../options/operations/access.ts';
import { allowed, authorization } from './authorization.ts';
import { ownerDirectory } from './directory.ts';
import { assigned, campus, grants, memberGrants, projectEmployeeSession, staffGrantId, staffGrants, tenant,
  tenantGrants } from './grants.ts';
import type { CampusSession } from './types.ts';

function session(portal: string): CampusSession {
  return { portal, sessionId: randomUUID(), mfaVerified: ['tenant', 'admin'].includes(portal), expiresAtMs: Date.now() + 600_000 };
}
const access = (authority: Authority, operation: OperationName, input: Record<string, unknown>) =>
  allowed({ authority, domain: operations[operation].permission.split('.')[0], operation, input,
    tenant, campus, correlationId: randomUUID() });

function employment() {
  const login = { ...session('customer'), principal: randomUUID(), role: 'employee', tenant, campus };
  const record: GrantRecord = {
    ...grants(session('customer'))[0], level: 1, sessionExpiresAtMs: login.expiresAtMs - 5_000,
    grantEndsAtMs: login.expiresAtMs - 10_000,
    authority: {
      tenant, campus, role: 'employee', principal: login.principal, resource: randomUUID(), grantId: randomUUID(),
      grantVersion: 1, sessionId: login.sessionId, permissions: [operations.getIdentitySession.permission,
        operations.getConsentChoices.permission, operations.requestAccessReview.permission, operations.decideVerification.permission],
    },
  };
  return { login, record };
}

test('only a live S01 employment yields personal grants, bounded by both writers and isolated on every dimension', () => {
  const { login, record } = employment();
  const other = employment();
  const rows = memberGrants(login, record);
  assert.equal(rows.length, 7);
  const [{ authority: primary }, { authority: tower }] = rows;
  assert.equal(primary.grantId, record.authority.grantId);
  assert.equal(primary.resource, record.authority.resource);
  assert(primary.permissions.includes(operations.requestAccessReview.permission));
  assert(!primary.permissions.includes(operations.setConsentChoice.permission));
  const ids = new Set(rows.map(row => row.authority.grantId));
  assert.equal(ids.size, 7);
  for (const row of rows) {
    assert.equal(row.authority.principal, login.principal);
    assert.equal(row.authority.role, 'employee');
    assert.equal(row.level, 1);
    assert.equal(row.grantEndsAtMs, record.grantEndsAtMs);
    assert.equal(row.sessionExpiresAtMs, record.sessionExpiresAtMs);
    assert(!row.authority.permissions.includes(operations.decideVerification.permission));
    assert(!row.authority.permissions.includes(operations.listDeliveryJobs.permission));
  }
  for (const row of [...memberGrants(other.login, other.record), ...grants(session('customer'))]) {
    assert(!ids.has(row.authority.grantId));
  }
  const projection = projectEmployeeSession(login, primary, undefined, 2, rows);
  assert.equal(projection?.uid, login.principal);
  assert.equal(projection?.nextCursor, '2');
  assert.equal(projection?.grants[1].grantId, tower.grantId);
  assert.equal(projectEmployeeSession(login, tower, undefined, 2, rows), undefined);
  assert.equal(projectEmployeeSession(login, primary, undefined, 2, [...rows, ...memberGrants(other.login, other.record)]), undefined);
  for (const mutation of [{ principal: other.login.principal }, { sessionId: randomUUID() }, { role: 'guard' },
    { campus: 'other' }, { tenant: 'other' }, { grantVersion: 0 }, { resource: 'employment-headrun' },
    { shiftId: 'shift-guard' }, { grantId: 'pilot-employee-employment-headrun' }, { permissions: [] }]) {
    assert.deepEqual(memberGrants(login, { ...record, authority: { ...record.authority, ...mutation } }), []);
  }
  for (const mutation of [{ adminAccount: true }, { mfaVerified: true }, { sessionActive: false },
    { grantActive: false }, { sessionExpiresAtMs: Date.now() }, { grantEndsAtMs: Date.now() },
    { grantStartsAtMs: login.expiresAtMs }]) assert.deepEqual(memberGrants(login, { ...record, ...mutation }), []);
  for (const mutation of [{ role: undefined }, { tenant: undefined }, { campus: undefined }, { evaluator: true as const }]) {
    assert.deepEqual(memberGrants({ ...login, ...mutation }, record), []);
  }
  for (const portal of ['customer', 'visitor', 'admin', 'tenant', 'partner', 'security', 'parking-valet',
    'delivery-runner', 'facilities', 'front-office']) {
    assert.deepEqual(grants({ ...session(portal), principal: login.principal }), []);
    assert.deepEqual(grants({ ...session(portal), principal: login.principal, evaluator: true }), []);
    if (portal !== 'customer') assert.deepEqual(memberGrants({ ...login, portal }, record), []);
  }
});

test('named duties bind a single live slot and rotation fences the outgoing grant and shift', () => {
  const { login, record } = employment();
  const staff = {
    portal: 'delivery-runner', slotId: 'pilot-runner-b-outlet-a', role: 'runner', resource: 'outlet-a',
    principal: login.principal, employmentId: record.authority.resource,
    startsAtMs: Date.now() - 1_000, endsAtMs: Date.now() + 60_000, revision: 4,
  };
  const scope = { ...login, portal: staff.portal, role: staff.role, staff };
  const rows = staffGrants(scope, record);
  assert.equal(rows.length, 1);
  const [grant] = rows;
  assert.equal(grant.authority.grantId, staffGrantId(staff));
  assert.equal(grant.authority.grantVersion, staff.revision);
  assert.equal(grant.grantEndsAtMs, staff.endsAtMs);
  assert(grant.authority.permissions.includes(operations.claimDelivery.permission));
  assert(!grant.authority.permissions.includes(operations.getIdentitySession.permission));
  assert(!grant.authority.permissions.includes(operations.placeFoodOrder.permission));
  assert.deepEqual(grants(scope), []);
  const [next] = staffGrants({ ...scope, staff: { ...staff, revision: 5 } }, record);
  assert.notEqual(grant.authority.grantId, next.authority.grantId);
  assert.notEqual(grant.authority.shiftId, next.authority.shiftId);
  for (const mutation of [{ resource: 'other' }, { portal: 'partner' }, { principal: randomUUID() },
    { employmentId: randomUUID() }, { role: 'guard' }, { endsAtMs: Date.now() }, { revision: 0 },
    { slotId: 'pilot-guard-gate-a' }]) assert.deepEqual(staffGrants({ ...scope, staff: { ...staff, ...mutation } }, record), []);
});

test('an appointed tenant administrator needs an exact nominee and MFA and receives no site duties', () => {
  const nominee = { principal: randomUUID(), grantId: randomUUID() };
  const scope = { ...session('tenant'), principal: nominee.principal, role: 'tenant-admin', tenant, campus };
  const rows = tenantGrants(scope, nominee);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].authority.grantId, nominee.grantId);
  for (const { authority: actor } of rows) {
    assert.equal(actor.principal, nominee.principal);
    assert.equal(actor.role, 'tenant-admin');
    assert(!actor.permissions.includes(operations.decideVerification.permission));
  }
  for (const mutation of [{ portal: 'admin' }, { mfaVerified: false }, { role: 'site-admin' },
    { principal: randomUUID() }, { tenant: 'other' }, { campus: 'other' }]) {
    assert.deepEqual(tenantGrants({ ...scope, ...mutation }, nominee), []);
  }
  assert.deepEqual(tenantGrants(scope), []);
});

test('directory rechecks the specific employment and handover slot used in a request', async () => {
  const signal = new AbortController().signal;
  const start = Date.now() - 1_000;
  const people = [1, 2].map(() => ({
    tenant, campus, grantId: randomUUID(), principal: randomUUID(), employmentId: randomUUID(), grantVersion: 1,
    level: 1 as const, hasWorkEmail: true, grantStartsAtMs: start,
  }));
  const [first, second] = people;
  const members = { directory: async () => people };
  const duties = people.map(({ principal, employmentId }, index) => ({
    principal, employmentId, slotId: index ? 'pilot-reception-b-desk-a' : 'pilot-reception-desk-a',
    portal: 'front-office', role: 'reception', resource: 'desk-a', startsAtMs: start, endsAtMs: start + 60_000, revision: 1,
  }));
  const config = { memberDomain: 'headrun.com' as const, staffDirectory: async () => duties };
  const employee = await ownerDirectory(config, members, signal, { ...session('customer'), principal: first.principal });
  assert.equal(employee.employee(first.principal)?.resource, first.employmentId);
  assert.equal(employee.employee(second.principal), undefined);
  assert.equal(employee.employee('pilot-employee'), undefined);
  assert.deepEqual(employee.employees().map(actor => actor.principal), [first.principal]);
  const desk = await ownerDirectory(config, members, signal, { ...session('front-office'), staff: duties[0] });
  assert.deepEqual(desk.dutyWindow(duties[0].slotId), { startsAtMs: start, endsAtMs: start + 60_000 });
  assert.deepEqual(desk.handover(duties[0]), [{
    slotId: duties[1].slotId, principal: second.principal, shiftId: desk.duty(duties[1].slotId)?.shiftId,
  }]);
  assert.equal(await desk.current(signal), true);
  duties[1] = { ...duties[1], revision: 2 };
  assert.equal(await desk.current(signal), false);
  assert.equal(await employee.current(signal), true);
  duties.splice(0);
  people.shift();
  assert.equal(await employee.current(signal), false);
});

test('personal S03 reads follow the employment across a guard change while dispatch and guard reads recheck the roster', async () => {
  const { login, record } = employment();
  const [employee] = memberGrants(login, record);
  const { principal, resource: employmentId, grantId } = record.authority;
  const signal = new AbortController().signal;
  const people = [{ tenant, campus, principal, employmentId, grantId, grantVersion: 1, level: 1 as const,
    hasWorkEmail: true, grantStartsAtMs: record.grantStartsAtMs }];
  const staff = { principal, employmentId, slotId: 'pilot-guard-gate-a', role: 'guard', portal: 'security',
    resource: 'gate-a', revision: 1, startsAtMs: Date.now() - 1000, endsAtMs: Date.now() + 60_000 };
  const duties: typeof staff[] = [];
  const config = { memberDomain: 'headrun.com' as const, staffDirectory: async () => duties };
  const server = authorization({
    ...config, current: async () => true,
    pool() { throw new Error('No database in this policy test'); },
    key() { throw new Error('No repository in this policy test'); },
  });
  const policy = accessPolicy(server.context);
  async function read(scope: CampusSession, grant: GrantRecord, operation: OperationName) {
    const owners = await ownerDirectory(config, { directory: async () => people }, signal, scope);
    const { authority } = grant;
    assert(authority.permissions.includes(operations[operation].permission));
    const call = { authority, tenant, campus, domain: 'access-and-safety', operation, input: {}, correlationId: randomUUID() };
    return server.requests.run({ session: scope, signal, grant, owners, call }, () => {
      // S03 constructs the partition and reads both site getters before dispatch.
      const site = structuredClone(policy.sites![0]);
      if (authority.role === 'employee') assert.equal(policy.entitlement?.(authority)?.holder, principal);
      return { owners, site };
    });
  }
  try {
    const personal = [];
    for (const action of ['listIncidentAlerts', 'getIncident', 'listCampusAlerts', 'listMyCampusEntries'] as const) {
      personal.push(await read(login, employee, action));
    }
    const dispatch = await read(login, employee, 'createIncident');
    duties.push(staff);
    for (const { owners, site } of personal) {
      assert.equal(await owners.current(signal), true);
      assert.deepEqual(site.duties, []);
      assert.deepEqual(site.rounds, []);
    }
    assert.equal(await dispatch.owners.current(signal), false);
    const guard = { ...login, portal: 'security', role: 'guard', staff };
    const inbox = await read(guard, staffGrants(guard, record)[0], 'listIncidentAlerts');
    assert.equal(inbox.site.duties[0].principal, principal);
    assert.equal(inbox.site.rounds.length, 1);
    assert.equal(await inbox.owners.current(signal), true);
    duties.length = 0;
    assert.equal(await inbox.owners.current(signal), false);
    people.length = 0;
    for (const { owners } of personal) assert.equal(await owners.current(signal), false);
  } finally { server.stop(); }
});

test('the portal resolves only explicit synthetic grants and never grants bootstrap or real checkout', () => {
  for (const portal of ['customer', 'admin', 'tenant', 'partner', 'delivery-runner', 'facilities',
    'parking-valet', 'security', 'front-office']) {
    const scope = session(portal);
    const rights = grants(scope);
    assert.ok(rights.length > 0);
    assert.equal(new Set(rights.map(row => row.authority.grantId)).size, rights.length);
    for (const { authority: actor } of rights) {
      assert.equal(actor.tenant, tenant);
      assert.equal(actor.campus, campus);
      assert.equal(actor.sessionId, scope.sessionId);
      assert.equal(new Set(actor.permissions).size, actor.permissions.length);
      for (const permission of actor.permissions) assert.equal(assigned(actor, permission), true);
      for (const key of ['requestOtp', 'verifySignIn', 'issueLoginCode', 'revokeGrant',
        'closeReconciliationDay', 'recordFundingDecision', 'createRefund', 'queueNotification'] as const) {
        assert.equal(actor.permissions.includes(operations[key].permission), false);
      }
      for (const key of ['registerTenant', 'assignOperatorDuty', 'configureCampusAccess'] as const) {
        assert.equal(actor.permissions.includes(operations[key].permission), portal === 'admin' && actor.role === 'site-admin');
      }
      if (actor.role === 'content') {
        assert(actor.permissions.includes(operations.getSurveyResults.permission));
        assert(!actor.permissions.some(permission => permission.startsWith('reporting.')));
      }
      for (const key of ['startPaymentAttempt', 'createPaymentIntent'] as const) {
        const payer = portal === 'customer' && ['employment-headrun', 'tower-a', 'outlet-a', 'parking-a'].includes(actor.resource);
        assert.equal(actor.permissions.includes(operations[key].permission), payer);
      }
      for (const changed of [{ tenant: 'foreign' }, { campus: 'different' }, { resource: 'other' },
        { grantVersion: 2 }, { shiftId: 'other' }, { grantId: 'different' }, { principal: 'other' }]) {
        assert.equal(assigned({ ...actor, ...changed }), false);
      }
    }
    assert.deepEqual(grants({ ...scope, expiresAtMs: Date.now() }), []);
    if (scope.mfaVerified) assert.deepEqual(grants({ ...scope, mfaVerified: false }), []);
  }
  for (const portal of ['visitor', 'malformed', '__proto__', 'constructor']) {
    assert.deepEqual(grants(session(portal)), []);
  }
});

test('employee identity projection is scoped and paginated. Privileged imports remain synthetic', () => {
  const scope = session('customer');
  const [{ authority: employee }] = grants(scope);
  const page = projectEmployeeSession(scope, employee, undefined, 2);
  assert.equal(page?.grants.length, 2);
  assert.equal(page?.nextCursor, '2');
  const next = projectEmployeeSession(scope, employee, page.nextCursor);
  assert.equal(next?.grants.length, 5);
  assert.equal(projectEmployeeSession(scope, employee, 'unknown'), undefined);
  assert.equal(projectEmployeeSession(scope, { ...employee, sessionId: randomUUID() }), undefined);
  const [{ authority: manager }] = grants(session('tenant'));
  assert.equal(projectEmployeeSession(scope, manager), undefined);
  const sample = { name: 'Test Member', employeeNumber: 'SYN-01', workEmail: 'member@example.invalid' };
  const outside = { ...sample, workEmail: 'member@example.org' };
  const batchRef = randomUUID();
  assert.equal(access(manager, 'importEmployees', { batchRef, source: { kind: 'BULK', rows: [sample] } }), true);
  assert.equal(access(manager, 'importEmployees', { batchRef, source: { kind: 'BULK', rows: [sample, outside] } }), false);
  const row = { id: 'import-1', rowId: 'row-1', expectedVersion: 1 };
  assert.equal(access(manager, 'resolveImportRow', { ...row, resolution: { action: 'CORRECT', employee: outside } }), false);
  assert.equal(access(manager, 'resolveImportRow', { ...row, resolution: { action: 'SKIP' } }), true);
  assert.equal(access(manager, 'offboardEmployee', { id: employee.resource, expectedVersion: 1 }), false);
  for (const medium of ['ROTATING_QR', 'NFC', 'APPLE_WALLET', 'GOOGLE_WALLET']) {
    assert.equal(access(employee, 'issueCampusCredential', { medium }), true);
  }
  assert.equal(access(employee, 'issueCampusCredential', { medium: 'OTHER' }), false);
  assert.equal(access(employee, 'decideVerification', {}), false);
});

test('import policy is identical at the gateway and S01 and requires the primary Tenant grant', () => {
  const [{ authority: actor }] = grants(session('tenant'));
  const operation = 'importEmployees';
  const sample = { name: 'Test Member', employeeNumber: 'SYN-01', workEmail: 'member@example.invalid' };
  const company = { ...sample, workEmail: 'Member@HEADRUN.COM' };
  const outside = { ...sample, workEmail: 'member@headrun.com.example.org' };
  for (const domain of [undefined, 'headrun.com'] as const) {
    const owner = identityOptions(undefined, domain);
    for (const [source, expected] of [
      [{ kind: 'INDIVIDUAL', employee: sample }, true],
      [{ kind: 'INDIVIDUAL', employee: company }, !!domain],
      [{ kind: 'INDIVIDUAL', employee: outside }, false],
      [{ kind: 'BULK', rows: [sample, company] }, !!domain],
      [{ kind: 'BULK', rows: [sample, outside] }, false],
      [{ kind: 'BULK', rows: [{}] }, true],
      [{ kind: 'CODES', count: 1 }, true],
    ] as const) {
      const input = operations.importEmployees.input.parse({ batchRef: randomUUID(), source });
      assert.equal(owner.employeeImportEligible(input.source), expected);
      const call = { domain: 'identity-and-tenancy', operation, input, tenant, campus, correlationId: randomUUID() };
      assert.equal(allowed({ ...call, authority: actor }, undefined, undefined, actor, domain), expected);
      for (const change of [{ principal: 'someone' }, { resource: 'parking-a' }, { role: 'site-admin' },
        { grantId: 'other' }, { grantVersion: 2 }, { shiftId: 'other' }, { permissions: [] }]) {
        assert.equal(allowed({ ...call, authority: { ...actor, ...change } }, undefined, undefined, actor, domain), false);
      }
    }
  }
});

test('site administrator exercises accept only the fixed pilot samples and current assignment', () => {
  const [{ authority: actor }] = grants(session('admin'));
  for (const [operation, input] of [
    ['registerTenant', sampleRegistration], ['assignOperatorDuty', sampleDuty()],
    ['configureCampusAccess', samplePolicy(1)],
  ] as const) {
    assert.equal(access(actor, operation, input), true);
    for (const change of [{ resource: 'other' }, { grantVersion: 2 }, { grantId: 'other' }, { role: 'tenant-admin' },
      { principal: 'other' }, { shiftId: 'other' }]) assert.equal(access({ ...actor, ...change }, operation, input), false);
  }
  assert.equal(access(actor, 'assignOperatorDuty', { ...sampleDuty(), operatorRef: 'pilot-guard' }), false);
  assert.equal(access(actor, 'registerTenant', { ...sampleRegistration, firstAdminRef: 'someone-else' }), false);
  assert.equal(access(actor, 'configureCampusAccess', samplePolicy(2)), false);
});

test('an employee requests a review. Only a verified site administrator can read the queue and decide', () => {
  const employee = grants(session('customer'));
  const site = grants(session('admin'));
  const tenantAdmin = grants(session('tenant'));
  assert.equal(employee[0].level, 2);
  assert.equal(site[0].level, 3);
  assert.equal(site[0].mfaVerified, true);
  for (const [actor, actions] of [
    [employee[0], ['requestAccessReview', 'getMyAccessReview']],
    [site[0], ['listVerificationCases', 'decideVerification']],
  ] as const) {
    for (const operation of actions) {
      const { permission, example } = operations[operation];
      for (const row of [...employee, ...site, ...tenantAdmin]) {
        assert.equal(row.authority.permissions.includes(permission), row === actor);
        const forged = { ...row.authority, permissions: [permission] };
        assert.equal(access(forged, operation, example.input), row === actor);
      }
      for (const change of [{ grantVersion: 2 }, { principal: 'other' }, { resource: 'other' }, { shiftId: 'shift' }]) {
        assert.equal(access({ ...actor.authority, ...change }, operation, example.input), false);
      }
    }
  }
});

test('synthetic finance and admission require the matching resource, method and shift', () => {
  const customer = grants(session('customer'));
  for (const [sourceType, resource] of [
    ['BOOKING', 'tower-a'], ['FOOD', 'outlet-a'], ['EVENT', 'employment-headrun'],
    ['PARKING', 'parking-a'], ['EV', 'parking-a'],
  ]) {
    for (const { authority: actor } of customer) {
      const input = { sourceType, sourceId: 'sample' };
      assert.equal(access(actor, 'createPaymentIntent', input), resource === actor.resource);
      assert.equal(access(actor, 'getPaymentBenefits', { ...input, limit: 3 }), resource === actor.resource);
      assert.equal(access(actor, 'startPaymentAttempt', { method: 'MEAL_CARD' }), actor.resource === 'outlet-a');
      assert.equal(access(actor, 'startPaymentAttempt', { method: 'HOST_BILLING' }), false);
      assert.equal(access(actor, 'startPaymentAttempt', { method: 'FASTAG' }), false);
    }
  }
  const [{ authority: outlet }, { authority: organiser }] = grants(session('partner'));
  assert.equal(access(organiser, 'createCampusEvent', { pricePaise: workshopPrice }), true);
  assert.equal(access(organiser, 'createCampusEvent', { pricePaise: workshopPrice + 1 }), false);
  assert.equal(access(organiser, 'validateEventTicket', { doorId: 'door-a' }), true);
  assert.equal(access(organiser, 'validateEventTicket', { doorId: 'door-b' }), false);
  assert.equal(access({ ...organiser, shiftId: undefined }, 'validateEventTicket', { doorId: 'door-a' }), false);
  assert.equal(access(outlet, 'validateEventTicket', { doorId: 'door-a' }), false);
});

test('a validated duty binds one operator, with independent custody and parking permissions', async () => {
  const login = session('parking-valet');
  const signal = new AbortController().signal;
  const config = {
    current: async (scope: CampusSession) => scope === login,
    pool() { throw new Error('No database in this policy test'); },
    key() { throw new Error('No repository in this policy test'); },
  };
  const missingWriter = authorization(config);
  assert.deepEqual((await missingWriter.select(login, signal)).rows, []);
  missingWriter.stop();
  let chosen: string | undefined;
  const server = authorization({
    ...config,
    async bindDuty(scope, grantId) {
      assert.equal(scope, login);
      return (chosen ??= grantId) === grantId;
    },
  });
  const { rows } = await server.select(login, signal);
  const [attendant, valet, incoming] = rows;
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map(row => row.authority.shiftId)).size, 3);
  assert.notEqual(valet.authority.principal, incoming.authority.principal);
  for (const { authority } of rows) {
    const parking = authority.role === 'parking';
    assert.equal(access(authority, 'openParkingSession', { mode: 'SELF' }), parking);
    assert.equal(access(authority, 'openParkingSession', { mode: 'VALET' }), !parking);
    for (const action of ['requestParkingExit', 'releaseParking'] as const) {
      assert.equal(access(authority, action, {}), parking);
    }
    for (const action of ['offerValetCustody', 'acceptValetCustody', 'markValetReady', 'returnValetVehicle'] as const) {
      assert.equal(access(authority, action, {}), !parking);
    }
  }
  const admit = (grant: typeof attendant, operation: OperationName) =>
    server.requests.run({ session: login, signal, grant }, () => server.gateway.authorizeResource({
      tenant, campus, authority: grant.authority, domain: 'mobility', operation, input: {}, correlationId: randomUUID(),
    }, signal));
  assert.equal(await admit(valet, 'releaseParking'), false);
  assert.equal(chosen, undefined);
  assert.equal(await admit(incoming, 'listParkingSessions'), true);
  assert.equal(chosen, incoming.authority.grantId);
  assert.equal(await admit(valet, 'listParkingSessions'), false);
  assert.equal(await admit(attendant, 'listParkingSessions'), false);
  assert.equal(await admit(incoming, 'listParkingSessions'), true);
  server.stop();
});

test('session mutation, withdrawn writer grant, abort and shutdown fence old work before the next action', async () => {
  const login = session('security');
  let active = true;
  const server = authorization({
    current: async session => active && session === login,
    pool() { throw new Error('No database in this policy test'); },
    key() { throw new Error('No repository in this policy test'); },
  });
  const signal = new AbortController().signal;
  const { rows } = await server.select(login, signal);
  const [grant] = rows;
  const actor = grant.authority;
  const permission = operations.listGateExceptions.permission;
  assert.deepEqual((await server.select({ ...login, portal: 'front-office' }, signal)).rows, []);
  assert.equal(server.context.current(actor), false);
  await server.requests.run({ session: login, signal, grant }, async () => {
    assert.equal(server.context.current(actor), true);
    assert.equal(await server.verify(actor, permission), true);
    assert.equal(await server.verify({ ...actor, grantVersion: 2 }, permission), false);
    assert.equal(await server.verify(actor, permission, AbortSignal.abort()), false);
    const valid = server.issue(grant);
    const constraints = { tenant, campus, permission, signal };
    assert.deepEqual(await server.gateway.verify(valid, constraints), actor);
    await assert.rejects(server.adapters('access-and-safety').verifyDelegation(valid, constraints),
      { code: 'UNAUTHENTICATED' });
    active = false;
    assert.equal(await server.verify(actor, permission), false);
    await assert.rejects(server.gateway.verify(valid, constraints), { code: 'FORBIDDEN' });
    active = true;
    server.stop();
    assert.equal(server.context.current(actor), false);
    assert.equal(await server.verify(actor, permission), false);
  });
});
