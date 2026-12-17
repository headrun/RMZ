import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { createAdminPasswordVerifier, createIdentityService } from './index.mjs';

const scope = { tenantId: 'tenant-a', campusId: 'mumbai' };
const employee = { ...scope, uid: 'person-1' };
const grant = (role, level = 3, extra) => ({ ...scope, role, level, ...extra });
const denied = /Access denied/;
const minute = 60_000;
// RFC 6238 Appendix B public test vector, not an enrolment credential.
const vector = { time: 59_000, totp: '46119246', seed: Buffer.from('12345678901234567890123456789012') };
const password = randomBytes(32).toString('base64url');
const passwordVerifier = await createAdminPasswordVerifier(password);

function fixture({ admin = 'site-admin', send, issuer, extra = [] } = {}) {
  let now = vector.time;
  const messages = [];
  const accounts = [
    { uid: 'manager', grants: [grant(admin)], totpSecret: vector.seed, passwordVerifier },
    { uid: employee.uid, grants: [grant('employee', 2)] },
    { uid: 'staff', grants: [grant('guard'), grant('parking', 1, { endsAt: now + minute })] },
    { uid: 'desk', grants: [grant('reception', 1)] },
    { uid: 'elsewhere', grants: [grant('employee', 3, { tenantId: 'tenant-b' })] },
    ...extra,
  ];
  const api = createIdentityService({
    accounts, clock: () => now, createCustomToken: issuer,
    sendOtp: async msg => { messages.push(msg); await send?.(msg); },
  });
  async function challenge(uid) {
    const request = await api.requestOtp(uid);
    assert.deepEqual(Object.keys(request), ['challengeId']);
    const message = messages.find(m => m.challengeId === request.challengeId);
    assert.equal(message.uid, uid);
    assert.match(message.otp, /^\d{6}$/);
    assert.equal(message.expiresAt, now + 5 * minute);
    return message;
  }
  async function login(uid) {
    const input = await challenge(uid);
    if (uid === 'manager') return (await api.signInAdmin({ ...input, password, totp: vector.totp })).sessionToken;
    return api.signInWithOtp(input).sessionToken;
  }
  return { api, accounts, messages, challenge, login, advance: ms => { now += ms; } };
}

test('a private login code and an OTP resolve to the same opaque UID without contact fields', async () => {
  const { api, login, challenge } = fixture({ admin: 'tenant-admin' });
  const manager = await login('manager');
  const { code, expiresAt } = api.issueLoginCode(manager, employee);
  assert.match(code, /^[\w-]{43}$/);
  assert.equal(expiresAt, vector.time + 10 * minute);
  const a = api.signInWithCode({ code, role: 'site-admin', uid: 'manager' });
  const b = api.signInWithOtp({ ...await challenge(employee.uid), uid: 'elsewhere', level: 3 });
  assert.equal(a.uid, employee.uid);
  assert.equal(a.uid, b.uid);
  assert.notEqual(a.sessionToken, b.sessionToken);
  for (const { sessionToken } of [a, b]) {
    assert.deepEqual(api.authorize(sessionToken, grant('employee')), { ...employee, role: 'employee', level: 2 });
    assert.throws(() => api.authorize(sessionToken, grant('site-admin')), denied);
    assert.throws(() => api.issueLoginCode(sessionToken, employee), denied);
  }
  assert.throws(() => api.signInWithCode({ code }), denied);
  assert.throws(() => api.signInWithCode({ code: a.sessionToken }), denied);
  assert.throws(() => api.authorize(code, grant('employee')), denied);
});

test('new codes replace prior ones and expire at the exact boundary', async () => {
  const { api, login, advance } = fixture();
  const manager = await login('manager');
  const old = api.issueLoginCode(manager, employee);
  const fresh = api.issueLoginCode(manager, employee);
  assert.notEqual(old.code, fresh.code);
  assert.throws(() => api.signInWithCode(old), denied);
  advance(10 * minute);
  assert.throws(() => api.signInWithCode(fresh), denied);
});

