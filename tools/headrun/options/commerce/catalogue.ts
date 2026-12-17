import type { Input } from '@rmz/contracts';
import type { Allocation } from '../../../../services/bookings/src/index.ts';
import { day, employment, iso, organiser, outlet, tower } from './common.ts';

// The isolated browser campus assigns the practice organiser and the separately
// rostered employee to different readers. A browser cannot choose its own door.
export const twoEntrances = process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1';
export const eventEntrance = (shiftId?: string) =>
  twoEntrances && shiftId?.startsWith('staff-shift-') ? 'door-b' : 'door-a';

export function terms(id: typeof outlet | typeof organiser): Input<'setPartnerTerms'> {
  return { id, expectedVersion: 0, approvalId: 'pilot-terms-' + id, partnerKind: id === outlet ? 'OUTLET' : 'ORGANISER',
    partnerShareBps: 8000, dueBasis: id === outlet ? 'FULFILMENT' : 'POST_EVENT', delayDays: 2,
    effectiveAt: '2025-01-01T00:00:00.000Z', rulesId: 'synthetic-share-v1' };
}

export function eventAt(now: number): Input<'createCampusEvent'> {
  // The same edition and idempotency key survive restarts throughout the month.
  const date = new Date(now);
  const month = Date.UTC(date.getUTCFullYear(), date.getUTCMonth());
  const show = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 7, 12, 30);
  return { eventRef: 'courtyard-' + month, title: 'Courtyard Sessions', venueId: 'courtyard', doorIds: ['door-a'],
    capacity: 80, pricePaise: 0, salesOpenAt: iso(month), salesCloseAt: iso(show),
    admissionOpensAt: iso(show - 1_800_000), admissionClosesAt: iso(show + 1_800_000),
    startsAt: iso(show), endsAt: iso(show + 5_400_000) };
}

export const workshopPrice = 15_000;
export const approvedPrice = (paise: number) => paise === 0 || paise === workshopPrice;

// One edition per IST week. The door stays open throughout the pilot studio,
// while the two monthly events retain their normal admission windows.
export function openStudioAt(now: number): Input<'createCampusEvent'> {
  const midnight = Math.floor((now + 19_800_000) / day) * day - 19_800_000;
  const start = midnight - ((new Date(now + 19_800_000).getUTCDay() + 6) % 7) * day;
  const end = start + 7 * day;
  return { eventRef: 'studio-' + start, title: 'Open Studio', venueId: 'courtyard', doorIds: ['door-a'],
    capacity: 100, pricePaise: 0, salesOpenAt: iso(start), salesCloseAt: iso(end),
    admissionOpensAt: iso(start), admissionClosesAt: iso(end), startsAt: iso(start), endsAt: iso(end) };
}

export function paidEventAt(now: number): Input<'createCampusEvent'> {
  const concert = eventAt(now);
  const start = Date.parse(concert.startsAt) + day;
  return { ...concert, eventRef: 'clay-' + concert.eventRef, title: 'Courtyard Clay Workshop',
    pricePaise: workshopPrice, capacity: 24, salesCloseAt: iso(start),
    admissionOpensAt: iso(start - 1_800_000), admissionClosesAt: iso(start + 1_800_000),
    startsAt: iso(start), endsAt: iso(start + 5_400_000) };
}

// Simulated original-owner import. One stable reference per edition, separate
// from every room offered for new holds and from all platform payments.
export function previousBooking(now: number): Allocation {
  const date = new Date(now + 19_800_000);
  const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 12, 5, 30);
  const edition = iso(start).slice(0, 7).replace('-', '');
  const verifiedAt = iso(Date.UTC(date.getUTCFullYear(), date.getUTCMonth()) - 19_800_000);
  return {
    ...tower, allocation: 'LEGACY', firstUnit: 1, quota: 1, capacity: 1,
    evidenceId: 'pilot-import-magnolia-' + edition, verifiedUntil: iso(start + day),
    slot: { slotId: 'legacy-magnolia-' + edition, resourceId: 'legacy-magnolia', label: 'Magnolia · Tower A',
      startsAt: iso(start), endsAt: iso(start + 3_600_000), kind: 'MEETING_ROOM',
      availability: 'PAUSED', pricePaise: 0, version: 1 },
    records: [{ bookingId: 'HR-MAG-' + edition + '-12', principal: 'pilot-employee', employmentId: employment,
      verifiedAt, version: 1, state: 'CONFIRMED' }],
  };
}

export function inventory(now: number): Allocation[] {
  const midnight = Math.floor((now + 19_800_000) / day) * day - 19_800_000;
  const slots: Allocation[] = [];
  // In the dedicated contention case retain the same venue and price and
  // advertise one campus seat per edition. Never alter a deployed inventory.
  const classSeats = process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1' &&
    process.env.RMZ_E2E_LAST_CLASS === '1' ? 1 : 15;
  function add(start: number, kind: Allocation['slot']['kind'], resourceId: string, label: string,
    pricePaise: number, capacity = 1, minutes = 60) {
    const slotId = resourceId + '-' + start;
    slots.push({ ...tower, quota: capacity, capacity, firstUnit: 1, evidenceId: 'pilot-block-' + slotId,
      verifiedUntil: iso(start + day), allocation: 'DEDICATED', blockedInLegacy: true,
      slot: { slotId, kind, resourceId, label, startsAt: iso(start), endsAt: iso(start + minutes * 60_000),
        availability: 'PUBLISHED', pricePaise, version: 1 } });
  }
  for (let offset = 0; offset < 14; offset++) {
    const at = (hour: number) => midnight + offset * day + hour * 3_600_000;
    add(at(8), 'CLASS', 'studio-a', 'Morning yoga', 10_000, classSeats);
    add(at(10), 'MEETING_ROOM', 'room-a', 'Jacaranda · 6 seats', 0);
    add(at(10), 'MEETING_ROOM', 'room-b', 'Gulmohar · 10 seats · Screen · Step-free', 0);
    add(at(14), 'MEETING_ROOM', 'room-c', 'Amaltas · 4 seats · Whiteboard', 0);
    add(at(16), 'SHARED_SPACE', 'shared-space-a', 'Garden terrace · Step-free', 0, 8);
    add(at(13), 'GYM', 'gym-a', 'Fitness studio', 0, 20);
    add(at(17), 'COURT', 'court-a', 'Badminton court', 20_000);
    // Independent resources. Reseeding leaves all earlier allocations and
    // existing bookings unchanged, including the original 13:00 gym session.
    add(at(17), 'GYM', 'gym-a', 'Fitness studio', 15_000, 20);
    add(at(17), 'LOCKER', 'locker-l12', 'Locker L12', 0, 1, 90);
    add(at(17), 'LOCKER', 'locker-l18', 'Locker L18 · Large', 0, 1, 90);
    for (const minute of [0, 15, 30]) {
      const start = at(18) + minute * 60_000;
      add(start, 'SHOWER', 'shower-step-free', 'Step-free shower', 0, 1, 15);
      add(start, 'SHOWER', 'shower-standard', 'Standard shower', 0, 1, 15);
    }
  }
  return slots.filter(item => Date.parse(item.slot.startsAt) > now);
}
