import { id, operations, type Authority } from '@rmz/contracts';
import { z } from 'zod';

// The pilot's private transport. The workplace API remains the sole owner
// of the actual create, close and getServiceRequest operations.
export const maxPhotoBytes = 2 * 1024 * 1024;
export const maxEdge = 1024;
export const pngPrefix = 'data:image/png;base64,';
const png = z.string().min(60).max(Math.ceil(maxPhotoBytes / 3) * 4).startsWith('iVBORw0KGgo')
  .regex(/^[a-zA-Z0-9+/]+=*$/);
const reference = z.string().regex(/^photo-[0-9a-f]{64}$/);
export const photoTarget = z.union([
  operations.createServiceRequest.input.pick({ requestRef: true }),
  z.strictObject({ requestId: id, expectedVersion: z.int().positive().max(2_147_483_647) }),
]);
export type PhotoTarget = z.output<typeof photoTarget>;
export const upload = z.strictObject({ target: photoTarget, png });
export const uploaded = z.strictObject({ reference });
export const read = z.strictObject({ requestId: id, reference });
export const image = z.strictObject({ png });

export function isRepairPhoto(value: unknown): value is string {
  return reference.safeParse(value).success;
}

export function photoPortal(actor: Authority) {
  if (actor.tenant !== 'headrun' || actor.campus !== 'headrun-pilot' || actor.resource !== 'tower-a' ||
    !actor.permissions.includes(operations.getServiceRequest.permission) || actor.grantVersion < 1) return;
  if (actor.role === 'facilities' && actor.shiftId) return 'facilities';
  if (actor.role === 'employee' && !actor.shiftId) return 'customer';
  if (actor.role === 'tenant-admin' && !actor.shiftId) return 'tenant';
}