test('admin login and token issuance require the password, OTP and a fresh TOTP', async () => {
  const issued = [];
  const { api, challenge, advance } = fixture({ issuer: (...args) => { issued.push(args); return 'synthetic'; } });
  const first = await challenge('manager');
  const input = { ...first, totp: vector.totp, password };
  assert.throws(() => api.signInWithOtp(input), denied);
  await assert.rejects(api.signInAdmin({ ...input, password: undefined }), denied);
  await assert.rejects(api.signInAdmin({ ...input, password: randomBytes(32).toString('hex') }), denied);
  await assert.rejects(api.signInAdmin({ ...input, totp: '00000000' }), denied);
  await assert.rejects(api.issueFirebaseToken(first.challengeId), denied);
  assert.deepEqual(issued, []);
  const { sessionToken: manager } = await api.signInAdmin(input);
  assert.equal(await api.issueFirebaseToken(manager), 'synthetic');
  assert.deepEqual(issued, [['manager']]);
  const log = JSON.stringify(api.readAudit(manager, scope));
  for (const secret of [password, passwordVerifier.digest.toString('hex'), first.otp, manager]) {
    assert.ok(!log.includes(secret));
  }
  const second = await challenge('manager');
  await assert.rejects(api.signInAdmin({ ...second, totp: vector.totp, password }), denied);
  assert.throws(() => api.issueLoginCode(manager, { ...scope, uid: 'manager' }), denied);
  assert.throws(() => api.issueLoginCode(manager, { ...scope, uid: 'staff' }), denied);
  advance(30_000);
  await assert.rejects(api.signInAdmin({ ...second, totp: vector.totp, password }), denied);
});

test('knowledge-factor enrolment uses fresh salts, fixed-size verifiers and no truncation', async () => {
  const second = await createAdminPasswordVerifier(password);
  assert.equal(second.salt.length, 32);
  assert.equal(second.digest.length, 32);
  assert.ok(!passwordVerifier.salt.equals(second.salt));
  assert.ok(!passwordVerifier.digest.equals(second.digest));
  for (const invalid of [null, password.slice(0, 14), password.repeat(4), password + '\ud800']) {
    await assert.rejects(createAdminPasswordVerifier(invalid), denied);
  }
});

test('admin retries remain limited across password failures and new OTPs', async () => {
  const { api, challenge, messages } = fixture({ admin: 'tenant-admin' });
  const first = await challenge('manager');
  await assert.rejects(api.signInAdmin({ ...first, password, totp: vector.totp, otp: '' }), denied);
  for (let i = 0; i < 3; i++) await assert.rejects(api.signInAdmin({ ...first, totp: vector.totp }), denied);
  const second = await challenge('manager');
  await assert.rejects(api.signInAdmin({ ...second, totp: vector.totp, password: password + 'x' }), denied);
  await assert.rejects(api.signInAdmin({ ...second, totp: vector.totp, password }), denied);
  await api.requestOtp('manager');
  assert.equal(messages.length, 2);
});

test('a concurrent, superseded or expired admin challenge cannot complete during password verification', async () => {
  const { api, challenge, advance } = fixture();
  const first = { ...await challenge('manager'), password, totp: vector.totp };
  const checking = api.signInAdmin(first);
  await assert.rejects(api.signInAdmin(first), denied);
  const second = { ...await challenge('manager'), password, totp: vector.totp };
  await assert.rejects(checking, denied);
  const late = api.signInAdmin(second);
  advance(5 * minute);
  await assert.rejects(late, denied);
});

