import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { pilotAccess } from './access.ts';

const evaluator = 'evaluator@headrun.com';
const active = { HEADRUN_MEMBER_DOMAIN: 'headrun.com', HEADRUN_STAFF_OTP: 'enabled' };
const key = () => randomBytes(32).toString('hex');
const nominee = {
  uid: randomUUID(), grantId: randomUUID(), registrationRef: randomUUID(), firstAdminRef: randomUUID(),
  workEmail: 'nominee@headrun.com', totpSecret: key(), passwordVerifier: { salt: key(), digest: key() },
};
it('keeps the legacy invitation as the only default and rejects accidental domain expansion', () => {
  expect(pilotAccess({}, evaluator).memberDomain).toBeUndefined();
  expect(pilotAccess(active, evaluator)).toMatchObject({ staffEnabled: true, memberDomain: 'headrun.com' });
  for (const env of [{ HEADRUN_STAFF_OTP: 'enabled' }, { HEADRUN_MEMBER_DOMAIN: 'other.example' },
    { HEADRUN_FIRST_ADMINISTRATOR: JSON.stringify(nominee) }]) {
    expect(() => pilotAccess(env, evaluator)).toThrow('Invalid pilot access configuration');
  }
});
it('requires distinct, valid pre-provisioned nominee material without logging credentials', () => {
  const read = (data: unknown) => pilotAccess({ ...active, HEADRUN_FIRST_ADMINISTRATOR: JSON.stringify(data) }, evaluator);
  const result = read(nominee).firstAdministrator;
  expect(result?.uid).toBe(nominee.uid);
  expect(result?.passwordVerifier.salt.byteLength).toBe(32);
  for (const workEmail of [evaluator, 'outsider@another.example', 'someone@headrun.com.invalid']) {
    expect(() => read({ ...nominee, workEmail })).toThrow(/^Invalid pilot administrator configuration$/);
  }
  expect(() => read({ ...nominee, totpSecret: 'invalid' })).toThrow(/^Invalid pilot administrator configuration$/);
});
