import { z } from 'zod';

// Private pilot browser API. The administrator selects a server-owned slot,
// never individual permission, role, principal, shift or resource values.
function slot(portal: string, role: string, resource: string, incoming = false) {
  const slotId = ['pilot', role, ...(incoming ? ['b'] : []), resource].join('-');
  return Object.freeze({ slotId, portal, role, resource });
}

export const staffSlots = Object.freeze([
  slot('security', 'guard', 'gate-a'),
  slot('parking-valet', 'parking', 'parking-a'),
  slot('parking-valet', 'valet', 'parking-a'),
  slot('parking-valet', 'valet', 'parking-a', true),
  slot('delivery-runner', 'runner', 'outlet-a'),
  slot('delivery-runner', 'runner', 'outlet-a', true),
  slot('facilities', 'facilities', 'tower-a'),
  slot('front-office', 'reception', 'desk-a'),
  slot('front-office', 'reception', 'desk-a', true),
  slot('front-office', 'lobby-manager', 'tower-a'),
  slot('partner', 'outlet', 'outlet-a'),
  slot('partner', 'organiser', 'organiser-a'),
]);

const slotId = z.enum(staffSlots.map(s => s.slotId));
const revision = z.int().nonnegative().max(2_147_483_647);
const ref = z.uuid().lowercase();
const assignment = z.strictObject({
  employmentId: ref, startsAt: z.iso.datetime(), endsAt: z.iso.datetime(),
}).refine(({ startsAt, endsAt }) => {
  const duration = Date.parse(endsAt) - Date.parse(startsAt);
  return duration > 0 && duration <= 12 * 3_600_000;
});
const command = {
  slotId, expectedRevision: revision, operationId: ref, totp: z.string().regex(/^\d{8}$/),
};
export const staffCommand = z.discriminatedUnion('action', [
  assignment.safeExtend({ ...command, action: z.literal('ASSIGN') }),
  z.strictObject({ ...command, action: z.literal('REVOKE') }),
]);
export const staffRoster = z.strictObject({
  members: z.array(z.strictObject({
    employmentId: ref, displayName: z.string().regex(/^Employee [A-F0-9]{8}$/),
  }).refine(row => row.displayName === 'Employee ' + row.employmentId.slice(0, 8).toUpperCase())).max(1_000),
  slots: z.array(z.strictObject({
    slotId, portal: z.string(), role: z.string(), resource: z.string(), revision,
    assignment: assignment.optional(), lastOperationId: ref.optional(),
  }).refine(row => staffSlots.some(s => s.slotId === row.slotId && s.role === row.role &&
    s.portal === row.portal && s.resource === row.resource))).max(staffSlots.length),
});
export const staffResult = z.strictObject({
  ok: z.literal(true), operationId: ref, slotId, revision: revision.min(1), action: z.enum(['ASSIGN', 'REVOKE']),
});

export type StaffRoster = z.infer<typeof staffRoster>;
export type StaffCommand = z.infer<typeof staffCommand>;
export type StaffResult = z.infer<typeof staffResult>;