test('two pending password checks bound memory without blocking an employee session', async () => {
  const extra = [];
  for (const uid of ['extra-a', 'extra-b']) {
    extra.push({
      uid, grants: [grant('site-admin')], totpSecret: randomBytes(32),
      passwordVerifier: await createAdminPasswordVerifier(randomBytes(32).toString('base64url')),
    });
  }
  const { api, challenge, login } = fixture({ extra });
  const manager = { ...await challenge('manager'), password, totp: vector.totp };
  const challenges = await Promise.all(extra.map(account => challenge(account.uid)));
  const pending = challenges.map(input => assert.rejects(api.signInAdmin({ ...input, password }), denied));
  await assert.rejects(api.signInAdmin(manager), denied);
  api.authorize(await login(employee.uid), grant('employee'));
  await Promise.all(pending);
  assert.equal((await api.signInAdmin(manager)).uid, 'manager');
});

test('account bootstrap rejects ambiguous identities, roles, levels and admin secrets', () => {
  const boot = (...accounts) => createIdentityService({ accounts, sendOtp() {} });
  const user = { uid: 'person', grants: [grant('employee')] };
  const admin = { uid: 'a', grants: [grant('tenant-admin')], totpSecret: vector.seed, passwordVerifier };
  assert.throws(() => boot(user, user), /duplicate account/);
  assert.throws(() => boot(admin, { ...admin, uid: 'b' }), /Duplicate admin/);
  assert.throws(() => boot({ ...admin, totpSecret: null }), /seed required/);
  assert.throws(() => boot(admin, { ...admin, uid: 'b', totpSecret: randomBytes(32) }), /verifier required/);
  for (const invalid of [undefined, password, { ...passwordVerifier, digest: Buffer.alloc(1) }]) {
    assert.throws(() => boot({ ...admin, passwordVerifier: invalid }), /verifier required/);
  }
  assert.throws(() => boot({ ...user, grants: [...user.grants, ...user.grants] }), /Duplicate grant/);
  for (const bad of [grant('admin'), grant('site-admin', 2), grant('employee', 4), grant('guard', 1, { endsAt: 0 })]) {
    assert.throws(() => boot({ ...user, grants: [bad] }), /Invalid grant/);
  }
  assert.throws(() => createIdentityService({ accounts: [user] }), /transport required/);
});

test('OTP is single-use and challenge-bound, resends supersede it, expiry is exclusive', async () => {
  const { api, challenge, advance } = fixture();
  const first = await challenge(employee.uid);
  const second = await challenge(employee.uid);
  assert.throws(() => api.signInWithOtp(first), denied);
  assert.throws(() => api.signInWithOtp({ ...second, challengeId: first.challengeId }), denied);
  assert.throws(() => api.signInWithOtp({ ...second, otp: Number(second.otp) }), denied);
  api.signInWithOtp(second);
  assert.throws(() => api.signInWithOtp(second), denied);
  const third = await challenge(employee.uid);
  advance(5 * minute);
  assert.throws(() => api.signInWithOtp(third), denied);
});

test('request and verification limits survive challenge replacement and reset with time', async () => {
  const { api, messages, challenge, advance } = fixture();
  const a = await challenge(employee.uid);
  for (let i = 0; i < 4; i++) assert.throws(() => api.signInWithOtp({ ...a, otp: '' }), denied);
  const b = await challenge(employee.uid);
  assert.throws(() => api.signInWithOtp({ ...b, otp: '' }), denied);
  assert.throws(() => api.signInWithOtp(b), denied);
  await api.requestOtp(employee.uid);
  assert.equal(messages.length, 2);
  advance(10 * minute);
  for (let i = 0; i < 4; i++) await api.requestOtp(employee.uid);
  assert.equal(messages.length, 5);
  api.signInWithOtp(messages.at(-1));
});

test('unknown accounts and failed delivery expose no code or provider error', async () => {
  const { api, messages, challenge } = fixture({ send: m => { throw new Error(m.otp); } });
  assert.deepEqual(Object.keys(await api.requestOtp('unknown')), ['challengeId']);
  assert.equal(messages.length, 0);
  const failed = await challenge(employee.uid);
  assert.throws(() => api.signInWithOtp(failed), denied);
});

