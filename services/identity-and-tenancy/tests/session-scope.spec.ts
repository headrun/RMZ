import { randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { createAdminPasswordVerifier, createAuthority, type AuthorityOptions } from '../src/authority.ts';

const scope = { tenantId: 'tenant-a', campusId: 'campus-a' };
const totpSecret = Buffer.from('12345678901234567890123456789012'); // RFC 6238 test vector

test('an administrator process cannot use a hidden site duty through a tenant-only session', async () => {
  const password = randomBytes(32).toString('base64url');
  let otp = '';
  const options: AuthorityOptions = {
    accounts: [
      { uid: 'admin', passwordVerifier: await createAdminPasswordVerifier(password), totpSecret, grants: [
        { ...scope, role: 'site-admin', resourceId: 'tenant-a', level: 3, grantId: 'site' },
        { ...scope, role: 'tenant-admin', resourceId: 'tenant-a', level: 3, grantId: 'tenant' },
      ] },
      { uid: 'staff', grants: [{ ...scope, role: 'guard', level: 2, grantId: 'duty' }] },
    ],
    clock: () => 59000,
    sendOtp(message) { otp = message.otp; },
  };
  const selected = ['tenant'];
  const authority = createAuthority(options, undefined, undefined, false, selected);
  const { challengeId } = await authority.requestOtp('admin', scope);
  selected.push('site');
  const { sessionToken } = await authority.signInAdmin({ challengeId, otp, password, totp: '46119246' }, scope);
  expect(authority.inspect(sessionToken).grants.map(g => g.grantId)).toEqual(['tenant']);
  expect(authority.authorize(sessionToken, { ...scope, role: 'tenant-admin' }).level).toBe(3);
  expect(() => authority.authorize(sessionToken, { ...scope, role: 'site-admin' })).toThrow('Access denied');
  expect(() => authority.revokeGrant(sessionToken, { ...scope, uid: 'staff', role: 'guard' })).toThrow('Access denied');
  expect(authority.grantsFor('staff').map(g => g.grantId)).toEqual(['duty']);

  otp = '';
  const denied = createAuthority(options, undefined, undefined, false, []);
  await denied.requestOtp('admin', scope);
  expect(otp).toBe('');
});
