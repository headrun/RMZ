import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { operations, type Authority, type Input, type Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import { withRecords } from '../../../packages/db-core/src/index.ts';
import { withDatabase } from '../../../tests/postgres/harness.ts';
import { createAdminPasswordVerifier, createPostgresService } from '../../../services/identity-and-tenancy/src/index.ts';
import { adminBinding, allowedIdentitySample, employeeBinding, identityOptions, setupIdentity } from './index.ts';
import { authorization } from '../runtime/authorization.ts';
import { sampleDuty, samplePolicy, sampleRegistration } from './samples.ts';

const seed = randomBytes(32);
const password = randomBytes(32).toString('base64url');
function totp(time: number, secret = seed) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(time / 30000)));
  const mac = createHmac('sha256', secret).update(counter).digest();
  return String((mac.readUInt32BE(mac[31] & 15) & 0x7fffffff) % 100000000).padStart(8, '0');
}

test('private S01 portal scope, three factors, durable step-up and administrative actions', async () => {
  const passwordVerifier = await createAdminPasswordVerifier(password);
  assert.throws(() => identityOptions({ totpSecret: Buffer.alloc(31), passwordVerifier }));
  await withDatabase(domain.name, async (pool, restart) => {
    const key = randomBytes(32);
    const disabled = await setupIdentity(identityOptions(), { pool, key });
    await assert.rejects(disabled.request('admin', async () => assert.fail()), { code: 'FORBIDDEN' });
    assert.equal(await disabled.current('tenant', randomUUID()), false);
    let clock = 1_800_000_000_000;
    const all = { ...identityOptions({ totpSecret: seed, passwordVerifier }), clock: () => clock };
    // Exercise the pre-upgrade administrative directory first. Customer access
    // must be unavailable until explicitly included in private provisioning.
    const options = { ...all, accounts: all.accounts?.filter(a => a.uid === 'pilot-administrator') };
    const connect = () => setupIdentity(options, { pool, key });
    let adapter = await connect();
    const cold = async () => { pool = await restart(); adapter = await connect(); };
    const retired = new Set<string>();
    const service = () => createPostgresService(options, { pool, key,
      verify: (actor, permission) => actor.permissions.includes(permission) && !retired.has(actor.sessionId) });
    type Action = keyof typeof domain.operations;
    async function run<K extends Action>(actor: Authority, operation: K, input: Input<K>, operationId: string = randomUUID()) {
      return await service().dispatch({
        domain: domain.name, tenant: actor.tenant, campus: actor.campus, authority: actor,
        correlationId: randomUUID(), operation, operationId, input,
      }) as Output<K>;
    }
    const signal = new AbortController().signal;
    const aborted = AbortSignal.abort();
    async function proof(portal: string) {
      const messages: { challengeId: string; otp: string; expiresAt: number }[] = [];
      await adapter.request(portal, async message => { messages.push(message); });
      assert.equal(messages.length, 1);
      const [{ challengeId, otp, expiresAt }] = messages;
      assert.equal(expiresAt, clock + 300000);
      return { challengeId, otp, password, totp: totp(clock) };
    }

    await assert.rejects(adapter.request('customer', async () => assert.fail()), { code: 'FORBIDDEN' });
    await assert.rejects(adapter.request('admin', async () => { throw new Error('Delivery unavailable'); }),
      { code: 'UNAVAILABLE' });
    const login = await proof('tenant');
    await cold();
    const refused = { code: 'UNAUTHENTICATED' };
    await assert.rejects(adapter.verify('admin', login), refused);
    await assert.rejects(adapter.verify('tenant', { ...login, password: undefined }), { code: 'INVALID_INPUT' });
    await assert.rejects(adapter.verify('tenant', { ...login, password: randomUUID() }), refused);
    await assert.rejects(adapter.verify('tenant', {
      ...login, otp: login.otp === '000000' ? '000001' : '000000',
    }), refused);
    await assert.rejects(adapter.verify('tenant', {
      ...login, totp: login.totp === '00000000' ? '00000001' : '00000000',
    }), refused);
    const { sessionId, principal } = await adapter.verify('tenant', login);
    assert.equal(principal, 'pilot-administrator');
    await assert.rejects(adapter.verify('tenant', login), refused);
    await cold();
    assert.equal(await adapter.current('tenant', sessionId), true);
    assert.equal(await adapter.current('admin', sessionId), false);
    assert.equal(await adapter.current('tenant', sessionId, aborted), false);
    assert.equal(await adapter.stepUp('tenant', sessionId, login.totp), false);
    assert.equal(await adapter.stepUp('admin', sessionId, login.totp), false);
    assert.equal(await adapter.stepUp('customer', sessionId, login.totp), false);
    clock += 30000;
    const fresh = totp(clock);
    const attempts = await Promise.all([adapter.stepUp('tenant', sessionId, fresh), adapter.stepUp('tenant', sessionId, fresh)]);
    assert.deepEqual(attempts.sort(), [false, true]);
    await cold();
    assert.equal(await adapter.stepUp('tenant', sessionId, fresh), false);
    const next = await proof('admin');
    await assert.rejects(adapter.verify('admin', next), refused);
    clock += 30000;
    const siteSession = await adapter.verify('admin', { ...next, totp: totp(clock) });
    clock += 30000;
    const wrong = totp(clock) === '00000000' ? '00000001' : '00000000';
    for (let attempt = 0; attempt < 5; attempt++) {
      assert.equal(await adapter.stepUp('tenant', sessionId, wrong), false);
    }
    await cold();
    assert.equal(await adapter.stepUp('admin', siteSession.sessionId, totp(clock)), false);
    clock += 600001;
    assert.equal(await adapter.stepUp('admin', siteSession.sessionId, totp(clock)), true);
    const tenant = await service().writer(adminBinding('tenant', sessionId), signal);
    const admin = await service().writer(adminBinding('admin', siteSession.sessionId), signal);
    assert(tenant && admin);
    assert.equal(await service().writer(adminBinding('tenant', siteSession.sessionId), signal), null);
    assert.equal(await service().writer(adminBinding('admin', sessionId), signal), null);
    for (const changes of [{ principal: 'other' }, { tenant: 'other' }, { campus: 'other' }, { resource: 'other' },
      { grantId: 'other' }, { grantVersion: 2 }, { shiftId: 'other' }]) {
      assert.equal(await service().writer({ ...tenant.authority, ...changes }, signal), null);
    }
    const actor = tenant.authority;
    assert.deepEqual((await run(actor, 'getIdentitySession', {})).grants.map(g => g.role), ['tenant-admin']);
    assert.deepEqual((await run(admin.authority, 'getIdentitySession', {})).grants.map(g => g.role), ['site-admin']);
    assert.deepEqual(await run(admin.authority, 'listVerificationCases', {}), { cases: [] });
    await assert.rejects(run({ ...actor, permissions: admin.authority.permissions }, 'listVerificationCases', {}),
      { code: 'FORBIDDEN' });
    // Upgrade the existing directory, retaining active sessions, used factors
    // and unrelated assignments. Concurrent starts cannot duplicate this grant.
    const [upgraded] = await Promise.all([setupIdentity(all, { pool, key }), setupIdentity(all, { pool, key })]);
    assert(await upgraded.current('tenant', sessionId));
    assert(await upgraded.current('admin', siteSession.sessionId));
    assert.equal(await upgraded.stepUp('admin', siteSession.sessionId, totp(clock)), false);
    assert.equal(await upgraded.current('customer', siteSession.sessionId), false);
    const sent: { challengeId: string; otp: string }[] = [];
    await upgraded.request('customer', async message => { sent.push(message); });
    await assert.rejects(upgraded.verify('admin', { ...sent[0], password, totp: totp(clock) }), refused);
    const customer = await upgraded.verify('customer', sent[0]);
    assert(await upgraded.current('customer', customer.sessionId));
    assert.equal(await upgraded.current('admin', customer.sessionId), false);
    assert.equal(await upgraded.stepUp('customer', customer.sessionId, totp(clock)), false);
    await upgraded.revoke('tenant', customer.sessionId);
    assert(await upgraded.current('customer', customer.sessionId));
    const customerRecord = await service().writer(employeeBinding(customer.sessionId), signal);
    assert(customerRecord);
    const access = await run(customerRecord.authority, 'requestIdentityPrivacy', { request: { kind: 'ACCESS' } });
    await assert.rejects(run({ ...actor, permissions: customerRecord.authority.permissions },
      'getIdentityPrivacy', { id: access.requestId }), { code: 'FORBIDDEN' });
    await assert.rejects(run({ ...customerRecord.authority, permissions: actor.permissions },
      'getEmployeeDeparture', { id: 'employment-headrun' }), { code: 'FORBIDDEN' });
    await run(actor, 'offboardEmployee', { id: 'employment-headrun', expectedVersion: 1 });
    await cold();
    const migrated = await setupIdentity(all, { pool, key });
    assert.equal(await migrated.current('customer', customer.sessionId), false);
    await assert.rejects(migrated.request('customer', async () => assert.fail()), { code: 'UNAVAILABLE' });
    await assert.rejects(run(customerRecord.authority, 'getIdentityPrivacy', { id: access.requestId }),
      { code: 'FORBIDDEN' });
    const operationId = randomUUID();
    const batch = await run(actor, 'importEmployees', { batchRef: randomUUID(), source: {
      kind: 'INDIVIDUAL', employee: { name: 'Synthetic Tester', employeeNumber: 'SYN-01', workEmail: 'pilot@example.invalid' },
    } }, operationId);
    const id = batch.importId;
    await run(actor, 'confirmEmployeeImport', { id, expectedVersion: batch.version });
    await cold();
    const result = await run(actor, 'getIdentityOperation', { id: operationId });
    assert.equal(result.state, 'COMMITTED');
    assert.equal(result.resultRef, id);
    assert.equal((await run(admin.authority, 'getIdentityOperation', { id: operationId })).state, 'MISSING');
    const [member] = (await run(actor, 'getEmployeeImport', { id })).rows;
    assert(member.employmentId && member.version);
    await run(actor, 'offboardEmployee', { id: member.employmentId, expectedVersion: member.version });
    assert.equal((await run(actor, 'getEmployeeDeparture', { id: member.employmentId })).localAccess, 'DENIED');
    retired.add(sessionId);
    await assert.rejects(run(actor, 'getIdentitySession', {}), { code: 'FORBIDDEN' });
    await adapter.revoke('tenant', sessionId);
    await cold();
    await adapter.revoke('tenant', sessionId);
    assert.equal(await adapter.current('tenant', sessionId), false);
    assert.equal(await adapter.stepUp('tenant', sessionId, totp(clock)), false);
    clock += 500000;
    assert(await adapter.current('admin', siteSession.sessionId, undefined, true));
    clock += 500000;
    assert(await adapter.current('admin', siteSession.sessionId));
    clock += 400001;
    assert.equal(await adapter.current('admin', siteSession.sessionId), false);
    assert.equal(await adapter.stepUp('admin', siteSession.sessionId, totp(clock)), false);
  });
});

