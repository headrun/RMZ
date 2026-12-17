import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { operations as op, type Authority, type Input, type Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import { createAuthorizer, createTokenIssuer, type GrantRecord } from '@rmz/auth-rbac';
import { domain as access } from '@rmz/contracts/access-and-safety';
import { createAdminPasswordVerifier, createService, type EmployeeResourceEntitlement, type Options } from '../src/index.ts';

const site = { tenant: 'tenant-a', campus: 'campus-a' };
const scope = { tenantId: site.tenant, campusId: site.campus };
const elsewhere = { ...site, campus: 'campus-b' };
const seed = Buffer.from('12345678901234567890123456789012'); // RFC 6238 public test vector
const password = randomBytes(32).toString('base64url');
const passwordVerifier = await createAdminPasswordVerifier(password);
const signIn = { password, totp: '46119246' };
const firstAdmin = { firstAdminRef: 'nominee', registrationRef: 'approved-registration' };
const duty = { assignmentRef: 'assignment', operatorRef: 'operator', targetRole: 'guard', resourceId: 'gate-2',
  startsAt: '1970-01-01T00:00:00Z', endsAt: '1970-01-01T08:00:00Z' } as const;
const notice = { ...site, purposeId: 'updates', noticeVersion: 2, title: 'News', text: 'Optional updates.' };
const staffGrant = { ...scope, level: 3, resourceId: 'gate-2', role: 'guard', grantId: 'guard-a',
  shiftId: 'shift-a', endsAt: 120000 } as const;
const sample = { employeeNumber: 'SYN-1', name: 'Example One', workEmail: 'one@example.invalid' };
const firstProof = randomBytes(32).toString('base64url');
const signal = new AbortController().signal;
type Name = keyof typeof domain.operations;

function fixture(admin: 'site-admin' | 'tenant-admin' = 'site-admin', extra: Options = {}) {
  let now = 59000;
  let present = true;
  const authenticated: GrantRecord[] = [];
  const deliveries = new Map<string, { uid: string; otp: string; workEmail?: string }>();
  const service = createService({
    accounts: [
      { uid: 'admin', grants: [{ ...scope, level: 3, role: admin, resourceId: site.tenant }], totpSecret: seed, passwordVerifier },
      { uid: 'person', grants: [
        { ...scope, role: 'employee', level: 2, grantId: 'grant-e', resourceId: 'employment' },
        { ...scope, campusId: 'campus-b', role: 'employee', level: 2, grantId: 'grant-b', resourceId: 'elsewhere' },
      ] },
      { uid: 'staff', grants: [staffGrant,
        { ...staffGrant, role: 'parking', resourceId: 'lot-1', shiftId: 'shift-p', grantId: 'parking' }] },
      { uid: 'guest', grants: [{ ...scope, role: 'visitor', level: 1, resourceId: 'guest-member' }] },
    ],
    registrations: [{ ...site, ...firstAdmin, companyDomain: 'example.invalid', verifiedDomainRef: 'domain-proof' }],
    assignments: [{ ...site, ...duty, uid: 'operator-uid', level: 2, permissions: ['access-and-safety.validatePass'] }],
    notices: [notice], privacyDestinations: ['notifications'],
    visitors: [{ ...site, uid: 'guest', invitationId: 'invite', proof: firstProof, expiresAt: 90000 }],
    visitorActive: () => present, onSession: records => authenticated.push(...records),
    sendOtp: ({ challengeId, ...msg }) => { deliveries.set(challengeId, msg); },
    clock: () => now, ...extra,
  });
  const run = async <K extends Name>(operation: K, input: Input<K>, authority?: Authority,
    operationId: string = randomUUID(), context = site) => {
    const value = await service.dispatch({ operation, input, authority, domain: domain.name, ...context, correlationId: 'trace', operationId });
    return value as Output<K>;
  };
  const challenge = async (uid: string, context = site) => {
    const { challengeId } = await run('requestOtp', { target: { kind: 'ACCOUNT', uid } }, undefined, randomUUID(), context);
    const delivery = deliveries.get(challengeId);
    if (!delivery) throw new Error('No challenge');
    return { challengeId, otp: delivery.otp };
  };
  const login = async (uid: string, context = site) => {
    const otp = await challenge(uid, context);
    const { result } = await run('verifySignIn', { proof: uid === 'admin' ? { ...otp, ...signIn, kind: 'ADMIN' } :
      { ...otp, kind: 'OTP' } }, undefined, randomUUID(), context);
    if (result.state !== 'SIGNED_IN') throw new Error('Expected sign-in');
    return authenticated.filter(g => g.authority.sessionId === result.sessionId).map(r => r.authority);
  };
  return { service, run, challenge, login, authenticated, deliveries, advance: (ms: number) => { now += ms; },
    checkout: () => { present = false; } };
}

test('PRD-01,42 · uniform bootstrap, bound OTP, MFA, one winner and no replayed private response', async () => {
  const { run, challenge, authenticated, deliveries } = fixture();
  const unknown = await run('requestOtp', { target: { kind: 'ACCOUNT', uid: 'unknown' } });
  expect(Object.keys(unknown)).toEqual(['challengeId']);
  expect(deliveries.size).toBe(0);
  const otp = await challenge('admin');
  await expect(run('verifySignIn', { proof: { kind: 'OTP', ...otp } })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  await expect(run('verifySignIn', { proof: { kind: 'ADMIN', ...otp, ...signIn, totp: '00000000' } }))
    .rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  const proof = { kind: 'ADMIN', ...otp, ...signIn } as const;
  const op = randomUUID();
  const results = await Promise.allSettled([run('verifySignIn', { proof }, undefined, op), run('verifySignIn', { proof }, undefined, op)]);
  expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
  await expect(run('verifySignIn', { proof }, undefined, op)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
  expect(authenticated).toHaveLength(1);
  expect(authenticated[0]).toMatchObject({ mfaVerified: true, adminAccount: true, level: 3 });
  const next = await challenge('person');
  await expect(run('verifySignIn', { proof: { kind: 'OTP', ...next } }, undefined, randomUUID(), elsewhere))
    .rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  const contenders = await Promise.allSettled([0, 1].map(() => run('verifySignIn', { proof: { kind: 'OTP', ...next } })));
  expect(contenders.filter(r => r.status === 'fulfilled')).toHaveLength(1);
});

test('PRD-02,03 · W-08/W-11 · trusted setup, verified domain and scoped review, no privilege on submission', async () => {
  const { run, login, deliveries, authenticated } = fixture();
  const [admin] = await login('admin');
  await expect(run('registerTenant', firstAdmin, admin, randomUUID(), elsewhere)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(run('registerTenant', { ...firstAdmin, firstAdminRef: 'forged' }, admin)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  const setup = await run('registerTenant', firstAdmin, admin);
  expect(setup).toMatchObject(scope);
  await expect(run('registerTenant', firstAdmin, admin)).rejects.toMatchObject({ code: 'CONFLICT' });
  const restrictions = [{ targetRole: 'employee', permission: domain.operations.listRecentGuests.permission, minimumLevel: 3 }] as const;
  await run('configureCampusAccess', { id: site.tenant, expectedVersion: setup.version, verifiedDomainRef: 'domain-proof', rules: [...restrictions] }, admin);
  for (const [i, decision] of (['APPROVE', 'REJECT'] as const).entries()) {
    const target = { kind: 'DOMAIN', workEmail: 'applicant' + i + '@example.invalid' } as const;
    const { challengeId } = await run('requestOtp', { target });
    const sent = deliveries.get(challengeId);
    expect(sent?.workEmail).toBe(target.workEmail);
    const answer = await run('verifySignIn', { proof: { kind: 'OTP', challengeId, otp: sent!.otp } });
    expect(answer.result.state).toBe('REVIEW');
    const { cases } = await run('listVerificationCases', {}, admin);
    expect(cases).toHaveLength(1);
    const { caseId, evidenceRef, version } = cases[0];
    const input = { id: caseId, evidenceRef, expectedVersion: version, decision };
    const attempts = await Promise.allSettled([run('decideVerification', input, admin), run('decideVerification', input, admin)]);
    expect(attempts.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    if (decision === 'APPROVE') {
      const [employee] = await login(sent!.uid);
      expect(employee.permissions).not.toContain(restrictions[0].permission);
      await expect(run('listRecentGuests', {}, { ...employee, permissions: [restrictions[0].permission] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    } else expect(authenticated.find(r => r.authority.principal === sent?.uid)).toBeUndefined();
  }
  const { challengeId } = await run('requestOtp', { target: { kind: 'DOMAIN', workEmail: 'a@outside.invalid' } });
  expect(deliveries.has(challengeId)).toBe(false);
});

test('W-08 · 4,000 rows, 12 issues, 3,988 distinct invitations, no duplicate confirmation', async () => {
  const { login, run, service, deliveries } = fixture('tenant-admin');
  const [admin] = await login('admin');
  const rows = Array.from({ length: 4000 }, (_, i) => i < 3988 ? {
    employeeNumber: 'SYN-' + i, name: 'Example ' + i, workEmail: 'person' + i + '@example.invalid',
  } : i % 2 ? { ...sample, employeeNumber: 'SYN-0' } : {});
  const input = { batchRef: 'sheet', source: { kind: 'BULK', rows } } as const;
  const batch = await run('importEmployees', input, admin);
  expect(batch).toMatchObject({ issues: 12, ready: 3988, version: 1 });
  await expect(run('importEmployees', input, admin)).rejects.toMatchObject({ code: 'CONFLICT' });
  const id = batch.importId;
  const preview = await run('getEmployeeImport', { id, cursor: '3988' }, admin);
  await expect(run('confirmEmployeeImport', { id, expectedVersion: 1 }, admin)).rejects.toMatchObject({ code: 'CONFLICT' });
  let expectedVersion = 1;
  for (const { rowId } of preview.rows) {
    const result = await run('resolveImportRow', { id, rowId, resolution: { action: 'SKIP' }, expectedVersion }, admin);
    expectedVersion = result.version;
  }
  const attempt = () => run('confirmEmployeeImport', { id, expectedVersion }, admin);
  const results = await Promise.allSettled([attempt(), attempt()]);
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect(results[0]).toMatchObject({ value: { invitationsQueued: 3988, skipped: 12, codesAvailable: 0 } });
  const invited = service.invitations();
  expect(new Set(invited.map(i => i.invitationId)).size).toBe(3988);
  const invitationId = invited[0].invitationId;
  const response = await run('requestOtp', { target: { kind: 'INVITATION', invitationId } });
  expect(deliveries.get(response.challengeId)?.uid).toBe(invited[0].uid);
  const denied = await run('requestOtp', { target: { kind: 'INVITATION', invitationId } }, undefined, randomUUID(), elsewhere);
  expect(deliveries.has(denied.challengeId)).toBe(false);
}, 20000);

test('W-01/W-10 · no contact for codes, stale factors denied, pending legacy tracked separately with one result', async () => {
  const { login, run, service, authenticated } = fixture('tenant-admin');
  const [admin] = await login('admin');
  const input = { batchRef: 'anon', source: { kind: 'CODES', count: 1 } } as const;
  const first = await run('importEmployees', input, admin);
  await run('confirmEmployeeImport', { id: first.importId, expectedVersion: 1 }, admin);
  const { rows } = await run('getEmployeeImport', { id: first.importId }, admin);
  expect(service.invitations()).toHaveLength(0);
  const id = rows[0].employmentId!;
  const issue = { id, expectedVersion: 1 };
  const op = randomUUID();
  const code = await run('issueLoginCode', issue, admin, op);
  await expect(run('issueLoginCode', issue, admin, op)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
  const result = await run('verifySignIn', { proof: { kind: 'CODE', code: code.code } });
  expect(result.result.state).toBe('SIGNED_IN');
  const employee = authenticated.at(-1)!.authority;
  expect(employee.resource).toBe(id);
  const other = await run('issueLoginCode', { id, expectedVersion: 2 }, admin);
  const leave = { id, expectedVersion: 3 };
  const ticket = randomUUID();
  const status = await run('offboardEmployee', leave, admin, ticket);
  expect(status).toMatchObject({ localAccess: 'DENIED', legacyDenial: 'PENDING', inventoryRestoration: 'PENDING' });
  expect(await run('offboardEmployee', leave, admin, ticket)).toEqual(status);
  expect(await run('getIdentityOperation', { id: ticket }, admin)).toMatchObject({ state: 'COMMITTED', resultRef: id });
  await expect(run('offboardEmployee', { ...leave, expectedVersion: 2 }, admin, ticket)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  await expect(run('verifySignIn', { proof: { kind: 'CODE', code: other.code } })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  await expect(run('getIdentitySession', {}, employee)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(await service.writer(employee, signal)).toBeNull();
  expect(service.outbox().map(e => e.type)).toEqual(['identity.grant.revoked', 'identity.employee.offboarded']);
  service.acknowledgeDeparture(site, id, status.version, 'legacyDenial', 'proof');
  const recovered = await run('getEmployeeDeparture', { id }, admin);
  expect(recovered).toMatchObject({ legacyDenial: 'VERIFIED', cancellations: 'PENDING' });
  expect(JSON.stringify([service.outbox(), service.readAudit()])).not.toContain(code.code);
});

test('PRD-42 · shift, role and resource binding on every read including other devices', async () => {
  const { login, run, service, advance } = fixture();
  const [admin] = await login('admin');
  const [guard, parking] = await login('staff');
  const [, second] = await login('staff');
  const assigned = await run('assignOperatorDuty', duty, admin);
  expect(assigned.resourceId).toBe('gate-2');
  const [newGuard] = await login('operator-uid');
  expect(newGuard.permissions).toContain('access-and-safety.validatePass');
  await expect(run('assignOperatorDuty', duty, admin)).rejects.toMatchObject({ code: 'CONFLICT' });
  for (const override of [{ resource: 'gate-3' }, { role: 'parking' }, { shiftId: 'another' }, { principal: 'other' },
    { grantId: 'other' }, { grantVersion: 2 }, { sessionId: 'bad' }, { tenant: 'other' }, { campus: 'other' }]) {
    expect(await service.writer({ ...guard, ...override }, signal)).toBeNull();
  }
  const stop = { id: parking.grantId, expectedVersion: 1 };
  await expect(run('revokeGrant', stop, { ...guard, permissions: [domain.operations.revokeGrant.permission] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await run('revokeGrant', stop, admin);
  for (const operator of [parking, second]) expect(await service.writer(operator, signal)).toBeNull();
  expect((await service.writer(guard, signal))?.grantActive).toBe(true);
  expect((await run('getIdentitySession', {}, guard)).grants.map(g => g.role)).toEqual(['guard']);
  advance(61000);
  expect(await service.writer(guard, signal)).toBeNull();
  expect(await service.writer(newGuard, signal)).not.toBeNull();
  const revoked = await run('revokeIdentitySession', { id: newGuard.sessionId, expectedVersion: 1 }, newGuard);
  expect(revoked.bindings).toBe('PENDING');
  await expect(run('getIdentitySession', {}, newGuard)).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('PRD-04 · W-01 · independent choices and privacy acknowledgements, scoped result recovery', async () => {
  const { login, run, service } = fixture();
  const [alice] = await login('person');
  const [other] = await login('person', elsewhere);
  expect((await run('getConsentChoices', {}, alice)).choices[0].decision).toBe('UNANSWERED');
  const input = { id: 'updates', expectedVersion: 0, noticeVersion: 2, decision: 'ACCEPTED' } as const;
  const op = randomUUID();
  const accepted = await run('setConsentChoice', input, alice, op);
  expect(await run('setConsentChoice', input, alice, op)).toEqual(accepted);
  const withdraw = { ...input, expectedVersion: 1, decision: 'WITHDRAWN' } as const;
  const results = await Promise.allSettled([0, 1].map(() => run('setConsentChoice', withdraw, alice)));
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect((await run('getConsentChoices', {}, alice)).choices[0].decision).toBe('WITHDRAWN');
  const privacy = await run('requestIdentityPrivacy', { request: { kind: 'ERASURE' } }, alice);
  const id = privacy.requestId;
  for (const destination of ['identity-and-tenancy', 'notifications']) {
    service.acknowledgePrivacy(site, alice.principal, id, destination, 'ack-' + destination);
  }
  expect((await run('getIdentityPrivacy', { id }, alice)).state).toBe('COMPLETED');
  await expect(run('getIdentityPrivacy', { id }, other, randomUUID(), elsewhere)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(await run('getIdentityOperation', { id: op }, other, randomUUID(), elsewhere)).toMatchObject({ state: 'MISSING' });
  await run('revokeIdentitySession', { id: alice.sessionId, expectedVersion: 1 }, alice);
  await expect(run('setConsentChoice', input, alice, op)).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('PRD-04 · a revised notice requires a fresh decision before it can be withdrawn', async () => {
  const notices = [{ ...notice }];
  const { login, run } = fixture('site-admin', { notices });
  const [employee] = await login('person');
  const accepted = await run('setConsentChoice', {
    id: notice.purposeId, noticeVersion: notice.noticeVersion, expectedVersion: 0, decision: 'ACCEPTED',
  }, employee);
  notices[0] = { ...notice, noticeVersion: notice.noticeVersion + 1, text: 'Revised optional updates.' };
  const [current] = (await run('getConsentChoices', {}, employee)).choices;
  expect(current).toMatchObject({ decision: 'UNANSWERED', version: accepted.version, noticeVersion: 3 });
  expect(current.recordedAt).toBeUndefined();
  const action = { id: current.purposeId, noticeVersion: current.noticeVersion, expectedVersion: current.version };
  await expect(run('setConsentChoice', { ...action, decision: 'WITHDRAWN' }, employee))
    .rejects.toMatchObject({ code: 'CONFLICT' });
  const renewed = await run('setConsentChoice', { ...action, decision: 'ACCEPTED' }, employee);
  expect(await run('setConsentChoice', {
    ...action, expectedVersion: renewed.version, decision: 'WITHDRAWN',
  }, employee)).toMatchObject({ decision: 'WITHDRAWN', version: 3, noticeVersion: 3 });
});

test('W-01 · a scoped access review has one open case and never changes a pass or grants', async () => {
  const { login, run, service } = fixture();
  const [admin] = await login('admin');
  const [employee] = await login('person');
  const [other] = await login('person', elsewhere);
  const [staff] = await login('staff');
  const permission = op.requestAccessReview.permission;
  const before = await service.writer(employee, signal);
  expect(await run('getMyAccessReview', {}, employee)).toEqual({});
  await expect(run('requestAccessReview', {}, { ...staff, permissions: [permission] }))
    .rejects.toMatchObject({ code: 'FORBIDDEN' });
  for (const decision of ['REJECT', 'APPROVE'] as const) {
    const id = randomUUID();
    const pending = await run('requestAccessReview', {}, employee, id);
    expect(pending.state).toBe('PENDING');
    expect(await run('requestAccessReview', {}, employee, id)).toEqual(pending);
    await expect(run('requestAccessReview', {}, employee)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await run('getMyAccessReview', {}, other, randomUUID(), elsewhere)).toEqual({});
    expect(await run('getIdentityOperation', { id }, employee)).toMatchObject({
      state: 'COMMITTED', resultRef: pending.caseId, version: 1,
    });
    const { cases } = await run('listVerificationCases', {}, admin);
    expect(cases).toHaveLength(1);
    const [review] = cases;
    expect(review.reason).toBe('LEVEL');
    expect(Object.keys(review).sort()).toEqual(['caseId', 'evidenceRef', 'reason', 'requestedAt', 'version']);
    const input = { id: pending.caseId, expectedVersion: 1, evidenceRef: review.evidenceRef, decision };
    await expect(run('decideVerification', { ...input, evidenceRef: 'unverified' }, admin))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(run('decideVerification', input, { ...employee, permissions: admin.permissions }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    const contenders = await Promise.allSettled([0, 1].map(() => run('decideVerification', input, admin)));
    expect(contenders.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await run('listVerificationCases', {}, admin)).toEqual({ cases: [] });
    expect(await run('getMyAccessReview', {}, employee)).toEqual({ review: {
      ...pending, version: 2, state: decision === 'APPROVE' ? 'APPROVED' : 'REJECTED', decidedAt: new Date(59000).toISOString(),
    } });
    expect(await service.writer(employee, signal)).toEqual(before);
  }
});

test('W-03/04/06/07 · masked guest resolution, single-use handoff, fail closed after checkout', async () => {
  const { login, run, checkout, authenticated, service } = fixture();
  const [host] = await login('person');
  const contacts = [{ rowRef: 'a', email: 'guest@example.invalid' }, { rowRef: 'b', email: 'guest@example.invalid' },
    { rowRef: 'c', phone: '+12025550101' }];
  const resolved = await run('resolveGuestContacts', { contacts }, host);
  expect(resolved.rows[1]).toMatchObject({ issue: 'DUPLICATE' });
  expect((await run('resolveGuestContacts', { contacts }, host)).rows).toEqual(resolved.rows);
  const recent = await run('listRecentGuests', {}, host);
  expect(recent.guests).toHaveLength(2);
  expect(JSON.stringify(recent)).not.toContain('@example.invalid');
  const initial = { proof: { kind: 'VISITOR', invitationId: 'invite', proof: firstProof } } as const;
  await run('verifySignIn', initial);
  const guest = authenticated.at(-1)!.authority;
  expect((await run('getConsentChoices', {}, guest)).choices).toHaveLength(1);
  const handoff = await run('issueVisitorHandoff', { id: guest.sessionId, expectedVersion: 1 }, guest);
  const transfer = { proof: { kind: 'VISITOR', invitationId: handoff.invitationId, proof: handoff.proof } } as const;
  await run('verifySignIn', transfer);
  const successor = authenticated.at(-1)!.authority;
  expect(successor.sessionId).not.toBe(guest.sessionId);
  expect(service.lookup(guest)).toBeNull();
  expect(service.lookup(successor)?.sessionActive).toBe(true);
  await expect(run('getIdentitySession', {}, guest)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(run('verifySignIn', transfer)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  checkout();
  await expect(run('getIdentitySession', {}, successor)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(run('verifySignIn', initial)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
});

test('W-08 · single entry and corrected sheet converge across domain and invitation lookup', async () => {
  const { login, run, service, deliveries } = fixture();
  const [admin] = await login('admin');
  await run('registerTenant', firstAdmin, admin);
  await run('configureCampusAccess', { id: site.tenant, expectedVersion: 1, verifiedDomainRef: 'domain-proof',
    rules: [{ targetRole: 'employee', permission: domain.operations.getIdentitySession.permission, minimumLevel: 1 }] }, admin);
  const { importId } = await run('importEmployees', { batchRef: 'single', source: { kind: 'INDIVIDUAL', employee: sample } }, admin);
  await run('confirmEmployeeImport', { id: importId, expectedVersion: 1 }, admin);
  const { challengeId } = await run('requestOtp', { target: { kind: 'DOMAIN', workEmail: sample.workEmail } });
  expect(deliveries.get(challengeId)?.uid).toBe(service.invitations()[0].uid);
  const duplicate = await run('importEmployees', { batchRef: 'bulk-b', source: { kind: 'BULK', rows: [sample] } }, admin);
  expect(duplicate.issues).toBe(1);
  const id = duplicate.importId;
  const [{ rowId }] = (await run('getEmployeeImport', { id }, admin)).rows;
  const correction = { ...sample, employeeNumber: 'SYN-2', workEmail: 'other@example.invalid' };
  const result = await run('resolveImportRow', { id, rowId, expectedVersion: 1,
    resolution: { action: 'CORRECT', employee: correction } }, admin);
  expect(result).toMatchObject({ issues: 0, ready: 1 });
  await run('confirmEmployeeImport', { id, expectedVersion: result.version }, admin);
  expect(new Set(service.invitations().map(i => i.uid)).size).toBe(2);
});

test('W-10 · authority per employment, proof expiry and prior grant removal', async () => {
  const { login, run, service, advance } = fixture('tenant-admin');
  const [admin] = await login('admin');
  const [employee] = await login('person');
  const [independent] = await login('person', elsewhere);
  const id = employee.resource;
  const rejected = randomUUID();
  await expect(run('issueLoginCode', { id, expectedVersion: 1 }, admin, rejected)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect((await run('getIdentityOperation', { id: rejected }, admin)).state).toBe('REJECTED');
  await expect(run('revokeGrant', { id: 'guard-a', expectedVersion: 1 }, admin)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await run('offboardEmployee', { id, expectedVersion: 1 }, admin);
  expect(await service.writer(employee, signal)).toBeNull();
  expect((await service.writer(independent, signal))?.grantActive).toBe(true);
  expect(await service.writer(independent, AbortSignal.abort())).toBeNull();
  advance(15 * 60 * 1000);
  expect(await service.writer(independent, signal)).toBeNull();
});

test('No effective session after delivery failure, missing guest adapter, or transport callback failure', async () => {
  let otp = '';
  const failed = fixture('site-admin', { sendOtp: m => { otp = m.otp; throw new Error('private'); }, visitorActive: undefined });
  const { challengeId } = await failed.run('requestOtp', { target: { kind: 'ACCOUNT', uid: 'person' } });
  await expect(failed.run('verifySignIn', { proof: { kind: 'OTP', otp, challengeId } })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  await expect(failed.run('verifySignIn', { proof: { kind: 'VISITOR', invitationId: 'invite', proof: firstProof } }))
    .rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  let issued: Authority | undefined;
  const other = fixture('site-admin', { onSession: records => { issued = records[0].authority; throw new Error('lost'); } });
  await expect(other.login('person')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  expect(await other.service.writer(issued!, signal)).toBeNull();
});

test('W-10 · leaving employees lose old address, invitation, challenge and work session while a duty survives', async () => {
  const assignments: NonNullable<Options['assignments']> = [];
  const { run, login, service, deliveries, authenticated } = fixture('site-admin', { assignments });
  const [admin] = await login('admin');
  await run('registerTenant', firstAdmin, admin);
  await run('configureCampusAccess', { id: site.tenant, expectedVersion: 1, verifiedDomainRef: 'domain-proof',
    rules: [{ targetRole: 'employee', permission: domain.operations.getIdentitySession.permission, minimumLevel: 1 }] }, admin);
  const { importId } = await run('importEmployees', { batchRef: 'roster', source: { kind: 'INDIVIDUAL', employee: sample } }, admin);
  await run('confirmEmployeeImport', { id: importId, expectedVersion: 1 }, admin);
  const [{ invitationId, uid }] = service.invitations();
  assignments.push({ ...site, ...duty, uid, level: 2, permissions: [] });
  await run('assignOperatorDuty', duty, admin);
  const invite = { kind: 'INVITATION', invitationId } as const;
  const domainAddress = { kind: 'DOMAIN', workEmail: sample.workEmail } as const;
  const { challengeId } = await run('requestOtp', { target: invite });
  const otp = deliveries.get(challengeId)!.otp;
  const result = await run('verifySignIn', { proof: { kind: 'OTP', challengeId, otp } });
  if (result.result.state !== 'SIGNED_IN') throw new Error('Expected scoped employee session');
  const employee = authenticated.at(-1)!.authority;
  expect(employee.role).toBe('employee');
  expect((await run('getIdentitySession', {}, employee)).grants.map(g => g.role)).toEqual(['employee']);
  const pending = await run('requestOtp', { target: domainAddress });
  const oldOtp = deliveries.get(pending.challengeId)!;
  expect(oldOtp.workEmail).toBe(sample.workEmail);
  await run('offboardEmployee', { id: employee.resource, expectedVersion: 1 }, admin);
  expect(service.invitations()).toEqual([]);
  expect(service.lookup(employee)).toBeNull();
  await expect(run('verifySignIn', { proof: { kind: 'OTP', ...pending, otp: oldOtp.otp } }))
    .rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  for (const target of [invite, domainAddress]) {
    const response = await run('requestOtp', { target });
    expect(deliveries.has(response.challengeId)).toBe(false);
  }
  const [guard] = await login(uid);
  expect(guard.role).toBe('guard');
  expect([...deliveries.values()].at(-1)?.workEmail).toBeUndefined();
  expect(service.lookup(guard)?.grantActive).toBe(true);
});

test('W-01 · OTP and code imports can authorise their own campus pass only through the scoped policy', async () => {
  const pass = access.operations.issueCampusCredential.permission;
  const { service, login, run, deliveries, authenticated } = fixture('tenant-admin', {
    employeeGrantPolicy: [{ ...site, minimumLevel: 1, permissions: [pass] }],
  });
  const [admin] = await login('admin');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const window = { kid: 'test', notBeforeMs: 0, signUntilMs: 180000, verifyUntilMs: 240000 };
  const realm = { issuer: 's01-test', audience: 'edge-test', now: () => 59000 };
  const issue = createTokenIssuer({ ...realm, key: { ...window, privateKey } });
  const authorize = createAuthorizer({ ...realm, keys: [{ ...window, publicKey }], writer: service.writer });
  for (const source of [{ kind: 'INDIVIDUAL', employee: sample }, { kind: 'CODES', count: 1 }] as const) {
    const { importId } = await run('importEmployees', { batchRef: source.kind, source }, admin);
    await run('confirmEmployeeImport', { id: importId, expectedVersion: 1 }, admin);
    const [{ employmentId }] = (await run('getEmployeeImport', { id: importId }, admin)).rows;
    if (source.kind === 'CODES') {
      const { code } = await run('issueLoginCode', { id: employmentId!, expectedVersion: 1 }, admin);
      await run('verifySignIn', { proof: { kind: 'CODE', code } });
    } else {
      const [{ invitationId }] = service.invitations();
      const { challengeId } = await run('requestOtp', { target: { kind: 'INVITATION', invitationId } });
      const otp = deliveries.get(challengeId)!.otp;
      await run('verifySignIn', { proof: { kind: 'OTP', challengeId, otp } });
    }
    const record = authenticated.at(-1)!;
    expect(record.authority.principal).not.toBe(employmentId);
    const token = issue(record);
    const request = { ...site, resource: employmentId, permission: pass, role: 'employee' };
    await expect(authorize(token, request)).resolves.toMatchObject({ resource: employmentId, role: 'employee' });
    for (const override of [{ campus: 'campus-b' }, { tenant: 'tenant-b' }, { resource: 'employment' },
      { permission: domain.operations.importEmployees.permission }, { permission: access.operations.validateCampusPass.permission },
      { permission: access.operations.listMyCampusEntries.permission }]) {
      await expect(authorize(token, { ...request, ...override })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await run('revokeGrant', { id: record.authority.grantId, expectedVersion: 1 }, admin);
    await expect(authorize(token, request)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
});

test('Employee grant policy cannot elevate an operator or leak to another campus or verification level', async () => {
  const invalid = { ...site, minimumLevel: 1, permissions: [access.operations.validateCampusPass.permission] };
  expect(() => fixture('tenant-admin', { employeeGrantPolicy: [invalid] } as unknown as Options)).toThrow('INVALID_INPUT');
  const pass = access.operations.issueCampusCredential.permission;
  const { login, run, authenticated } = fixture('tenant-admin', {
    employeeGrantPolicy: [{ ...site, minimumLevel: 2, permissions: [pass] }, { ...elsewhere, minimumLevel: 1, permissions: [pass] }],
  });
  const [admin] = await login('admin');
  const { importId } = await run('importEmployees', { batchRef: 'codes', source: { kind: 'CODES', count: 1 } }, admin);
  await run('confirmEmployeeImport', { id: importId, expectedVersion: 1 }, admin);
  const [{ employmentId }] = (await run('getEmployeeImport', { id: importId }, admin)).rows;
  const { code } = await run('issueLoginCode', { id: employmentId!, expectedVersion: 1 }, admin);
  await run('verifySignIn', { proof: { kind: 'CODE', code } });
  expect(authenticated.at(-1)?.authority.permissions).not.toContain(pass);
});

const eligibility = { ...site, principal: 'person', employmentId: 'employment', entitlementId: 'employee-outlet',
  resourceId: 'outlet-1', kind: 'OUTLET', startsAt: 10000, endsAt: 80000, active: true, version: 1,
  minimumLevel: 2, permissions: [op.getOutletMenu.permission, op.placeFoodOrder.permission] } as const;

test('W-04/W-05 · a malformed or unverified resource feed grants no power and cannot disable primary access', async () => {
  let failures = false;
  let rows: readonly EmployeeResourceEntitlement[] = [];
  const { service, login, run } = fixture('site-admin', { employeeResources: () => {
    if (failures) throw new Error('feed unavailable');
    return rows;
  } });
  const [primary] = await login('person');
  const invalid = [
    { principal: 'another' }, { employmentId: 'different' }, { tenant: 'other' }, { campus: 'elsewhere' },
    { permissions: [op.createRefund.permission] }, { permissions: [op.setBookingSlotAvailability.permission] },
    { permissions: [op.getOutletStock.permission] }, { permissions: [op.redeemFoodPickup.permission] },
    { permissions: [op.placeFoodOrder.permission, op.getOutletStock.permission] },
    { permissions: [op.revokeGrant.permission] }, { permissions: [op.issueCampusCredential.permission] },
    { permissions: [op.getDeliveryProgress.permission] }, { permissions: [op.getPaymentIntent.permission] },
    { kind: 'OWNER' }, { resourceId: site.campus }, { resourceId: site.tenant }, { resourceId: 'identity-vault' },
    { minimumLevel: 3 }, { active: false }, { startsAt: 60000 }, { endsAt: 59000 }, { endsAt: NaN },
    { version: 0 }, { version: 0.1 }, { entitlementId: 'untrustworthy id' }, { permissions: [] },
  ];
  for (const changes of invalid) {
    rows = [{ ...eligibility, ...changes }] as unknown as EmployeeResourceEntitlement[];
    expect(await service.resourceGrants(primary, signal)).toEqual([]);
  }
  rows = [eligibility, { ...eligibility, resourceId: 'outlet-2' }];
  expect(await service.resourceGrants(primary, signal)).toEqual([]);
  failures = true;
  expect(await service.resourceGrants(primary, signal)).toEqual([]);
  expect((await run('getIdentitySession', {}, primary)).grants.map(row => row.resourceId)).toEqual(['employment']);
});

test('W-05 · resource bindings require a fresh trusted issue, the current employment version and a live session', async () => {
  let active: EmployeeResourceEntitlement = eligibility;
  const { service, login, run, advance } = fixture('site-admin', { employeeResources: () => [active] });
  const [primary, original] = await login('person');
  expect(original.permissions).toEqual([...eligibility.permissions].sort());
  expect(original.grantId).not.toBe(primary.grantId);
  expect(primary.permissions).not.toContain(op.placeFoodOrder.permission);
  const [remote] = await login('person', elsewhere);
  expect(await service.resourceGrants(remote, signal)).toEqual([]);
  expect(await service.resourceGrants(primary, AbortSignal.abort())).toEqual([]);
  expect(await service.resourceGrants(original, signal)).toEqual([]);
  expect(await service.writer({ ...original, grantVersion: 2 }, signal)).toBeNull();
  active = { ...eligibility, permissions: [op.listMyFoodOrders.permission] };
  expect(await service.writer(original, signal)).toBeNull();
  expect(await service.resourceGrants(primary, signal)).toEqual([]);
  active = { ...active, version: 2 };
  expect(await service.writer(original, signal)).toBeNull();
  const [updated] = await service.resourceGrants(primary, signal);
  expect(updated).toMatchObject({ employmentId: primary.resource, parentGrantId: primary.grantId, kind: 'OUTLET',
    authority: { grantId: original.grantId, grantVersion: 2, permissions: [op.listMyFoodOrders.permission] } });
  const page = await run('getIdentitySession', { cursor: '1', limit: 1 }, primary);
  expect(page.grants[0]).toMatchObject({ grantId: original.grantId, version: 2, resourceId: 'outlet-1' });
  active = eligibility;
  expect(await service.writer(original, signal)).toBeNull();
  active = { ...eligibility, version: 2, permissions: [op.listMyFoodOrders.permission] };
  expect((await service.writer(updated.authority, signal))?.grantActive).toBe(true);
  advance(21000);
  expect(await service.writer(updated.authority, signal)).toBeNull();
  expect(await service.resourceGrants(primary, signal)).toEqual([]);
  expect((await service.writer(primary, signal))?.grantActive).toBe(true);
  active = { ...eligibility, version: 3, endsAt: 200000 };
  const [renewed] = await service.resourceGrants(primary, signal);
  await run('revokeIdentitySession', { id: primary.sessionId, expectedVersion: 1 }, primary);
  expect(await service.writer(renewed.authority, signal)).toBeNull();
  expect(await service.resourceGrants(primary, signal)).toEqual([]);
});

test('E04–30 · specialist resources admit only explicit recipient, employment, area and campus actions', async () => {
  let rows: readonly EmployeeResourceEntitlement[] = [];
  const { service, login } = fixture('site-admin', { employeeResources: () => rows });
  const [primary] = await login('person');
  const invalid = [
    ['EMPLOYMENT', 'other-job', op.listCampusEvents.permission],
    ['EMPLOYMENT', 'employment', op.revokeGrant.permission],
    ['EMPLOYMENT', 'employment', op.setBookingSlotAvailability.permission],
    ['DESK', 'desk', op.receiveParcelDraft.permission],
    ['GATE', 'gate', op.decideParcelRelease.permission],
    ['MOBILITY', 'facility', op.assignParkingBay.permission],
    ['CAMPUS', 'campus-other', op.listShuttleTimetables.permission],
    ['CAMPUS', site.campus, op.createServiceRequest.permission],
    ['TOWER', 'area', op.listShuttleTimetables.permission],
    ['TOWER', 'area', op.assignServiceRequest.permission],
    ['RECIPIENT', 'mine', op.queueNotification.permission],
    ['PAYER', 'my-court', op.createRefund.permission],
    ['ORDER', 'mine', op.getFoodPickupCode.permission],
  ];
  for (const [kind, resourceId, permission] of invalid) {
    rows = [{ ...eligibility, kind, resourceId, permissions: [permission] }] as unknown as EmployeeResourceEntitlement[];
    expect(await service.resourceGrants(primary, signal)).toEqual([]);
  }
  rows = [{ ...eligibility, kind: 'TOWER', resourceId: 'assigned-tower',
    permissions: [op.createVisit.permission, op.bindNotificationDevice.permission] }];
  const [host] = await service.resourceGrants(primary, signal);
  expect(host.authority.permissions).toEqual([op.bindNotificationDevice.permission, op.createVisit.permission]);
  rows = [{ ...rows[0], active: false }];
  expect(await service.writer(host.authority, signal)).toBeNull();
  rows = [{ ...rows[0], active: true }];
  expect(await service.resourceGrants(primary, signal)).toEqual([]);
  rows = [{ ...rows[0], version: 2 }];
  const [restored] = await service.resourceGrants(primary, signal);
  expect(restored.authority.grantVersion).toBe(2);
  expect(await service.writer(host.authority, signal)).toBeNull();
  expect((await service.writer(restored.authority, signal))?.grantActive).toBe(true);
});

test('only mailbox proof holds a domain review against roster confirmation, and pre-import OTPs cannot sign in', async () => {
  for (const state of ['failed', 'expired', 'delivered', 'verified'] as const) {
    const { run, login, deliveries, advance } = fixture('site-admin', {
      sendOtp({ challengeId, ...message }) {
        deliveries.set(challengeId, message);
        if (state === 'failed' && message.workEmail) throw new Error('Delivery failed');
      },
    });
    const [admin] = await login('admin');
    await run('registerTenant', firstAdmin, admin);
    await run('configureCampusAccess', { id: site.tenant, expectedVersion: 1, verifiedDomainRef: 'domain-proof',
      rules: [{ targetRole: 'employee', permission: domain.operations.getIdentitySession.permission, minimumLevel: 1 }] }, admin);
    const target = { kind: 'DOMAIN', workEmail: sample.workEmail } as const;
    const { challengeId } = await run('requestOtp', { target });
    const otp = deliveries.get(challengeId)?.otp ?? '000000';
    const proof = { kind: 'OTP', challengeId, otp } as const;
    if (state === 'expired') advance(300_000);
    const source = { kind: 'INDIVIDUAL', employee: sample } as const;
    const preview = await run('importEmployees', { batchRef: 'roster', source }, admin);
    expect(preview.ready).toBe(1);
    const confirm = () => run('confirmEmployeeImport', { id: preview.importId, expectedVersion: preview.version }, admin);
    if (state === 'verified') {
      expect((await run('verifySignIn', { proof })).result.state).toBe('REVIEW');
      await expect(confirm()).rejects.toMatchObject({ code: 'CONFLICT' });
      const second = await run('importEmployees', { batchRef: 'retry', source }, admin);
      expect(second.issues).toBe(1);
      expect((await run('listVerificationCases', {}, admin)).cases).toHaveLength(1);
      continue;
    }
    expect((await confirm()).state).toBe('COMMITTED');
    await expect(run('verifySignIn', { proof })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect((await run('listVerificationCases', {}, admin)).cases).toHaveLength(0);
  }
});
