import { z } from 'zod';
import { id, instant, paise, revision } from '@rmz/contracts/core';
import type { Domain } from '@rmz/contracts/core';

const kind = z.enum(['COURT', 'MEETING_ROOM', 'GYM', 'SHARED_SPACE', 'CLASS', 'SHOWER', 'LOCKER']);
const availability = z.enum(['PUBLISHED', 'PAUSED']);
const visit = z.strictObject({
  resourceId: id, label: z.string().min(1).max(100), kind, startsAt: instant, endsAt: instant,
});
const slot = visit.extend({
  slotId: id, version: revision, availability, remaining: z.int().nonnegative(), pricePaise: paise,
});
const reservation = visit.extend({ bookingId: id, slotId: id, version: revision });
const local = reservation.extend({ owner: z.literal('PLATFORM'), pricePaise: paise });
const held = local.extend({ state: z.literal('HELD'), expiresAt: instant });
const confirmed = local.extend({ state: z.literal('CONFIRMED'), obligationId: id });
const closed = local.extend({
  state: z.enum(['CANCELLED', 'EXPIRED', 'RELEASED']),
  recovery: z.enum(['NONE_DUE', 'PENDING', 'REVERSED', 'UNDER_REVIEW']),
});
const legacy = reservation.extend({
  owner: z.literal('LEGACY'), state: z.enum(['CONFIRMED', 'CANCELLED', 'FULFILLED']),
  verifiedAt: instant,
});
const record = z.union([held, confirmed, closed, local.extend({ state: z.literal('FULFILLED') }), legacy]);
const page = z.strictObject({ cursor: id.optional() });
const byId = z.strictObject({ id });
const update = byId.extend({ expectedVersion: revision });

const court = {
  resourceId: 'court-2', label: 'Badminton court 2', kind: 'COURT',
  startsAt: '2027-01-12T13:30:00Z', endsAt: '2027-01-12T14:30:00Z',
};
const open = {
  ...court, slotId: 'slot-21', pricePaise: 20000, availability: 'PUBLISHED', remaining: 1, version: 4,
};
const booking = { ...court, slotId: open.slotId, bookingId: 'booking-12' };
const localCourt = { ...booking, owner: 'PLATFORM', pricePaise: open.pricePaise };
const paid = { ...localCourt, state: 'CONFIRMED', obligationId: 'obligation-12', version: 2 };
const oldRoom = {
  resourceId: 'room-4', label: 'Meeting room 4', kind: 'MEETING_ROOM',
  startsAt: '2027-01-13T04:30:00Z', endsAt: '2027-01-13T05:00:00Z',
  slotId: 'slot-22', bookingId: 'booking-13', owner: 'LEGACY', state: 'CONFIRMED',
  verifiedAt: '2027-01-12T07:50:00Z', version: 3,
};

export const domain = {
  name: 'bookings',
  operations: {
    listBookingSlots: {
      method: 'GET', path: '/api/v1/booking-slots',
      permission: 'bookings.listBookingSlots',
      input: page.extend({ from: instant, kind: kind.optional() }),
      output: z.strictObject({ items: z.array(slot).max(50), nextCursor: id.optional() }),
      example: { input: { from: '2027-01-12T08:00:00Z', kind: 'COURT' }, output: { items: [open] } },
    },
    getBookingSlot: {
      method: 'GET', path: '/api/v1/booking-slots/{id}',
      permission: 'bookings.getBookingSlot',
      input: byId, output: slot,
      example: { input: { id: open.slotId }, output: open },
    },
    setBookingSlotAvailability: {
      method: 'POST', path: '/api/v1/booking-slots/{id}/availability',
      permission: 'bookings.setBookingSlotAvailability',
      input: update.extend({ availability }), output: slot,
      example: {
        input: { id: open.slotId, expectedVersion: 4, availability: 'PAUSED' },
        output: { ...open, availability: 'PAUSED', version: 5, remaining: 0 },
      },
    },
    createBookingHold: {
      method: 'POST', path: '/api/v1/booking-holds',
      permission: 'bookings.createBookingHold',
      input: z.strictObject({ slotId: id, bookingId: id, expectedVersion: revision, checkout: z.literal('SELECT_METHOD').optional() }),
      output: held,
      example: {
        input: { slotId: open.slotId, bookingId: booking.bookingId, expectedVersion: open.version },
        output: { ...localCourt, state: 'HELD', expiresAt: '2027-01-12T08:05:00Z', version: 1 },
      },
    },
    confirmBooking: {
      method: 'POST', path: '/api/v1/bookings',
      permission: 'bookings.confirmBooking',
      input: z.strictObject({ bookingId: id, obligationId: id, expectedVersion: revision }),
      output: confirmed,
      example: {
        input: { bookingId: paid.bookingId, obligationId: paid.obligationId, expectedVersion: 1 },
        output: paid,
      },
    },
    getBooking: {
      method: 'GET', path: '/api/v1/bookings/{id}',
      permission: 'bookings.getBooking',
      input: byId, output: z.strictObject({ booking: record }),
      example: { input: { id: paid.bookingId }, output: { booking: paid } },
    },
    listMyBookings: {
      method: 'GET', path: '/api/v1/bookings',
      permission: 'bookings.listMyBookings',
      input: page, output: z.strictObject({ items: z.array(record).max(50), nextCursor: id.optional() }),
      example: { input: {}, output: { items: [paid, oldRoom] } },
    },
    cancelBooking: {
      method: 'POST', path: '/api/v1/bookings/{id}/cancel',
      permission: 'bookings.cancelBooking',
      input: update, output: closed.extend({ state: z.literal('CANCELLED') }),
      example: {
        input: { id: 'booking-14', expectedVersion: 2 },
        output: {
          bookingId: 'booking-14', slotId: 'slot-23', resourceId: 'class-1', label: 'Morning yoga',
          kind: 'CLASS', startsAt: '2027-01-13T02:00:00Z', endsAt: '2027-01-13T03:00:00Z',
          owner: 'PLATFORM', pricePaise: 15000, state: 'CANCELLED', recovery: 'PENDING', version: 3,
        },
      },
    },
    listTowerBookings: {
      method: 'GET', path: '/api/v1/towers/{id}/bookings',
      permission: 'bookings.listTowerBookings',
      input: page.extend({ id }),
      output: z.strictObject({
        items: z.array(reservation.extend({
          owner: z.enum(['PLATFORM', 'LEGACY']), state: z.literal('CONFIRMED'), overdue: z.boolean(),
        })).max(50),
        nextCursor: id.optional(),
      }),
      example: {
        input: { id: 'tower-1' },
        output: { items: [{ ...booking, owner: 'PLATFORM', state: 'CONFIRMED', overdue: false, version: 2 }] },
      },
    },
  },
  emits: {
    'booking.confirmed': z.strictObject({ bookingId: id, obligationId: id }),
  },
  consumes: ['identity.grant.revoked', 'identity.employee.offboarded', 'funding.confirmed', 'funding.reversed'],
} as const satisfies Domain;