test('customer OTP, versioned privacy choices and own request recovery across restart and sign-in', async () => {
  await withDatabase(domain.name, async (pool, restart) => {
    const key = randomBytes(32);
    let clock = 1_800_000_000_000;
    const options = { ...identityOptions(), clock: () => clock };
    const ambiguous = await setupIdentity({ ...options, accounts: [...options.accounts!, ...options.accounts!] }, { pool, key });
    await assert.rejects(ambiguous.request('customer', async () => assert.fail()), { code: 'FORBIDDEN' });
    const connect = () => setupIdentity(options, { pool, key });
    let adapter = await connect();
    const cold = async () => { pool = await restart(); adapter = await connect(); };
    const signal = new AbortController().signal;
    const refused = { code: 'UNAUTHENTICATED' };
    const forbidden = { code: 'FORBIDDEN' };
    async function challenge() {
      const messages: { challengeId: string; otp: string; expiresAt: number }[] = [];
      await adapter.request('customer', async message => { messages.push(message); });
      assert.equal(messages.length, 1);
      const [{ challengeId, otp, expiresAt }] = messages;
      assert.equal(expiresAt, clock + 300_000);
      return { challengeId, otp };
    }
    const service = () => createPostgresService(options, { pool, key,
      verify: (actor, action) => actor.permissions.includes(action) });
    async function current(sessionId: string) {
      const record = await service().writer(employeeBinding(sessionId), signal);
      assert(record && record.grantActive && record.sessionActive);
      assert.equal(record.mfaVerified, false);
      assert.equal(record.adminAccount, false);
      assert.equal(record.level, 2);
      assert.equal(record.authority.permissions.includes(domain.operations.importEmployees.permission), false);
      return record.authority;
    }
    type Action = keyof typeof domain.operations;
    async function run<K extends Action>(actor: Authority, operation: K, input: Input<K>, operationId: string = randomUUID()) {
      return await service().dispatch({ domain: domain.name, tenant: actor.tenant, campus: actor.campus,
        authority: actor, correlationId: randomUUID(), operation, operationId, input }) as Output<K>;
    }

    await assert.rejects(adapter.request('visitor', async () => assert.fail()), forbidden);
    await assert.rejects(adapter.request('customer', async () => { throw new Error('No mail'); }),
      { code: 'UNAVAILABLE' });
    const proof = await challenge();
    await cold();
    await assert.rejects(adapter.verify('customer', {
      ...proof, otp: proof.otp === '000000' ? '000001' : '000000',
    }), refused);
    const { sessionId, principal } = await adapter.verify('customer', proof);
    assert.equal(principal, 'pilot-employee');
    await assert.rejects(adapter.verify('customer', proof), refused);
    await cold();
    assert(await adapter.current('customer', sessionId));
    assert.equal(await adapter.current('customer', sessionId, AbortSignal.abort()), false);
    assert.equal(await adapter.current('tenant', sessionId), false);
    const actor = await current(sessionId);
    const session = await run(actor, 'getIdentitySession', {});
    assert.deepEqual(session.grants.map(g => [g.grantId, g.resourceId, g.level]), [
      ['pilot-employee-employment-headrun', 'employment-headrun', 2],
    ]);
    for (const changes of [{ sessionId: randomUUID() }, { principal: 'other' }, { tenant: 'other' },
      { campus: 'other' }, { resource: 'tower-a' }, { role: 'visitor' }, { grantId: 'other' },
      { grantVersion: 2 }, { shiftId: 'other' }]) {
      assert.equal(await service().writer({ ...actor, ...changes }, signal), null);
      await assert.rejects(run({ ...actor, ...changes }, 'getConsentChoices', {}), forbidden);
    }

    const choices = async (owner = actor) => (await run(owner, 'getConsentChoices', {})).choices;
    assert.deepEqual((await choices()).map(c => [c.purposeId, c.noticeVersion, c.decision, c.version]), [
      ['indoor-location', 1, 'UNANSWERED', 0], ['personalised-offers', 1, 'UNANSWERED', 0],
    ]);
    const accept = { id: 'personalised-offers', expectedVersion: 0, noticeVersion: 1, decision: 'ACCEPTED' } as const;
    const versionConflict = { code: 'VERSION_CONFLICT' };
    await assert.rejects(run(actor, 'setConsentChoice', { ...accept, decision: 'WITHDRAWN' }), { code: 'CONFLICT' });
    await assert.rejects(run(actor, 'setConsentChoice', { ...accept, noticeVersion: 2 }), versionConflict);
    await assert.rejects(run(actor, 'setConsentChoice', { ...accept, id: 'other' }), versionConflict);
    const acceptId = randomUUID();
    const selected = await run(actor, 'setConsentChoice', accept, acceptId);
    assert.equal(selected.version, 1);
    assert.equal(selected.decision, 'ACCEPTED');
    await run(actor, 'setConsentChoice', { ...accept, id: 'indoor-location', decision: 'DECLINED' });
    await cold();
    // Keeping the current choice has no side effect, even after reloading it.
    const [location, offers] = await choices();
    assert.equal(location.decision, 'DECLINED');
    assert.equal(offers.decision, 'ACCEPTED');
    assert.equal(offers.version, 1);
    assert.equal(offers.recordedAt, selected.recordedAt);
    assert.deepEqual(await run(actor, 'setConsentChoice', accept, acceptId), selected);
    await assert.rejects(run(actor, 'setConsentChoice', { ...accept, decision: 'WITHDRAWN' }), versionConflict);
    const withdraw = { ...accept, decision: 'WITHDRAWN', expectedVersion: 1 } as const;
    const withdrawalId = randomUUID();
    const withdrawn = await run(actor, 'setConsentChoice', withdraw, withdrawalId);
    assert.equal(withdrawn.decision, 'WITHDRAWN');
    assert.deepEqual(await run(actor, 'setConsentChoice', withdraw, withdrawalId), withdrawn);
    await assert.rejects(run(actor, 'setConsentChoice', { ...withdraw, expectedVersion: 2 }), { code: 'CONFLICT' });
    assert.equal((await run(actor, 'getIdentityOperation', { id: withdrawalId })).resultRef, accept.id);

    const request = { request: { kind: 'ACCESS' } } as const;
    const operationId = randomUUID();
    const access = await run(actor, 'requestIdentityPrivacy', request, operationId);
    const erase = await run(actor, 'requestIdentityPrivacy', { request: { kind: 'ERASURE' } });
    assert.notEqual(access.requestId, erase.requestId);
    assert.equal(access.state, 'REQUESTED');
    assert.equal(erase.state, 'REQUESTED');
    assert.equal(erase.pendingAcknowledgements, 1);
    assert.equal(erase.resultRef, undefined);
    await cold();
    assert.deepEqual(await run(actor, 'requestIdentityPrivacy', request, operationId), access);
    await assert.rejects(run(actor, 'requestIdentityPrivacy', { request: { kind: 'ERASURE' } }, operationId),
      { code: 'IDEMPOTENCY_CONFLICT' });
    const lookup = { id: access.requestId };
    await assert.rejects(run(actor, 'getIdentityPrivacy', { id: randomUUID() }), forbidden);
    await assert.rejects(run({ ...actor, principal: 'another' }, 'getIdentityPrivacy', lookup), forbidden);
    assert.deepEqual(await run(actor, 'getIdentityPrivacy', lookup), access);
    await adapter.revoke('customer', sessionId);
    await cold();
    await adapter.revoke('customer', sessionId);
    assert.equal(await adapter.current('customer', sessionId), false);
    await assert.rejects(run(actor, 'getIdentityPrivacy', lookup), forbidden);
    await assert.rejects(run(actor, 'requestIdentityPrivacy', request, operationId), forbidden);
    clock += 60_001;
    const renewed = await adapter.verify('customer', await challenge());
    const owner = await current(renewed.sessionId);
    assert.notEqual(owner.sessionId, actor.sessionId);
    const result = await run(owner, 'getIdentityOperation', { id: operationId });
    assert.equal(result.state, 'COMMITTED');
    assert.equal(result.resultRef, access.requestId);
    assert.deepEqual(await run(owner, 'getIdentityPrivacy', lookup), access);
    assert.deepEqual(await run(owner, 'getIdentityPrivacy', { id: erase.requestId }), erase);
    await assert.rejects(run(owner, 'requestIdentityPrivacy', request, operationId), forbidden);
    assert.deepEqual((await choices(owner)).map(c => c.decision), ['DECLINED', 'WITHDRAWN']);
    assert.equal((await run(owner, 'setConsentChoice', { ...accept, expectedVersion: 2 })).version, 3);
    clock += 600_000;
    assert(await adapter.current('customer', owner.sessionId, undefined, true));
    clock += 600_000;
    assert(await adapter.current('customer', owner.sessionId));
    clock += 300_001;
    assert.equal(await adapter.current('customer', owner.sessionId), false);
    await assert.rejects(run(owner, 'getIdentityPrivacy', lookup), forbidden);
  });
});

