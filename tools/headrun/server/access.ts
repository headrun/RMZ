import { z } from 'zod';
import { id } from '@rmz/contracts/core';

const material = z.string().regex(/^[a-f0-9]{64}$/).transform(value => Buffer.from(value, 'hex'));
const nominee = z.strictObject({
  uid: z.uuidv4(), grantId: z.uuidv4(), registrationRef: id, firstAdminRef: id,
  workEmail: z.email().max(254).regex(/^[a-z0-9_+.-]+@headrun\.com$/),
  totpSecret: material, passwordVerifier: z.strictObject({ salt: material, digest: material }),
});

// The nominee is a separate, optional Secret Manager binding. No request can
// choose its principal, credential material or address. S01 checks appointment.
export function pilotAccess(env: Readonly<Record<string, string | undefined>>, evaluator: string) {
  const memberDomain = env.HEADRUN_MEMBER_DOMAIN;
  const staff = env.HEADRUN_STAFF_OTP;
  const secret = env.HEADRUN_FIRST_ADMINISTRATOR;
  if ((memberDomain !== undefined && memberDomain !== 'headrun.com') ||
    (staff !== undefined && (staff !== 'enabled' || !memberDomain)) ||
    (secret !== undefined && !memberDomain)) throw Error('Invalid pilot access configuration');
  const staffEnabled = staff === 'enabled' ? true as const : undefined;
  let firstAdministrator: z.output<typeof nominee> | undefined;
  if (secret !== undefined) {
    try {
      firstAdministrator = nominee.parse(JSON.parse(secret));
      if (firstAdministrator.workEmail === evaluator.trim().toLowerCase()) throw Error();
    } catch { throw Error('Invalid pilot administrator configuration'); }
  }
  return { memberDomain: memberDomain as 'headrun.com' | undefined, staffEnabled, firstAdministrator };
}
