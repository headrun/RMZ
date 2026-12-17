import { createHmac, randomBytes } from 'node:crypto';
import { domain } from '@rmz/contracts/bookings';
import { id, instant, type Authority } from '@rmz/contracts/core';
import type { Output } from '@rmz/contracts';
import { ServiceError, type Context } from '@rmz/service-runtime';

export type Tower = Pick<Authority, 'tenant' | 'campus' | 'resource'>;
export type Grant = Pick<Authority, keyof Tower | 'role' | 'principal' | 'grantId' | 'grantVersion' | 'shiftId'>;
export type SlotView = Output<'getBookingSlot'>;
export type Booking = Output<'getBooking'>['booking'];
type Legacy = Extract<Booking, { owner: 'LEGACY' }>;
type LegacyImport = Pick<Legacy, 'bookingId' | 'state' | 'verifiedAt' | 'version'> & {
  principal: string;
  employmentId: string;
};

// Trusted allocation import. No public command can change the allocation, price or evidence.
export type Allocation = Tower & {
  slot: Omit<SlotView, 'remaining'>;
  firstUnit: number;
  quota: number;
  capacity: number;
  evidenceId: string;
  verifiedUntil: string;
} & (
  | { allocation: 'DEDICATED'; blockedInLegacy: boolean }
  | { allocation: 'SYNCED'; syncHealthy: boolean }
  | { allocation: 'LEGACY'; records: readonly LegacyImport[] }
);
export interface Slot {
  allocation: Allocation;
  claims: Set<string>;
  // PostgreSQL exposes only occupied unit numbers outside this actor's visible rows.
  otherUnits?: Set<number>;
  proof: boolean;
}
export interface Reservation {
  slot: Slot;
  principal: string;
  employmentId: string;
  grant?: Grant;
  value: Booking;
  reason?: 'TIMEOUT' | 'REVOKED' | 'LOST_INVENTORY' | 'DECLINED' | 'CANCELLED' | 'OFFBOARDED';
  obligationId?: string;
  paymentVersion?: number;
}

export function key(scope: Tower, identifier: string) {
  return JSON.stringify([scope.tenant, scope.campus, identifier]);
}
export function inTower(scope: Tower, slot: Slot) {
  const a = slot.allocation;
  return scope.tenant === a.tenant && scope.campus === a.campus && scope.resource === a.resource;
}
export const amenity = (s: Slot) => ['COURT','MEETING_ROOM','GYM','SHARED_SPACE'].includes(s.allocation.slot.kind);

export function visit(slot: Slot, bookingId: string, version: number) {
  const { slotId, resourceId, label, kind, startsAt, endsAt } = slot.allocation.slot;
  return { slotId, resourceId, label, kind, startsAt, endsAt, bookingId, version };
}

export function provision(allocations: readonly Allocation[]) {
  const slots = new Map<string, Slot>();
  const reservations = new Map<string, Reservation>();
  for (const a of structuredClone(allocations)) {
    const { slot: s, firstUnit, quota, capacity } = a;
    const k = key(a, s.slotId);
    if (![a.tenant, a.campus, a.resource, a.evidenceId].every(v => id.safeParse(v).success)
      || !instant.safeParse(a.verifiedUntil).success
      || !domain.operations.getBookingSlot.output.safeParse({ ...s, remaining: 0 }).success
      || s.version < 1 || Date.parse(s.startsAt) >= Date.parse(s.endsAt)
      || ![firstUnit, quota, capacity].every(n => Number.isSafeInteger(n) && n > 0 && n <= 2147483647)
      || firstUnit + quota - 1 > capacity
      || (['COURT','MEETING_ROOM','SHOWER','LOCKER'].includes(s.kind) && capacity !== 1)
      || (a.allocation === 'LEGACY' && s.availability !== 'PAUSED')) throw new ServiceError('INVALID_INPUT');
    if (slots.has(k)) throw new ServiceError('CONFLICT');
    for (const { allocation: b } of slots.values()) {
      // Like the PostgreSQL exclusion constraint, compare physical units even across tenants.
      if (b.campus !== a.campus || s.resourceId !== b.slot.resourceId) continue;
      if (s.kind !== b.slot.kind || capacity !== b.capacity ||
        (Date.parse(s.startsAt) < Date.parse(b.slot.endsAt) && Date.parse(b.slot.startsAt) < Date.parse(s.endsAt)
          && firstUnit < b.firstUnit + b.quota && b.firstUnit < firstUnit + quota)) throw new ServiceError('CONFLICT');
    }
    const proof = (a.allocation === 'DEDICATED' && a.blockedInLegacy === true)
      || (a.allocation === 'SYNCED' && a.syncHealthy === true);
    const slot: Slot = { allocation: a, claims: new Set(), proof };
    slots.set(k, slot);
    if (a.allocation !== 'LEGACY') continue;
    for (const row of a.records) {
      const { principal, employmentId, bookingId, version, state, verifiedAt } = row;
      const parsed = domain.operations.getBooking.output.safeParse({ booking: {
        ...visit(slot, bookingId, version), owner: 'LEGACY', state, verifiedAt,
      } });
      if (!parsed.success || !id.safeParse(principal).success || !id.safeParse(employmentId).success
        || version < 1) throw new ServiceError('INVALID_INPUT');
      const ref = key(a, bookingId);
      if (reservations.has(ref)) throw new ServiceError('CONFLICT');
      if (state === 'CONFIRMED') slot.claims.add(bookingId);
      if (slot.claims.size > a.quota) throw new ServiceError('CONFLICT');
      reservations.set(ref, { slot, principal, employmentId, value: parsed.data.booking });
    }
  }
  return { slots, reservations };
}

export function publishable(slot: Slot, now: number) {
  const a = slot.allocation;
  return slot.proof && now < Date.parse(a.verifiedUntil) && now < Date.parse(a.slot.startsAt);
}

export function describe(slot: Slot, now: number): SlotView {
  const { slot: s, quota } = slot.allocation;
  const open = s.availability === 'PUBLISHED' && publishable(slot, now);
  const remaining = quota - slot.claims.size - (slot.otherUnits?.size ?? 0);
  return { ...s, availability: open ? 'PUBLISHED' : 'PAUSED', remaining: open ? remaining : 0 };
}

// Bind cursors to both the verified scope and the query. A removed anchor requires a fresh page.
export function pagination(secret: Buffer = randomBytes(32)) {
  // IDs must start alphanumerically. A dot cannot occur in a legacy base64url signature.
  const prefix = 'v1.';
  return function page<T extends { startsAt: string }>(
    context: Context, cursor: string | undefined, rows: T[], identify: (row: T) => string, filters: string[] = [],
  ) {
    const { principal, tenant, campus, resource, role, grantId, grantVersion, shiftId } = context.authority;
    const sign = (row: T) => createHmac('sha256', secret).update(JSON.stringify([
      principal, tenant, campus, resource, role, grantId, grantVersion, shiftId,
      context.operation, filters, identify(row),
    ])).digest('base64url');
    rows.sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt)
      || (identify(a) < identify(b) ? -1 : 1));
    const signature = cursor?.startsWith(prefix) ? cursor.slice(prefix.length) : cursor;
    const offset = cursor ? rows.findIndex(row => sign(row) === signature) + 1 : 0;
    if (cursor && !offset) throw new ServiceError('INVALID_INPUT');
    const items = rows.slice(offset, offset + 50);
    return offset + items.length < rows.length ? { items, nextCursor: prefix + sign(items[items.length - 1]) } : { items };
  };
}