test('site admin exercises persist only sample records and cannot change access or issue a staff credential', async () => {
  const passwordVerifier = await createAdminPasswordVerifier(password);
  await withDatabase(domain.name, async (pool, restart) => {
    const key = randomBytes(32);
    let clock = Date.parse('2026-12-16T18:29:30.000Z');
    const options = { ...identityOptions({ totpSecret: seed, passwordVerifier }), clock: () => clock };
    const adapter = await setupIdentity(options, { pool, key });
    const service = () => createPostgresService(options, {
      pool, key, verify: (actor, permission) => actor.permissions.includes(permission),
    });
    const messages: { challengeId: string; otp: string }[] = [];
    await adapter.request('admin', async message => { messages.push(message); });
    const { sessionId } = await adapter.verify('admin', { ...messages[0], password, totp: totp(clock) });
    const signal = new AbortController().signal;
    const record = await service().writer(adminBinding('admin', sessionId), signal);
    assert(record && record.mfaVerified);
    const admin = record.authority;
    const forbidden = { code: 'FORBIDDEN' };
    type Action = keyof typeof domain.operations;
    async function run<K extends Action>(operation: K, input: Input<K>, operationId: string = randomUUID(), actor = admin) {
      return await service().dispatch({ domain: domain.name, operation, operationId, input,
        tenant: actor.tenant, campus: actor.campus, correlationId: randomUUID(), authority: actor }) as Output<K>;
    }
    const duty = sampleDuty(clock);
    assert.equal(duty.startsAt, '2026-12-17T02:30:00.000Z');
    assert.equal(duty.endsAt, '2026-12-17T10:30:00.000Z');
    const policy = samplePolicy(1);
    for (const edits of [{ tenant: 'other' }, { campus: 'other' }, { principal: 'pilot-employee' }, { shiftId: 'staff' },
      { resource: 'sample-gate' }, { role: 'tenant-admin' }, { grantId: 'other' }, { grantVersion: 2 }, { permissions: [] }]) {
      const other = { ...admin, ...edits };
      for (const [operation, input] of [
        ['registerTenant', sampleRegistration], ['assignOperatorDuty', duty], ['configureCampusAccess', policy],
      ] as const) {
        assert.equal(allowedIdentitySample(other, operation, input, clock), false);
        await assert.rejects(run(operation, input, randomUUID(), other), forbidden);
      }
    }
    await assert.rejects(run('registerTenant', { ...sampleRegistration, firstAdminRef: 'pilot-administrator' }), forbidden);
    await assert.rejects(run('configureCampusAccess', policy), forbidden);
    const registration = await run('registerTenant', sampleRegistration);
    assert.equal(registration.version, 1);
    await assert.rejects(run('registerTenant', sampleRegistration), { code: 'CONFLICT' });
    for (const input of [
      { ...policy, id: 'other' }, { ...policy, verifiedDomainRef: 'other' }, samplePolicy(2),
      { ...policy, rules: [{ ...policy.rules[0], minimumLevel: 3 as const }] },
      { ...policy, rules: [{ ...policy.rules[0], targetRole: 'employee' as const }] },
    ]) {
      assert.equal(allowedIdentitySample(admin, 'configureCampusAccess', input, clock), false);
      await assert.rejects(run('configureCampusAccess', input), forbidden);
    }
    assert.equal((await run('configureCampusAccess', policy)).version, 2);
    await assert.rejects(run('configureCampusAccess', policy), { code: 'VERSION_CONFLICT' });
    for (const input of [
      { ...duty, operatorRef: 'pilot-employee' }, { ...duty, resourceId: 'gate-a' },
      { ...duty, targetRole: 'supervisor' as const }, { ...duty, assignmentRef: 'other' }, sampleDuty(clock + 60_000),
    ]) {
      assert.equal(allowedIdentitySample(admin, 'assignOperatorDuty', input, clock), false);
      await assert.rejects(run('assignOperatorDuty', input), forbidden);
    }
    const opId = randomUUID();
    const result = await run('assignOperatorDuty', duty, opId);
    assert.equal(result.role, 'guard');
    assert.equal(result.resourceId, 'sample-gate');
    pool = await restart();
    assert.deepEqual(await run('assignOperatorDuty', duty, opId), result);
    await assert.rejects(run('assignOperatorDuty', duty), { code: 'CONFLICT' });
    await assert.rejects(run('revokeGrant', { id: result.grantId, expectedVersion: result.version }), forbidden);
    clock += 60_000;
    await assert.rejects(run('assignOperatorDuty', duty), forbidden);
    const receipt = await run('getIdentityOperation', { id: opId });
    assert.equal(receipt.state, 'COMMITTED');
    assert.equal(receipt.resultRef, result.grantId);
    assert.deepEqual(await service().writer(admin, signal), { ...record, sessionExpiresAtMs: clock + 900_000 });
    await withRecords(pool, admin, domain.name, key, async records => {
      for (const collection of ['exerciseSites', 'exerciseRules', 'exerciseDuties']) {
        assert.equal(records.map(collection).size, 1);
      }
      for (const collection of ['sites', 'rules', 'companies']) assert.equal(records.map(collection).size, 0);
      assert.equal(records.set('assigned').size, 0);
      assert.deepEqual([...records.map('accounts').keys()].sort(), ['pilot-administrator', 'pilot-employee']);
      assert.equal(records.map('subjects').size, 3);
    });
  });
});

