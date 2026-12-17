import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { operations as op, type Authority, type Input, type Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import { domain as access } from '@rmz/contracts/access-and-safety';
import type { GrantRecord } from '@rmz/auth-rbac';
import { withRecords, type Pool } from '@rmz/db-core';
import { guestExercise } from './guest-grants.integration.ts';
import { companyMembers } from '../src/company-members.ts';
import { createAdminPasswordVerifier, createPostgresService, type EmployeeResourceEntitlement, type Options, type SessionCompletion } from '../src/index.ts';

const site = { tenant: 'tenant-a', campus: 'campus-a' };
const scope = { tenantId: site.tenant, campusId: site.campus };
const other = { ...site, campus: 'campus-b' };
const sites = [scope, { ...scope, campusId: other.campus }];
const firstAdmin = { firstAdminRef: 'nominee', registrationRef: 'registration' };
const duty = { assignmentRef: 'assignment', operatorRef: 'operator', targetRole: 'guard', resourceId: 'gate',
  startsAt: '1970-01-01T00:00:00Z', endsAt: '1970-01-01T08:00:00Z' } as const;
const signal = new AbortController().signal;
const unauthenticated = { code: 'UNAUTHENTICATED' };
const forbidden = { code: 'FORBIDDEN' };
const lost = { code: 'UNKNOWN_OUTCOME' };
type Name = keyof typeof domain.operations;

function worker(action: string, resource: string): Authority {
  return { ...site, principal: 'worker', role: 'identity-reconciler', sessionId: 'worker-session', resource,
    grantId: 'worker-grant', grantVersion: 1, permissions: [domain.name + '.' + action] };
}

export async function exercise(pool: Pool, restart: () => Promise<Pool>) {
  const key = randomBytes(32);
  const password = randomBytes(32).toString('base64url');
  const seed = Buffer.from('12345678901234567890123456789012'); // public RFC 6238 vector
  const initialProof = randomBytes(32).toString('base64url');
  const elsewhereSeed = randomBytes(32);
  const mac = createHmac('sha256', elsewhereSeed).update(Buffer.from('0000000000000001', 'hex')).digest();
  const elsewhereTotp = String((mac.readUInt32BE(mac[31] & 15) & 0x7fffffff) % 100000000).padStart(8, '0');
  const secondary = { ...duty, assignmentRef: 'secondary-duty', operatorRef: 'admin-other' };
  const sent = new Map<string, { uid: string; otp: string; workEmail?: string }>();
  const issued = new Map<string, { records: GrantRecord[]; completion: SessionCompletion }>();
  const selfPass = access.operations.issueCampusCredential.permission;
  let deliveries = 0;
  let disabled = false;
  let entitlements: EmployeeResourceEntitlement[] = [];
  const options: Options = {
    employeeResources: () => entitlements,
    accounts: [
      { uid: 'admin', grants: sites.map(s => ({ ...s, level: 3, role: 'site-admin', resourceId: site.tenant })),
        totpSecret: seed, passwordVerifier: await createAdminPasswordVerifier(password) },
      { uid: 'alice', grants: sites.map(s => ({ ...s, role: 'employee', level: 1, resourceId: 'alice-employment' })) },
      { uid: 'multi', grants: sites.map(s => ({ ...s, role: 'employee', level: 1, resourceId: 'multiple' })) },
      { uid: 'admin-other', grants: [{ ...scope, campusId: other.campus, level: 3, role: 'site-admin', resourceId: site.tenant }],
        totpSecret: elsewhereSeed, passwordVerifier: await createAdminPasswordVerifier(password) },
      { uid: 'guest', grants: [{ ...scope, role: 'visitor', level: 1, resourceId: 'member' }] },
      { uid: 'distant', grants: [{ ...scope, campusId: other.campus, role: 'employee', level: 1, resourceId: 'elsewhere' }] },
    ],
    visitors: [{ ...site, uid: 'guest', invitationId: 'invite', proof: initialProof, expiresAt: 90000 }],
    visitorActive: () => true,
    employeeGrantPolicy: [{ ...site, minimumLevel: 1, permissions: [selfPass] }],
    registrations: [{ ...site, ...firstAdmin, companyDomain: 'example.invalid', verifiedDomainRef: 'domain-proof' }],
    assignments: [{ ...site, ...duty, uid: 'operator', level: 2, permissions: [access.operations.validateCampusPass.permission] },
      { ...site, ...secondary, uid: 'admin-other', level: 2, permissions: [] }],
    notices: [{ ...site, purposeId: 'updates', noticeVersion: 2, title: 'News', text: 'Optional updates.' }],
    onSession(records, completion) { issued.set(completion.operationId, { records, completion }); },
    sendOtp({ challengeId, ...delivery }) {
      deliveries++;
      sent.set(challengeId, delivery);
      if (disabled) throw new Error('Uncertain delivery');
    },
    clock: () => 59000,
  };
  // Synthetic upstream proof. Intentionally still valid after revocation so
  // S01 must independently resolve the exact live grant under its own lock.
  const connect = () => createPostgresService(options, { pool, key,
    verify: (actor, permission) => actor.permissions.includes(permission) && (
      (actor.role === 'bootstrap' && permission === domain.name + '.bootstrap') ||
      (actor.role === 'identity-reconciler' && actor.grantId === 'worker-grant') ||
      [...issued.values()].some(s => s.records.some(r => r.authority.sessionId === actor.sessionId))
    ),
  });
  let service = connect();
  const cold = async () => { pool = await restart(); service = connect(); };
  const seen = new Set<Name>();
  async function run<K extends Name>(operation: K, input: Input<K>, authority?: Authority,
    operationId: string = randomUUID(), where = site) {
    const output = await service.dispatch({ domain: domain.name, operation, input, authority, ...where,
      operationId, correlationId: 'trace' });
    seen.add(operation);
    return output as Output<K>;
  }
  async function challenge(target: Input<'requestOtp'>['target'], op: string = randomUUID(), where = site) {
    const { challengeId } = await run('requestOtp', { target }, undefined, op, where);
    const message = sent.get(challengeId);
    assert(message, 'Expected synthetic delivery');
    return { challengeId, otp: message.otp };
  }
  async function signIn(proof: Input<'verifySignIn'>['proof'], operationId: string = randomUUID()) {
    const { result } = await run('verifySignIn', { proof }, undefined, operationId);
    assert.equal(result.state, 'SIGNED_IN');
    const item = issued.get(operationId);
    assert(item);
    assert.deepEqual(item.completion, { ...site, correlationId: 'trace', operationId, result });
    return item.records[0].authority;
  }

  const requestId = randomUUID();
  const target = { kind: 'ACCOUNT', uid: 'admin' } as const;
  const factor = await challenge(target, requestId);
  await cold();
  assert.deepEqual(await challenge(target, requestId), factor);
  assert.equal(deliveries, 1);
  await assert.rejects(run('requestOtp', { target: { ...target, uid: 'alice' } }, undefined, requestId),
    { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(run('verifySignIn', { proof: { ...factor, kind: 'OTP' } }), unauthenticated);
  const adminProof = { ...factor, kind: 'ADMIN', password, totp: '46119246' } as const;
  const loginId = randomUUID();
  const admin = await signIn(adminProof, loginId);
  await cold();
  await assert.rejects(run('verifySignIn', { proof: adminProof }, undefined, loginId), lost);
  assert.equal(issued.size, 1);
  const repeatedStep = await challenge(target);
  await assert.rejects(run('verifySignIn', { proof: { ...adminProof, ...repeatedStep } }), unauthenticated);
  const across = await challenge(target, randomUUID(), other);
  await cold();
  await assert.rejects(run('verifySignIn', { proof: { ...adminProof, ...across } }, undefined, randomUUID(), other),
    unauthenticated);
  assert.equal((await service.writer(admin, signal))?.mfaVerified, true);
  const multiple = { kind: 'ACCOUNT', uid: 'multi' } as const;
  const before = deliveries;
  const prior = await challenge(multiple);
  await challenge(multiple, randomUUID(), other);
  await cold();
  await assert.rejects(run('verifySignIn', { proof: { kind: 'OTP', ...prior } }), unauthenticated);
  await challenge(multiple);
  for (const where of [site, other]) {
    const refused = await run('requestOtp', { target: multiple }, undefined, randomUUID(), where);
    assert(!sent.has(refused.challengeId));
  }
  assert.equal(deliveries - before, 3);
  for (const changes of [other, { tenant: 'other' }, { role: 'employee' }, { grantId: 'other' }, { resource: 'other' }]) {
    assert.equal(await service.writer({ ...admin, ...changes }, signal), null);
  }
  await assert.rejects(run('getIdentitySession', {}, admin, randomUUID(), other), forbidden);
  await assert.rejects(run('getIdentitySession', {}, { ...admin, grantVersion: 2 }), forbidden);
  assert.equal((await run('getIdentitySession', {}, admin)).uid, admin.principal);
  await run('registerTenant', firstAdmin, admin);
  await run('configureCampusAccess', { id: site.tenant, expectedVersion: 1, verifiedDomainRef: 'domain-proof',
    rules: [{ targetRole: 'employee', permission: domain.operations.getIdentityPrivacy.permission, minimumLevel: 1 }] }, admin);
  const address = 'applicant@example.invalid';
  const company = { ...site, verifiedDomainRef: 'domain-proof', companyDomain: 'example.invalid' };
  const directory = () => companyMembers(options, { pool, key }, company);
  await assert.rejects(companyMembers(options, { pool, key }, { ...company, ...other }), forbidden);
  const pendingDirectory = await directory();
  assert.deepEqual(await pendingDirectory.forAddress(address), []);
  const domainFactor = await challenge({ kind: 'DOMAIN', workEmail: address });
  assert.deepEqual(await pendingDirectory.forChallenge(domainFactor.challengeId), []);
  assert.equal(sent.get(domainFactor.challengeId)?.workEmail, address);
  assert.equal((await run('verifySignIn', { proof: { kind: 'OTP', ...domainFactor } })).result.state, 'REVIEW');
  assert.deepEqual(await pendingDirectory.directory(signal), []);
  await cold();
  const { cases: [review] } = await run('listVerificationCases', {}, admin);
  await run('decideVerification', { id: review.caseId, evidenceRef: review.evidenceRef,
    decision: 'APPROVE', expectedVersion: 1 }, admin);
  const approved = await signIn({ kind: 'OTP', ...await challenge({ kind: 'DOMAIN', workEmail: address }) });
  assert((await service.writer(approved, signal))?.authority.permissions.includes(selfPass));
  const activeDirectory = await directory();
  assert.deepEqual(await activeDirectory.forAddress(address), [approved.grantId]);
  assert.deepEqual(await activeDirectory.forCode(approved.principal), [approved.grantId]);
  assert.equal(await activeDirectory.findEmploymentIdForDuty(address, signal), approved.resource);
  assert.deepEqual((await activeDirectory.directory(signal)).map(item => item.grantId), [approved.grantId]);
  assert.equal(await activeDirectory.current(admin.principal, approved.sessionId, signal), null);
  assert.deepEqual(await activeDirectory.current(approved.principal, approved.sessionId, signal, true),
    await service.writer(approved, signal));
  await assert.rejects(activeDirectory.roster(admin, signal), forbidden);

  // Wrong PINs are business refusals. Identical replay only counts once.
  const accountTarget = { kind: 'ACCOUNT', uid: 'alice' } as const;
  const alice = await challenge(accountTarget);
  const invalid = { proof: { kind: 'OTP', ...alice, otp: alice.otp === '999999' ? '000000' : '999999' } } as const;
  for (let i = 0; i < 4; i++) await assert.rejects(run('verifySignIn', invalid), unauthenticated);
  await cold();
  const replacement = await challenge(accountTarget, randomUUID(), other);
  const fifth = randomUUID();
  const bad = { proof: { kind: 'OTP', ...replacement, otp: replacement.otp === '999999' ? '000000' : '999999' } } as const;
  await assert.rejects(run('verifySignIn', bad, undefined, fifth, other), unauthenticated);
  await assert.rejects(run('verifySignIn', bad, undefined, fifth, other), unauthenticated);
  await cold();
  await assert.rejects(run('verifySignIn', { proof: { kind: 'OTP', ...replacement } }, undefined, randomUUID(), other),
    unauthenticated);
  const locked = await run('requestOtp', { target: accountTarget });
  assert(!sent.has(locked.challengeId));

  const batch = await run('importEmployees', { batchRef: 'sheet', source: { kind: 'BULK', rows: [{}] } }, admin);
  assert.equal(batch.issues, 1);
  const id = batch.importId;
  const { rows: [first] } = await run('getEmployeeImport', { id }, admin);
  await run('resolveImportRow', { id, rowId: first.rowId, expectedVersion: 1, resolution: { action: 'CORRECT',
    employee: { employeeNumber: 'one', name: 'Synthetic', workEmail: 'first@example.invalid' } } }, admin);
  await cold();
  const confirm = () => run('confirmEmployeeImport', { id, expectedVersion: 2 }, admin);
  const contenders = await Promise.allSettled([confirm(), confirm()]);
  assert.equal(contenders.filter(result => result.status === 'fulfilled').length, 1);
  const queue = worker('invitations', site.tenant);
  const invitations = () => service.run(queue, queue.permissions[0], instance => instance.invitations());
  await assert.rejects(service.run(queue, queue.permissions[0], instance => instance.readAudit()), forbidden);
  const wrong = { ...queue, resource: 'another-tenant' };
  await assert.rejects(service.run(wrong, wrong.permissions[0], instance => instance.invitations()), forbidden);
  const invites = await invitations();
  assert.equal(invites.length, 1);
  const invitation = { kind: 'INVITATION', invitationId: invites[0].invitationId } as const;
  const employee = await signIn({ kind: 'OTP', ...await challenge(invitation) });
  assert.equal(employee.resource, (await run('getEmployeeImport', { id }, admin)).rows[0].employmentId);
  assert.equal(employee.principal, invites[0].uid);
  assert((await service.writer(employee, signal))?.authority.permissions.includes(selfPass));

  assert.deepEqual(await run('getMyAccessReview', {}, employee), {});
  const original = await service.writer(employee, signal);
  for (const decision of ['REJECT', 'APPROVE'] as const) {
    const request = randomUUID();
    const review = await run('requestAccessReview', {}, employee, request);
    assert.equal(review.state, 'PENDING');
    assert.equal(review.version, 1);
    await cold();
    assert.deepEqual(await run('requestAccessReview', {}, employee, request), review);
    assert.equal((await run('getIdentityOperation', { id: request }, employee)).resultRef, review.caseId);
    assert.deepEqual(await run('getMyAccessReview', {}, employee), { review });
    assert.deepEqual(await run('getMyAccessReview', {}, approved), {});
    await assert.rejects(run('requestAccessReview', {}, employee), { code: 'CONFLICT' });
    await assert.rejects(run('getMyAccessReview', {}, { ...employee, campus: other.campus }, randomUUID(), other), forbidden);
    const { cases } = await run('listVerificationCases', {}, admin);
    assert.equal(cases.length, 1);
    const [pendingReview] = cases;
    assert.equal(pendingReview.reason, 'LEVEL');
    assert.match(pendingReview.evidenceRef, /^employment-[0-9a-f-]{36}$/);
    assert.equal(pendingReview.caseId, review.caseId);
    assert.equal('uid' in pendingReview, false);
    const input = { id: review.caseId, expectedVersion: review.version, evidenceRef: pendingReview.evidenceRef, decision };
    await assert.rejects(run('decideVerification', { ...input, evidenceRef: randomUUID() }, admin), forbidden);
    await assert.rejects(run('decideVerification', { ...input, expectedVersion: 0 }, admin), { code: 'VERSION_CONFLICT' });
    const actionId = randomUUID();
    const decided = await run('decideVerification', input, admin, actionId);
    assert.equal(decided.state, decision === 'REJECT' ? 'REJECTED' : 'APPROVED');
    await cold();
    assert.deepEqual(await run('decideVerification', input, admin, actionId), decided);
    await assert.rejects(run('decideVerification', input, admin), forbidden);
    assert.deepEqual(await run('listVerificationCases', {}, admin), { cases: [] });
    assert.deepEqual(await run('getMyAccessReview', {}, employee),
      { review: { ...review, ...decided, decidedAt: new Date(59000).toISOString() } });
    assert.deepEqual(await service.writer(employee, signal), original);
  }

  const consent = { id: 'updates', noticeVersion: 2, decision: 'ACCEPTED', expectedVersion: 0 } as const;
  const consentOp = randomUUID();
  const choice = await run('setConsentChoice', consent, employee, consentOp);
  const privacy = await run('requestIdentityPrivacy', { request: { kind: 'ERASURE' } }, employee);
  const contacts = [{ rowRef: 'first', email: 'synthetic@example.invalid' }];
  const resolved = await run('resolveGuestContacts', { contacts }, employee);
  await cold();
  assert.deepEqual(await run('setConsentChoice', consent, employee, consentOp), choice);
  assert.equal((await run('getConsentChoices', {}, employee)).choices[0].decision, 'ACCEPTED');
  assert('guestId' in resolved.rows[0]);
  assert.equal((await run('listRecentGuests', {}, employee)).guests[0].guestId, resolved.rows[0].guestId);
  const processing = worker('acknowledgePrivacy', privacy.requestId);
  const acknowledge = (actor: Authority) => service.run(actor, processing.permissions[0], instance =>
    instance.acknowledgePrivacy(site, employee.principal, privacy.requestId, domain.name, 'proof'));
  await assert.rejects(acknowledge({ ...processing, resource: 'elsewhere' }), forbidden);
  await assert.rejects(acknowledge(employee), forbidden);
  await acknowledge(processing);
  await cold();
  assert.equal((await run('getIdentityPrivacy', { id: privacy.requestId }, employee)).state, 'COMPLETED');
  await assert.rejects(acknowledge(processing), { code: 'CONFLICT' });

  const unfinished = await run('requestAccessReview', {}, employee);
  const { cases: [openCase] } = await run('listVerificationCases', {}, admin);
  const pending = await challenge(invitation);
  const ticket = randomUUID();
  const depart = { id: employee.resource, expectedVersion: 1 };
  const departure = await run('offboardEmployee', depart, admin, ticket);
  await cold();
  assert.deepEqual(await run('offboardEmployee', depart, admin, ticket), departure);
  assert.equal((await run('getIdentityOperation', { id: ticket }, admin)).state, 'COMMITTED');
  assert.equal(await service.writer(employee, signal), null);
  const afterExit = await directory();
  assert.equal(await afterExit.current(employee.principal, employee.sessionId, signal), null);
  assert.equal(await afterExit.findEmploymentIdForDuty('first@example.invalid', signal), undefined);
  assert.deepEqual(await run('listVerificationCases', {}, admin), { cases: [] });
  await assert.rejects(run('getMyAccessReview', {}, employee), forbidden);
  await assert.rejects(run('decideVerification', { id: unfinished.caseId, expectedVersion: 1,
    evidenceRef: openCase.evidenceRef, decision: 'APPROVE' }, admin), forbidden);
  await assert.rejects(run('setConsentChoice', consent, employee, consentOp), forbidden);
  await assert.rejects(run('verifySignIn', { proof: { kind: 'OTP', ...pending } }), unauthenticated);
  assert.equal((await invitations()).length, 0);
  assert(!sent.has((await run('requestOtp', { target: invitation })).challengeId));
  const legacy = worker('acknowledgeDeparture', employee.resource);
  await service.run(legacy, legacy.permissions[0], instance =>
    instance.acknowledgeDeparture(site, employee.resource, departure.version, 'legacyDenial', 'receipt'));
  await cold();
  assert.equal((await run('getEmployeeDeparture', { id: employee.resource }, admin)).legacyDenial, 'VERIFIED');

  const anon = await run('importEmployees', { batchRef: 'private', source: { kind: 'CODES', count: 1 } }, admin);
  await run('confirmEmployeeImport', { id: anon.importId, expectedVersion: 1 }, admin);
  const employment = (await run('getEmployeeImport', { id: anon.importId }, admin)).rows[0].employmentId;
  assert(employment);
  const codeInput = { id: employment, expectedVersion: 1 };
  const codeId = randomUUID();
  const { code } = await run('issueLoginCode', codeInput, admin, codeId);
  await cold();
  await assert.rejects(run('issueLoginCode', codeInput, admin, codeId), lost);
  const bearer = await signIn({ kind: 'CODE', code });
  await assert.rejects(run('verifySignIn', { proof: { kind: 'CODE', code } }), unauthenticated);
  assert.equal(bearer.resource, employment);
  await run('revokeIdentitySession', { id: bearer.sessionId, expectedVersion: 1 }, bearer);
  await cold();
  assert.equal(await service.writer(bearer, signal), null);
  const operatorGrant = await run('assignOperatorDuty', duty, admin);
  const operatorTarget = { kind: 'ACCOUNT', uid: 'operator' } as const;
  disabled = true;
  const undelivered = await challenge(operatorTarget);
  await assert.rejects(run('verifySignIn', { proof: { ...undelivered, kind: 'OTP' } }), unauthenticated);
  disabled = false;
  const guard = await signIn({ kind: 'OTP', ...await challenge(operatorTarget) });
  assert.equal(guard.shiftId, operatorGrant.shiftId);
  await run('revokeGrant', { id: guard.grantId, expectedVersion: 1 }, admin);
  await cold();
  assert.equal(await service.writer(guard, signal), null);

  // A first scoped assignment cannot silently downgrade an administrator
  // registered in a different campus to OTP-only sign-in.
  await run('assignOperatorDuty', secondary, admin);
  await cold();
  const crosses = await challenge({ kind: 'ACCOUNT', uid: 'admin-other' });
  await assert.rejects(run('verifySignIn', { proof: { kind: 'OTP', ...crosses } }), unauthenticated);
  const dutyOnly = await signIn({ ...crosses, kind: 'ADMIN', password, totp: elsewhereTotp });
  assert.equal(dutyOnly.role, 'guard');
  assert.equal((await service.writer(dutyOnly, signal))?.adminAccount, true);
  assert(!dutyOnly.permissions.includes(domain.operations.assignOperatorDuty.permission));
  const visitorProof = { kind: 'VISITOR', invitationId: 'invite', proof: initialProof } as const;
  const visitor = await signIn(visitorProof);
  const handoffId = randomUUID();
  const transfer = { id: visitor.sessionId, expectedVersion: 1 };
  const handoff = await run('issueVisitorHandoff', transfer, visitor, handoffId);
  await cold();
  await assert.rejects(run('issueVisitorHandoff', transfer, visitor, handoffId), lost);
  await assert.rejects(run('verifySignIn', { proof: visitorProof }), unauthenticated);
  const successor = await signIn({ ...visitorProof, proof: handoff.proof });
  await cold();
  assert.equal(await service.writer(visitor, signal), null);
  assert((await service.writer(successor, signal))?.sessionActive);
  assert.deepEqual(seen, new Set(Object.keys(domain.operations)));

  await withRecords(pool, admin, domain.name, key, async state => {
    assert(!state.map('accounts').has('distant'));
    const accounts = JSON.stringify([...state.map('accounts').values()]);
    assert(!accounts.includes('totpSecret') && !accounts.includes('verifier'));
    // A site administrator has no visibility of the shared factor ledger.
    assert.equal((await state.client.query('SELECT * FROM identity_factor_limits')).rowCount, 0);
    const events = await state.client.query('SELECT envelope FROM outbox_events');
    assert.equal(events.rowCount, 3);
    const out = JSON.stringify(events.rows);
    for (const secret of [password, code, address, initialProof, handoff.proof]) assert(!out.includes(secret));
  });

  // W-04 / W-05. Independent grants for the actual approved employment.
  const owner = { ...site, principal: approved.principal, employmentId: approved.resource,
    startsAt: 0, endsAt: 100000, minimumLevel: 1, version: 1, active: true } as const;
  const outlet = { ...owner, entitlementId: 'outlet-benefit', kind: 'OUTLET', resourceId: 'cafe',
    permissions: [op.getOutletMenu.permission, op.placeFoodOrder.permission, op.getFoodOrder.permission] } as const;
  const tower = { ...owner, entitlementId: 'tower-eligibility', kind: 'TOWER', resourceId: 'tower-west',
    permissions: [op.createVisit.permission, op.listWayfindingLocations.permission, op.createBookingHold.permission] } as const;
  const payer = { ...owner, entitlementId: 'payer-entitlement', kind: 'PAYER', resourceId: 'court-2',
    permissions: [op.createPaymentIntent.permission, op.startPaymentAttempt.permission, op.getPaymentIntent.permission] } as const;
  const progress = { ...owner, entitlementId: 'purchased-order', kind: 'ORDER', resourceId: 'paid-order',
    permissions: [op.getDeliveryProgress.permission] } as const;
  entitlements = [outlet, tower, payer, { ...payer, entitlementId: 'wrong-job', employmentId: 'other-job' },
    { ...outlet, entitlementId: 'wrong-campus', campus: other.campus }];
  const commerceId = randomUUID();
  const primary = await signIn({ kind: 'OTP', ...await challenge({ kind: 'DOMAIN', workEmail: address }) }, commerceId);
  assert.equal(issued.get(commerceId)?.records.length, 4);
  assert(!primary.permissions.includes(op.createBookingHold.permission));
  assert.equal((await service.resourceGrants({ ...primary, resource: 'forged' }, signal)).length, 0);
  const capabilities = await service.resourceGrants(primary, signal);
  assert.equal(capabilities.length, 3);
  for (const record of capabilities) {
    assert.equal(record.employmentId, primary.resource);
    assert.equal(record.parentGrantId, primary.grantId);
    assert.equal(record.authority.sessionId, primary.sessionId);
    assert(!record.authority.permissions.includes(selfPass));
    assert(!record.authority.permissions.includes(domain.operations.getIdentitySession.permission));
  }
  const buyer = capabilities.find(r => r.kind === 'OUTLET')!.authority;
  const host = capabilities.find(r => r.kind === 'TOWER')!.authority;
  const court = capabilities.find(r => r.kind === 'PAYER')!.authority;
  assert.equal(court.resource, 'court-2');
  assert.equal(host.resource, 'tower-west');
  assert.equal((await service.resourceGrants(host, signal)).length, 0);
  await assert.rejects(run('getIdentitySession', {}, buyer), forbidden);
  await cold();
  assert((await service.writer(buyer, signal))?.authority.permissions.includes(op.placeFoodOrder.permission));
  assert.equal(await service.writer({ ...buyer, resource: host.resource }, signal), null);
  assert.equal(await service.writer({ ...buyer, sessionId: approved.sessionId }, signal), null);
  assert.equal((await run('getIdentitySession', {}, primary)).grants.length, 4);

  // The paid order did not exist at sign-in. Only a trusted refresh can issue
  // the new binding. A client selecting an order ID cannot create one.
  entitlements = [outlet, tower, payer, progress];
  assert.equal((await run('getIdentitySession', {}, primary)).grants.length, 4);
  const complete = await service.resourceGrants(primary, signal);
  const order = complete.find(r => r.kind === 'ORDER')!.authority;
  assert.deepEqual(order.permissions, [op.getDeliveryProgress.permission]);
  await cold();
  const listed = await run('getIdentitySession', {}, primary);
  assert(listed.grants.some(entry => entry.grantId === order.grantId && entry.resourceId === progress.resourceId));
  assert.equal((await service.writer(order, signal))?.authority.resource, progress.resourceId);
  entitlements = [outlet, tower, payer, { ...progress, active: false }];
  assert.equal(await service.writer(order, signal), null);
  await cold();
  entitlements = [outlet, tower, payer, progress];
  assert.equal((await service.resourceGrants(primary, signal)).some(r => r.kind === 'ORDER'), false);

  const deny = { id: host.grantId, expectedVersion: host.grantVersion };
  await assert.rejects(run('revokeGrant', { ...deny, expectedVersion: 99 }, admin), { code: 'VERSION_CONFLICT' });
  await run('revokeGrant', deny, admin);
  await cold();
  assert.equal(await service.writer(host, signal), null);
  assert((await service.writer(buyer, signal))?.grantActive);
  assert((await service.writer(primary, signal))?.grantActive);
  assert.equal((await service.resourceGrants(primary, signal)).some(r => r.kind === 'TOWER'), false);
  // Full Employee resource matrix. A recipient, parcel desk, gate, parking
  // facility, campus and employment are distinct scopes even for one person.
  const places = [
    { ...owner, entitlementId: 'employee-services', kind: 'EMPLOYMENT', resourceId: primary.resource,
      permissions: [op.issueCampusCredential.permission, op.createIncident.permission,
        op.getHome.permission, op.listRetailListings.permission, op.listActiveOffers.permission,
        op.registerForEvent.permission, op.cancelEventRegistration.permission, op.getEventOperation.permission,
        op.submitSurveyResponse.permission, op.submitRating.permission, op.getContentOperation.permission] },
    { ...owner, entitlementId: 'my-device', kind: 'RECIPIENT', resourceId: 'recipient-scope',
      permissions: [op.bindNotificationDevice.permission, op.getNotificationBinding.permission,
        op.resolveNotificationHint.permission, op.revokeNotificationDevice.permission] },
    { ...owner, entitlementId: 'driving', kind: 'MOBILITY', resourceId: 'facility-a',
      permissions: [op.getParkingSession.permission, op.requestValetReturn.permission, op.listEvSlots.permission,
        op.reserveEvSlot.permission, op.confirmEvReservation.permission, op.cancelEvReservation.permission,
        op.getMobilityOperation.permission] },
    { ...owner, entitlementId: 'cab-gate', kind: 'GATE', resourceId: 'gate-1',
      permissions: [op.preapproveVehicleVisit.permission, op.revokeVehiclePreapproval.permission,
        op.getVisitorOperationStatus.permission] },
    { ...owner, entitlementId: 'collection', kind: 'DESK', resourceId: 'mailroom',
      permissions: [op.listParcels.permission, op.decideParcelRelease.permission, op.requestParcelPickupCode.permission] },
    { ...owner, entitlementId: 'timetables', kind: 'CAMPUS', resourceId: site.campus,
      permissions: [op.listShuttleTimetables.permission] },
    { ...owner, entitlementId: 'workplace', kind: 'TOWER', resourceId: 'workplace-tower',
      permissions: [op.getIndoorRoute.permission, op.createServiceRequest.permission, op.listWorkplaceItems.permission,
        op.createItemClaim.permission, op.openHelpCase.permission, op.replyToHelpCase.permission,
        op.getWorkplaceOperation.permission] },
  ] as const satisfies readonly EmployeeResourceEntitlement[];
  entitlements = [...entitlements, ...places];
  const assigned = await service.resourceGrants(primary, signal);
  assert.equal(assigned.length, places.length + 2); // buyer and payer remain active
  await cold();
  const all = (await run('getIdentitySession', {}, primary)).grants;
  for (const row of places) {
    const record = assigned.find(r => r.kind === row.kind && r.authority.resource === row.resourceId);
    assert(record && all.some(g => g.grantId === record.authority.grantId && g.version === row.version));
    const current = await service.writer(record.authority, signal);
    assert.deepEqual(current?.authority.permissions, [...row.permissions].sort());
    assert.equal(await service.writer({ ...record.authority, resource: 'forged' }, signal), null);
  }
  await run('offboardEmployee', { id: primary.resource, expectedVersion: 1 }, admin);
  await cold();
  for (const binding of [primary, host, order, ...assigned.map(r => r.authority)]) assert.equal(await service.writer(binding, signal), null);
  assert.deepEqual(await service.resourceGrants(primary, signal), []);
  await guestExercise(pool, restart, key);
}