test('scope, shift and level are enforced per grant, isolated from caller mutation', async () => {
  const { api, accounts, login, advance } = fixture();
  const staff = await login('staff');
  const guard = api.authorize(staff, grant('guard'));
  guard.role = 'valet';
  accounts[2].grants.push(grant('valet'));
  assert.throws(() => api.authorize(staff, grant('valet')), denied);
  for (const extra of [{ campusId: 'other' }, { tenantId: 'tenant-b' }, { minLevel: 0 }, { minLevel: '1' }]) {
    assert.throws(() => api.authorize(staff, { ...grant('guard'), ...extra }), denied);
  }
  api.authorize(staff, { ...grant('guard'), minLevel: 3 });
  api.authorize(staff, grant('parking'));
  assert.throws(() => api.authorize(staff, { ...grant('parking'), minLevel: 2 }), denied);
  advance(minute);
  assert.throws(() => api.authorize(staff, grant('parking')), denied);
  api.authorize(staff, grant('guard'));
});

test('role removal affects all open sessions immediately while preserving other duties', async () => {
  const { api, login, challenge } = fixture();
  const manager = await login('manager');
  const sessions = [await login('staff'), await login('staff')];
  const pending = await challenge('staff');
  api.revokeGrant(manager, { ...scope, uid: 'staff', role: 'parking' });
  assert.throws(() => api.signInWithOtp(pending), denied);
  for (const token of sessions) {
    assert.throws(() => api.authorize(token, grant('parking')), denied);
    api.authorize(token, grant('guard'));
  }
  api.revokeGrant(manager, { ...scope, uid: 'staff', role: 'guard' });
  for (const token of sessions) assert.throws(() => api.authorize(token, grant('guard')), denied);
});

test('a tenant admin cannot change staff access or cross scope. Offboarding revokes all local credentials', async () => {
  const { api, login, challenge, messages } = fixture({ admin: 'tenant-admin' });
  const manager = await login('manager');
  const sessions = [await login(employee.uid), await login(employee.uid)];
  const code = api.issueLoginCode(manager, employee);
  const otp = await challenge(employee.uid);
  assert.throws(() => api.revokeGrant(manager, { ...scope, uid: 'staff', role: 'guard' }), denied);
  assert.throws(() => api.offboard(manager, { ...scope, uid: 'elsewhere' }), denied);
  assert.throws(() => api.offboard(manager, { ...employee, campusId: 'other' }), denied);
  assert.throws(() => api.offboard(manager, { ...employee, uid: 'manager' }), denied);
  api.offboard(manager, employee);
  for (const token of sessions) assert.throws(() => api.authorize(token, grant('employee')), denied);
  assert.throws(() => api.signInWithOtp(otp), denied);
  assert.throws(() => api.signInWithCode(code), denied);
  const count = messages.length;
  await api.requestOtp(employee.uid);
  assert.equal(messages.length, count);
  const log = api.readAudit(manager, scope);
  assert.ok(log.some(e => e.action === 'offboard' && e.ok && e.target === employee.uid));
  assert.ok(log.some(e => e.action === 'revoke-grant' && !e.ok));
  for (const secret of [otp.otp, code.code, otp.challengeId, vector.totp, manager, ...sessions]) {
    assert.ok(!JSON.stringify(log).includes(secret));
  }
  assert.throws(() => api.readAudit(manager, { ...scope, tenantId: 'tenant-b' }), denied);
});

test('a delayed OTP transport cannot resurrect a pending sign-in after offboarding', async () => {
  const delivery = Promise.withResolvers();
  const { api, messages, login } = fixture({ send: m => m.uid === employee.uid && delivery.promise });
  const manager = await login('manager');
  const pending = api.requestOtp(employee.uid);
  const msg = messages.at(-1);
  assert.throws(() => api.signInWithOtp(msg), denied);
  api.offboard(manager, employee);
  delivery.resolve();
  await pending;
  assert.throws(() => api.signInWithOtp(msg), denied);
});