test('employer code is private, single-use and limited to the existing employee under fresh host and tenant authority', async () => {
  const passwordVerifier = await createAdminPasswordVerifier(password);
  await withDatabase(domain.name, async (pool, restart) => {
    const key = randomBytes(32);
    let clock = 1_800_000_000_000;
    const options = { ...identityOptions({ totpSecret: seed, passwordVerifier }), clock: () => clock };
    const connect = () => setupIdentity(options, { pool, key });
    let identity = await connect();
    const cold = async () => { pool = await restart(); identity = await connect(); };
    const host = async (signal: AbortSignal) => !signal.aborted;
    const forbidden = { code: 'FORBIDDEN' };
    const invalid = { code: 'UNAUTHENTICATED' };
    async function signIn(portal: string) {
      const sent: { challengeId: string; otp: string }[] = [];
      await identity.request(portal, async message => { sent.push(message); });
      return identity.verify(portal, { ...sent[0], password, totp: totp(clock) });
    }
    const admin = await signIn('admin');
    clock += 30_000;
    const tenant = await signIn('tenant');
    const prior = await signIn('customer');
    const binding = adminBinding('tenant', tenant.sessionId);
    const issue = (operationId: string = randomUUID()) => identity.issueEmployerCode(tenant.sessionId, operationId, host);
    for (const id of [admin.sessionId, prior.sessionId, randomUUID()]) {
      await assert.rejects(identity.issueEmployerCode(id, randomUUID(), host), forbidden);
    }
    await assert.rejects(identity.issueEmployerCode(tenant.sessionId, randomUUID(), async () => false), forbidden);
    await assert.rejects(identity.issueEmployerCode(tenant.sessionId, randomUUID(), host, AbortSignal.abort()), forbidden);
    let checks = 0;
    await assert.rejects(identity.issueEmployerCode(tenant.sessionId, randomUUID(), async () => ++checks < 4), forbidden);
    assert.equal(checks, 4);
    const service = () => createPostgresService(options, { pool, key,
      verify: (actor, action) => actor.permissions.includes(action) });
    // Even real administrative grants cannot issue through the public dispatcher.
    for (const actor of [adminBinding('admin', admin.sessionId), binding]) {
      await assert.rejects(service().dispatch({
        domain: domain.name, tenant: actor.tenant, campus: actor.campus, operation: 'issueLoginCode',
        authority: { ...actor, permissions: [domain.operations.issueLoginCode.permission] },
        correlationId: randomUUID(), operationId: randomUUID(), input: { id: 'employment-headrun', expectedVersion: 1 },
      }), forbidden);
    }
    // The host's independent step-up consumes a new TOTP step.
    assert.equal(await identity.stepUp('tenant', tenant.sessionId, totp(clock)), false);
    clock += 30_000;
    assert.equal(await identity.stepUp('tenant', tenant.sessionId, totp(clock)), true);
    const issueId = randomUUID();
    const first = await issue(issueId);
    assert.equal(first.version, 2);
    assert.equal(Date.parse(first.expiresAt), clock + 600_000);
    assert(/^[\w-]{43}$/.test(first.code) && Buffer.from(first.code, 'base64url').length === 32);
    await cold();
    await assert.rejects(issue(issueId), { code: 'UNKNOWN_OUTCOME' });
    await withRecords(pool, { ...binding, permissions: [domain.operations.issueLoginCode.permission] },
      domain.name, key, async records => {
        const { rows } = await records.client.query<{ outcome: { ciphertext: string } }>(
          'SELECT outcome FROM idempotency WHERE operation=$1 AND operation_id=$2', ['issueLoginCode', issueId]);
        assert.equal(rows.length, 1);
        const receipt = records.open<{ outcome: unknown }>('service-runtime-v1', rows[0].outcome.ciphertext);
        assert(!JSON.stringify(receipt).includes(first.code));
        assert.deepEqual(receipt.outcome, { ok: false, code: 'UNKNOWN_OUTCOME' });
        const codes = records.map<string, unknown>('codes');
        assert.equal(codes.size, 1);
        assert(/^[a-f0-9]{64}$/.test([...codes.keys()][0]));
        assert(!JSON.stringify([[...codes], [...records.map('accounts')], records.list('audit'),
          records.list('authAudit'), [...records.map('outcomes')]]).includes(first.code));
      });
    const active = await issue();
    assert(active.code !== first.code);
    await assert.rejects(identity.verifyEmployerCode(first.code, host), invalid);
    await assert.rejects(identity.verifyEmployerCode(active.code, async () => false), forbidden);
    await assert.rejects(identity.verifyEmployerCode(active.code, host, AbortSignal.abort()), forbidden);
    await assert.rejects(identity.verifyEmployerCode('123456', host), { code: 'INVALID_INPUT' });
    await cold();
    const contenders = await Promise.allSettled([0, 1].map(() => identity.verifyEmployerCode(active.code, host)));
    const successes = contenders.filter(r => r.status === 'fulfilled');
    assert.equal(successes.length, 1);
    const signed = successes[0].value;
    assert.equal(signed.principal, 'pilot-employee');
    assert.notEqual(signed.sessionId, prior.sessionId);
    const current = await service().writer(employeeBinding(signed.sessionId), new AbortController().signal);
    const original = await service().writer(employeeBinding(prior.sessionId), new AbortController().signal);
    assert(current && original);
    assert.deepEqual(current.authority, { ...original.authority, sessionId: signed.sessionId });
    assert.equal(current.level, 2);
    assert.equal(current.mfaVerified, false);
    assert.equal(await identity.current('tenant', signed.sessionId), false);
    await cold();
    await assert.rejects(identity.verifyEmployerCode(active.code, host), invalid);
    const expired = await issue();
    clock += 600_000;
    await assert.rejects(identity.verifyEmployerCode(expired.code, host), invalid);
    const final = await issue();
    await service().dispatch({
      domain: domain.name, operation: 'offboardEmployee', tenant: binding.tenant, campus: binding.campus,
      authority: { ...binding, permissions: [domain.operations.offboardEmployee.permission] },
      correlationId: randomUUID(), operationId: randomUUID(),
      input: { id: 'employment-headrun', expectedVersion: final.version },
    });
    await cold();
    await assert.rejects(identity.verifyEmployerCode(final.code, host), invalid);
    await assert.rejects(issue(), forbidden);
    assert.equal(await identity.current('customer', signed.sessionId), false);
    await identity.revoke('tenant', tenant.sessionId);
    await assert.rejects(issue(), forbidden);
  });
});

