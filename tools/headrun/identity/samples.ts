import type { Input } from '@rmz/contracts';

/** Public examples for the pilot forms. No credential or real operator identity. */
export const sampleRegistration: Readonly<Input<'registerTenant'>> = Object.freeze({
  registrationRef: 'sample-headrun-registration', firstAdminRef: 'sample-first-administrator',
});

export function samplePolicy(expectedVersion: number): Input<'configureCampusAccess'> {
  return { id: 'headrun', expectedVersion, rules: [
    { targetRole: 'guard', permission: 'identity-and-tenancy.getIdentityOperation', minimumLevel: 1 },
  ] };
}

/** Tomorrow's 08:00–16:00 IST practice shift, independent of browser time zone. */
export function sampleDuty(nowMs = Date.now()): Input<'assignOperatorDuty'> {
  const day = 86_400_000;
  const offset = 330 * 60_000;
  const midnight = (Math.floor((nowMs + offset) / day) + 1) * day - offset;
  return {
    assignmentRef: 'sample-guard-shift', operatorRef: 'sample-guard', resourceId: 'sample-gate', targetRole: 'guard',
    startsAt: new Date(midnight + 8 * 3_600_000).toISOString(),
    endsAt: new Date(midnight + 16 * 3_600_000).toISOString(),
  };
}