test('offboarding one scope keeps the same user active for other tenants and campuses only', async () => {
  const otherTenant = grant('employee', 1, { tenantId: 'tenant-b' });
  const otherCampus = grant('employee', 2, { campusId: 'campus-b' });
  const { api, login, challenge } = fixture({ admin: 'tenant-admin', extra: [
    { uid: 'shared', grants: [grant('employee'), otherTenant, otherCampus] },
  ] });
  const manager = await login('manager');
  const target = { ...scope, uid: 'shared' };
  const existing = await login(target.uid);
  const pending = await challenge(target.uid);
  assert.throws(() => api.issueLoginCode(manager, target), denied);
  api.offboard(manager, target);
  assert.throws(() => api.signInWithOtp(pending), denied);
  assert.throws(() => api.offboard(manager, target), denied);
  assert.throws(() => api.issueLoginCode(manager, target), denied);
  for (const token of [existing, await login(target.uid)]) {
    assert.throws(() => api.authorize(token, grant('employee')), denied);
    api.authorize(token, otherTenant);
    api.authorize(token, otherCampus);
  }
});

test('inactive employee shifts receive neither OTP nor login code', async () => {
  const { api, messages, login } = fixture({ extra: [
    { uid: 'future', grants: [grant('employee', 2, { startsAt: vector.time + 1 })] },
    { uid: 'past', grants: [grant('employee', 2, { endsAt: vector.time })] },
  ] });
  const manager = await login('manager');
  for (const uid of ['past', 'future']) {
    assert.throws(() => api.issueLoginCode(manager, { ...scope, uid }), denied);
    await api.requestOtp(uid);
  }
  assert.equal(messages.length, 1);
});

test('tenant administrators cannot use a mixed employee and staff assignment to remove staff duties', async () => {
  const { api, login } = fixture({ admin: 'tenant-admin', extra: [
    { uid: 'mixed', grants: [grant('employee'), grant('guard')] },
  ] });
  const manager = await login('manager');
  const target = { ...scope, uid: 'mixed' };
  const token = await login(target.uid);
  assert.throws(() => api.offboard(manager, target), denied);
  assert.throws(() => api.revokeGrant(manager, { ...target, role: 'guard' }), denied);
  assert.throws(() => api.issueLoginCode(manager, target), denied);
  api.revokeGrant(manager, { ...target, role: 'employee' });
  assert.throws(() => api.authorize(token, grant('employee')), denied);
  api.authorize(token, grant('guard'));
});

test('shared tablet logout, idle timeout and absolute expiry invalidate sessions', async () => {
  const { api, login, advance } = fixture();
  const token = await login('desk');
  api.authorize(token, grant('reception'));
  api.signOut(token);
  assert.throws(() => api.authorize(token, grant('reception')), denied);
  const next = await login('desk');
  advance(15 * minute);
  assert.throws(() => api.authorize(next, grant('reception')), denied);
  const kept = await login('desk');
  for (let i = 0; i < 48; i++) {
    api.authorize(kept, grant('reception'));
    advance(10 * minute);
  }
  assert.throws(() => api.authorize(kept, grant('reception')), denied);
});

test('the optional Firebase callback receives only the UID and discards tokens after sign-out', async () => {
  const calls = [];
  const { api, login } = fixture({ issuer: (...args) => { calls.push(args); return 'synthetic'; } });
  const session = await login(employee.uid);
  assert.equal(await api.issueFirebaseToken(session), 'synthetic');
  assert.deepEqual(calls, [[employee.uid]]);
  const inFlight = api.issueFirebaseToken(session);
  api.signOut(session);
  await assert.rejects(inFlight, denied);
  await assert.rejects(api.issueFirebaseToken(session), denied);
  assert.equal(calls.length, 2);
  for (const issuer of [undefined, () => '', () => { throw new Error('provider detail'); }]) {
    const failed = fixture({ issuer });
    await assert.rejects(failed.api.issueFirebaseToken(await failed.login('desk')), denied);
  }
});