test('verified company enrolment, fresh proof after review, independent grants and immediate departure', async () => {
  const admin = { totpSecret: seed, passwordVerifier: await createAdminPasswordVerifier(password) };
  await withDatabase(domain.name, async (pool, restart) => {
    const key = randomBytes(32);
    let clock = 1_800_000_000_000;
    const site = { tenant: 'headrun', campus: 'headrun-pilot' };
    const invalid = { code: 'UNAUTHENTICATED' };
    const forbidden = { code: 'FORBIDDEN' };
    const signal = new AbortController().signal;
    const host = async () => true;
    const disabled = { ...identityOptions(admin), clock: () => clock };
    const options = { ...identityOptions(admin, 'headrun.com'), clock: () => clock };
    const connect = () => setupIdentity(options, { pool, key });
    let factor = await setupIdentity(disabled, { pool, key });
    assert.equal(factor.members, undefined);
    const forged = { ...options, registrations: options.registrations!.map(r => ({ ...r, companyDomain: 'other.invalid' })) };
    await assert.rejects(setupIdentity(forged, { pool, key }), forbidden);
    async function signIn(portal: 'admin' | 'tenant' | 'customer') {
      const messages: { challengeId: string; otp: string }[] = [];
      await factor.request(portal, async m => { messages.push(m); });
      const { challengeId, otp } = messages[0];
      return factor.verify(portal, { challengeId, otp, password, totp: totp(clock) });
    }
    const tenant = await signIn('tenant');
    clock += 30_000;
    const reviewer = await signIn('admin');
    const invited = await signIn('customer');
    const siteAdmin = adminBinding('admin', reviewer.sessionId);
    const hr = adminBinding('tenant', tenant.sessionId);
    type Action = keyof typeof domain.operations;
    async function run<K extends Action>(actor: typeof hr, operation: K, input: Input<K>, config = options,
      operationId: string = randomUUID()) {
      const service = createPostgresService(config, { pool, key, verify: (a, p) => a.permissions.includes(p) });
      return await service.dispatch({ domain: domain.name, ...site, operation, input,
        authority: { ...actor, permissions: [domain.operations[operation].permission] },
        correlationId: randomUUID(), operationId }) as Output<K>;
    }
    async function importBatch(source: Input<'importEmployees'>['source'], config = options) {
      const batch = await run(hr, 'importEmployees', { source, batchRef: randomUUID() }, config);
      const id = batch.importId;
      assert.equal(batch.issues, 0);
      await run(hr, 'confirmEmployeeImport', { id, expectedVersion: batch.version }, config);
      return (await run(hr, 'getEmployeeImport', { id }, config)).rows.map(row => row.employmentId!);
    }
    const [historical] = await importBatch({ kind: 'CODES', count: 1 }, disabled);
    [factor] = await Promise.all([connect(), connect()]);
    let members = factor.members!;
    const cold = async () => { pool = await restart(); factor = await connect(); members = factor.members!; };
    assert.deepEqual(await members.directory(signal), []);
    assert.equal(await members.codeTarget(tenant.sessionId, historical, signal), null);
    assert.equal(await members.current(invited.principal, invited.sessionId), null);
    await assert.rejects(members.roster(reviewer.sessionId), forbidden);
    await assert.rejects(members.roster(tenant.sessionId, AbortSignal.abort()), forbidden);
    const application = 'synthetic-pending@headrun.com';
    const employee = 'synthetic-roster@headrun.com';
    async function request(address: string) {
      const sent: { challengeId: string; otp: string; expiresAt: number }[] = [];
      await members.request(address, async message => { sent.push(message); });
      assert.equal(sent.length, 1);
      const [{ challengeId, otp, expiresAt }] = sent;
      assert.equal(expiresAt, clock + 300_000);
      return { challengeId, otp };
    }
    for (const address of ['member@example.invalid', 'member@sub.headrun.com', 'member@headrun.com.invalid']) {
      await assert.rejects(members.request(address, async () => assert.fail()), forbidden);
    }
    const failed: { challengeId: string; otp: string }[] = [];
    await assert.rejects(members.request(application, async message => {
      failed.push(message);
      throw new Error('Unconfirmed delivery');
    }), { code: 'UNAVAILABLE' });
    await assert.rejects(members.verify(failed[0]), invalid);
    const old = await request(application);
    clock += 300_000;
    await assert.rejects(members.verify(old), invalid);
    const pending = await request(' ' + application.toUpperCase() + ' ');
    const waiting = await run(hr, 'importEmployees', { batchRef: randomUUID(), source: { kind: 'INDIVIDUAL',
      employee: { name: 'Awaiting proof', employeeNumber: 'SYN-00', workEmail: application } } });
    assert.equal(waiting.ready, 1);
    await cold();
    await assert.rejects(members.verify(pending, async () => false), forbidden);
    await assert.rejects(factor.verify('customer', pending), invalid);
    const review = await members.verify(pending, host);
    assert(review.state === 'REVIEW');
    await assert.rejects(run(hr, 'confirmEmployeeImport', { id: waiting.importId, expectedVersion: waiting.version }),
      { code: 'CONFLICT' });
    await assert.rejects(members.verify(pending), invalid);
    await assert.rejects(run(hr, 'listVerificationCases', {}), forbidden);
    assert.deepEqual(await members.roster(tenant.sessionId), []);
    assert.deepEqual(await members.directory(signal), []);
    assert.equal(await members.findEmploymentIdForDuty(application, signal), undefined);
    await cold();
    assert.deepEqual(await members.verify(await request(application)), review);
    const { cases } = await run(siteAdmin, 'listVerificationCases', {});
    assert.equal(cases.length, 1);
    const [item] = cases;
    assert.equal(item.caseId, review.caseId);
    assert.equal(item.reason, 'DOMAIN');
    assert(!JSON.stringify(item).includes('@'));
    const decision = { id: item.caseId, expectedVersion: item.version, evidenceRef: item.evidenceRef, decision: 'APPROVE' } as const;
    await assert.rejects(run(hr, 'decideVerification', decision), forbidden);
    await assert.rejects(run(siteAdmin, 'decideVerification', { ...decision, evidenceRef: randomUUID() }), forbidden);
    const stale = await request(application);
    const operationId = randomUUID();
    const approved = await run(siteAdmin, 'decideVerification', decision, options, operationId);
    assert.equal(approved.state, 'APPROVED');
    await cold();
    assert.deepEqual(await run(siteAdmin, 'decideVerification', decision, options, operationId), approved);
    await assert.rejects(members.verify(stale), invalid);
    clock += 60_000;
    const fresh = await request(application);
    const attempts = await Promise.allSettled([members.verify(fresh), members.verify(fresh)]);
    const winners = attempts.filter(r => r.status === 'fulfilled');
    assert.equal(winners.length, 1);
    const first = winners[0].value;
    assert(first.state === 'SIGNED_IN');
    const a = first.record.authority;
    assert.equal(first.record.level, 1);
    assert.equal(a.role, 'employee');
    assert.equal(a.shiftId, undefined);
    assert(!a.permissions.includes(domain.operations.decideVerification.permission));
    assert.equal(await factor.current('customer', a.sessionId), false);
    assert.equal(await members.findEmploymentIdForDuty(application.toUpperCase(), signal), a.resource);
    const beforeImport = await request(employee);
    const [employmentId, external] = await importBatch({ kind: 'BULK', rows: [
      { name: 'Synthetic', workEmail: employee.toUpperCase(), employeeNumber: 'SYN-01' },
      { name: 'Example', workEmail: 'no-access@example.invalid', employeeNumber: 'SYN-02' },
    ] });
    const duplicate = await run(hr, 'importEmployees', { batchRef: randomUUID(), source: { kind: 'INDIVIDUAL',
      employee: { name: 'Duplicate', workEmail: employee, employeeNumber: 'SYN-03' } } });
    assert.equal(duplicate.issues, 1);
    const [contactless] = await importBatch({ kind: 'CODES', count: 1 });
    await cold();
    await assert.rejects(members.verify(beforeImport), invalid);
    const second = await members.verify(await request(employee));
    assert(second.state === 'SIGNED_IN');
    const b = second.record.authority;
    assert.equal(b.resource, employmentId);
    assert.notEqual(b.principal, a.principal);
    assert.notEqual(b.grantId, a.grantId);
    assert.equal(await members.current(a.principal, b.sessionId), null);
    assert.equal(await members.current(b.principal, a.sessionId), null);
    assert.equal(await members.profile(b.principal, a.sessionId), null);
    assert.equal(await members.current(a.principal, a.sessionId, AbortSignal.abort()), null);
    assert.deepEqual((await members.current(a.principal, a.sessionId))?.authority, a);
    assert.deepEqual(await members.profile(a.principal, a.sessionId), {
      displayName: 'Employee ' + a.resource.slice(0, 8).toUpperCase(),
    });
    const directory = await members.directory(signal);
    const roster = await members.roster(tenant.sessionId);
    assert.equal(directory.length, 3);
    assert.equal(roster.length, 3);
    assert(!JSON.stringify([directory, roster]).includes('@'));
    assert(directory.some(row => row.employmentId === a.resource && row.hasWorkEmail && row.grantId === a.grantId));
    assert(directory.some(row => row.employmentId === contactless && !row.hasWorkEmail));
    assert(roster.every(row => row.status === 'ACTIVE' && row.principal && row.codeEligible && row.version === 1));
    assert.equal(await members.codeTarget(tenant.sessionId, external, signal), null);
    assert.equal(await members.codeTarget(tenant.sessionId, 'employment-headrun', signal), null);
    await assert.rejects(members.codeTarget(reviewer.sessionId, a.resource, signal), forbidden);
    assert.deepEqual(await members.codeTarget(tenant.sessionId, employmentId, signal), { principal: b.principal, workEmail: employee });
    const target = await members.codeTarget(tenant.sessionId, contactless, signal);
    assert(target && !target.workEmail);
    const issue = (id: string, actionId: string = randomUUID()) =>
      members.issueEmployerCode(tenant.sessionId, id, actionId, host);
    await assert.rejects(issue(external), forbidden);
    await assert.rejects(members.issueEmployerCode(reviewer.sessionId, contactless, randomUUID(), host), forbidden);
    await assert.rejects(members.issueEmployerCode(tenant.sessionId, contactless, randomUUID(), async () => false), forbidden);
    const issueId = randomUUID();
    const code = await issue(contactless, issueId);
    await cold();
    await assert.rejects(issue(contactless, issueId), { code: 'UNKNOWN_OUTCOME' });
    await assert.rejects(factor.verifyEmployerCode(code.code, host), invalid);
    await assert.rejects(members.verifyEmployerCode(a.principal, code.code, host), invalid);
    await assert.rejects(members.verifyEmployerCode(target.principal, code.code, async () => false), forbidden);
    const third = await members.verifyEmployerCode(target.principal, code.code, host);
    assert.equal(third.authority.resource, contactless);
    assert.equal(third.authority.principal, target.principal);
    await assert.rejects(members.verifyEmployerCode(target.principal, code.code, host), invalid);
    const concurrent = await members.verify(await request(employee));
    assert(concurrent.state === 'SIGNED_IN');
    await members.revoke(a.principal, b.sessionId);
    assert(await members.current(b.principal, b.sessionId));
    await members.revoke(b.principal, b.sessionId);
    await cold();
    await members.revoke(b.principal, b.sessionId);
    assert.equal(await members.current(b.principal, b.sessionId), null);
    assert(await members.current(b.principal, concurrent.record.authority.sessionId));
    const beforeExit = await request(application);
    const lastCode = await issue(a.resource);
    await run(hr, 'offboardEmployee', { id: a.resource, expectedVersion: lastCode.version });
    await run(hr, 'offboardEmployee', { id: contactless, expectedVersion: code.version });
    await cold();
    assert.equal(await members.current(a.principal, a.sessionId), null);
    assert.equal(await members.current(target.principal, third.authority.sessionId), null);
    assert.equal(await members.findEmploymentIdForDuty(application, signal), undefined);
    await assert.rejects(members.verify(beforeExit), invalid);
    await assert.rejects(members.verifyEmployerCode(a.principal, lastCode.code, host), invalid);
    await assert.rejects(members.request(application, async () => assert.fail()), { code: 'UNAVAILABLE' });
    assert.deepEqual((await members.directory(signal)).map(row => row.principal), [b.principal]);
    const departed = (await members.roster(tenant.sessionId)).filter(row => row.status === 'DEPARTED');
    assert.equal(departed.length, 2);
    assert(departed.every(row => !row.principal && !row.codeEligible));
    assert(await factor.current('customer', invited.sessionId));
    await withRecords(pool, { ...hr, permissions: [domain.operations.getEmployeeImport.permission] }, domain.name, key, async records => {
      const audit = JSON.stringify([records.list('audit'), records.list('authAudit'), [...records.map('outcomes')]]);
      assert(!audit.includes('@') && !audit.includes(code.code) && !audit.includes(application));
    });
    clock += 800_000;
    const lastSession = concurrent.record.authority.sessionId;
    assert(await members.current(b.principal, lastSession, signal, true));
    clock += 899_999;
    assert(await members.current(b.principal, lastSession));
    clock += 1;
    assert.equal(await members.current(b.principal, lastSession), null);
  });
});

test('company mode requires a separate tenant appointment and independent three-factor verification', async () => {
  const admin = { totpSecret: seed, passwordVerifier: await createAdminPasswordVerifier(password) };
  const secret = randomBytes(32);
  const passphrase = randomBytes(32).toString('base64url');
  const registration = { registrationRef: randomUUID(), firstAdminRef: randomUUID() };
  const first = { ...registration, uid: randomUUID(), grantId: randomUUID(), workEmail: 'synthetic-admin@headrun.com',
    totpSecret: secret, passwordVerifier: await createAdminPasswordVerifier(passphrase) };
  const forbidden = { code: 'FORBIDDEN' };
  const unauthenticated = { code: 'UNAUTHENTICATED' };
  const host = async () => true;
  assert.throws(() => identityOptions(admin, 'headrun.com', { ...first, totpSecret: seed }), forbidden);
  assert.throws(() => identityOptions(admin, 'headrun.com', { ...first, workEmail: 'other@example.invalid' }), forbidden);
  await withDatabase(domain.name, async (pool, restart) => {
    const key = randomBytes(32);
    let clock = 1_800_000_000_000;
    const disabled = { ...identityOptions(admin, 'headrun.com'), clock: () => clock };
    const options = { ...identityOptions(admin, 'headrun.com', first), clock: () => clock };
    const connect = () => setupIdentity(options, { pool, key });
    let factor = await setupIdentity(disabled, { pool, key });
    assert.equal(factor.nominee, undefined);
    const messages: { challengeId: string; otp: string }[] = [];
    async function deliver({ challengeId, otp }: { challengeId: string; otp: string }) { messages.push({ challengeId, otp }); }
    await factor.request('admin', deliver);
    const siteSession = await factor.verify('admin', { ...messages[0], password, totp: totp(clock) });
    const actor = adminBinding('admin', siteSession.sessionId);
    type Action = keyof typeof domain.operations;
    async function run<K extends Action>(operation: K, input: Input<K>, config = options, principal = actor,
      operationId: string = randomUUID()) {
      const service = createPostgresService(config, { pool, key, verify: (a, p) => a.permissions.includes(p) });
      return await service.dispatch({ domain: domain.name, tenant: actor.tenant, campus: actor.campus, operation, input,
        authority: { ...principal, permissions: [domain.operations[operation].permission] },
        correlationId: randomUUID(), operationId }) as Output<K>;
    }
    await assert.rejects(run('registerTenant', sampleRegistration, disabled), forbidden);
    await assert.rejects(run('registerTenant', registration, disabled), forbidden);
    factor = await connect();
    assert.deepEqual(factor.nominee?.registration, registration);
    await assert.rejects(factor.nominee!.request(deliver), { code: 'UNAVAILABLE' });
    assert.equal(messages.length, 1);
    await assert.rejects(run('assignOperatorDuty', sampleDuty(clock)), forbidden);
    await assert.rejects(run('registerTenant', sampleRegistration), forbidden);
    await assert.rejects(run('registerTenant', { ...registration, firstAdminRef: randomUUID() }), forbidden);
    const operationId = randomUUID();
    const appointment = await run('registerTenant', registration, options, actor, operationId);
    pool = await restart();
    factor = await connect();
    assert.deepEqual(await run('registerTenant', registration, options, actor, operationId), appointment);
    assert.equal((await run('getIdentityOperation', { id: operationId })).resultRef, appointment.appointmentId);
    await assert.rejects(run('registerTenant', registration), { code: 'CONFLICT' });
    await factor.nominee!.request(deliver);
    const proof = { ...messages[1], password: passphrase, totp: totp(clock, secret) };
    await assert.rejects(factor.verify('tenant', proof), unauthenticated);
    await assert.rejects(factor.nominee!.verify({ ...proof, password }), unauthenticated);
    await assert.rejects(factor.nominee!.verify({ ...proof, totp: proof.totp === '00000000' ? '00000001' : '00000000' }), unauthenticated);
    const { principal, sessionId } = await factor.nominee!.verify(proof);
    assert.equal(principal, first.uid);
    const binding = adminBinding('tenant', sessionId, factor.nominee);
    const session = await run('getIdentitySession', {}, options, binding);
    assert.deepEqual(session.grants.map(grant => grant.grantId), [first.grantId]);
    assert.equal(session.grants[0].role, 'tenant-admin');
    assert.equal(session.grants[0].level, 3);
    await assert.rejects(run('listVerificationCases', {}, options, binding), forbidden);
    await assert.rejects(factor.issueEmployerCode(sessionId, randomUUID(), host), forbidden);
    assert.equal(await factor.current('admin', sessionId), false);
    assert.equal(await factor.current('tenant', sessionId, undefined, false, actor.principal), false);
    assert.equal(await factor.current('tenant', sessionId, undefined, true, principal), true);
    assert.equal(await factor.stepUp('tenant', sessionId, proof.totp), false);
    pool = await restart();
    factor = await connect();
    assert.equal(await factor.current('tenant', sessionId), true);
    clock += 30_000;
    assert.equal(await factor.stepUp('tenant', sessionId, totp(clock, secret)), true);
    const batch = await run('importEmployees', { batchRef: randomUUID(), source: { kind: 'CODES', count: 1 } }, options, binding);
    await run('confirmEmployeeImport', { id: batch.importId, expectedVersion: batch.version }, options, binding);
    const [employee] = await factor.members!.roster(sessionId);
    assert(employee?.principal && employee.codeEligible);
    const credential = await factor.members!.issueEmployerCode(sessionId, employee.employmentId, randomUUID(), host);
    const signed = await factor.members!.verifyEmployerCode(employee.principal, credential.code, host);
    assert.equal(signed.authority.resource, employee.employmentId);
    const altered = await setupIdentity({ ...identityOptions(admin, 'headrun.com',
      { ...first, workEmail: 'synthetic-changed@headrun.com' }), clock: options.clock }, { pool, key });
    await assert.rejects(altered.nominee!.request(deliver), { code: 'UNAVAILABLE' });
    assert.equal(await altered.current('tenant', sessionId), false);
    await factor.revoke('tenant', sessionId);
    assert.equal(await factor.current('tenant', sessionId), false);
    assert.equal(await factor.current('admin', siteSession.sessionId), true);
  });
});

test('named inbox verification reads the session and directory under one fresh lock and fails behind offboarding', async () => {
  const admin = { totpSecret: seed, passwordVerifier: await createAdminPasswordVerifier(password) };
  await withDatabase(domain.name, async pool => {
    const clock = Date.now();
    const key = randomBytes(32);
    const options = { ...identityOptions(admin, 'headrun.com'), clock: () => clock };
    const factor = await setupIdentity(options, { pool, key });
    const members = factor.members!;
    const site = { tenant: 'headrun', campus: 'headrun-pilot' };
    const signal = new AbortController().signal;
    const codes: { challengeId: string; otp: string }[] = [];
    async function deliver(proof: typeof codes[number]) { codes.push(proof); }
    await factor.request('tenant', deliver);
    const tenant = await factor.verify('tenant', { ...codes[0], password, totp: totp(clock) });
    const hr = adminBinding('tenant', tenant.sessionId);
    const workEmail = 'synthetic-inbox@headrun.com';
    type Action = 'importEmployees' | 'confirmEmployeeImport' | 'offboardEmployee';
    async function run<K extends Action>(operation: K, input: Input<K>, beforeCommit?: () => Promise<void>) {
      let checks = 0;
      const service = createPostgresService(options, {
        pool, key,
        async verify(actor, permission) {
          if (actor.sessionId !== hr.sessionId || !actor.permissions.includes(permission)) return false;
          if (++checks === 3) await beforeCommit?.();
          return true;
        },
      });
      return await service.dispatch({
        domain: domain.name, ...site, operation, input, correlationId: randomUUID(), operationId: randomUUID(),
        authority: { ...hr, permissions: [domain.operations[operation].permission] },
      }) as Output<K>;
    }
    const batch = await run('importEmployees', { batchRef: randomUUID(), source: {
      kind: 'INDIVIDUAL', employee: { name: 'Inbox reader', employeeNumber: 'SYN-INBOX', workEmail },
    } });
    await run('confirmEmployeeImport', { id: batch.importId, expectedVersion: batch.version });
    await members.request(workEmail, deliver);
    const member = await members.verify(codes[1]);
    assert(member.state === 'SIGNED_IN');
    const { principal, sessionId, resource } = member.record.authority;
    const session = { ...site, principal, sessionId, portal: 'customer', role: 'employee',
      mfaVerified: false, expiresAtMs: member.record.sessionExpiresAtMs };
    const server = authorization({
      pool: () => pool, key: () => key, memberDomain: 'headrun.com', current: async candidate => candidate === session,
    });
    const unused = async () => assert.fail('Member lookup contacted an unrelated owner');
    server.init(factor, unused, unused, unused, unused);
    const permission = operations.listActivityNotifications.permission;
    let acquisitions = 0;
    const count = () => { acquisitions++; };
    pool.on('acquire', count);
    try {
      const record = await members.current(principal, sessionId, signal);
      const directory = await members.directory(signal);
      assert.equal(acquisitions, 2);
      const pair = await members.currentWithDirectory(session, signal);
      assert(pair);
      assert.deepEqual(pair.record, record);
      assert.equal(acquisitions, 3);
      assert.throws(() => pair.takeDirectory({ ...session, campus: 'other' }, signal), { code: 'FORBIDDEN' });
      assert.throws(() => pair.takeDirectory(session, AbortSignal.abort()), { code: 'FORBIDDEN' });
      assert.deepEqual(pair.takeDirectory(session, signal), directory);
      assert.throws(() => pair.takeDirectory(session, signal), { code: 'FORBIDDEN' });
      assert.equal(await members.currentWithDirectory(session, AbortSignal.abort()), null);
      assert.equal(await members.currentWithDirectory({ ...session, principal: randomUUID() }, signal), null);
      acquisitions = 0;
      const { rows, owners } = await server.select(session, signal);
      const [grant] = rows;
      assert(owners && grant);
      assert.equal(acquisitions, 1);
      assert.deepEqual(owners.employees().map(item => item.principal), [principal]);
      await server.requests.run({ session, signal, grant, rows, owners }, async () => {
        const recheck = () => server.verify(grant.authority, permission, signal, 'notifications');
        assert.equal(await recheck(), true);
        assert.equal(acquisitions, 2);
        let pending: Promise<boolean> | undefined;
        await run('offboardEmployee', { id: resource, expectedVersion: 1 }, async () => {
          // Start a fresh verification while the S01 writer still owns its
          // transaction. Let it reach its own database connection before commit.
          const connected = once(pool, 'acquire');
          pending = recheck();
          assert.equal(await Promise.race([connected.then(() => true), pending.then(() => false)]), true);
        });
        assert(pending);
        assert.equal(await pending, false);
        assert.equal(await recheck(), false);
      });
      assert.deepEqual((await server.select(session, signal)).rows, []);
    } finally {
      pool.off('acquire', count);
      server.stop();
    }
  });
});
