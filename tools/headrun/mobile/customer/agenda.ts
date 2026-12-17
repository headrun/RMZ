import type { Output } from '@rmz/contracts';
import type { Employee } from '@rmz/employee-journeys';
import { guestLabel } from './services/roster';

type Order = Output<'listMyFoodOrders'>['items'][number];
export type Moment = {
  panel: 'order' | 'room' | 'invite' | 'events';
  key: string;
  recordId?: string;
  title: string;
  detail: string;
  time?: string;
  order?: Order;
};
export type Agenda = {
  upcoming: Moment[];
  past: Moment[];
  suggestions: Moment[];
  missing: string[];
};

const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
const calendar = new Intl.DateTimeFormat('en-GB', { dateStyle: 'short', timeZone: 'Asia/Kolkata' });
const hour = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
const oneDay = 86_400_000;
export function campusDate(value?: string, now = Date.now()) {
  if (!value) return 'Other registrations';
  const instant = Date.parse(value);
  const date = calendar.format(instant);
  if (date === calendar.format(now)) return 'Today';
  if (date === calendar.format(now + oneDay)) return 'Tomorrow';
  if (date === calendar.format(now - oneDay)) return 'Yesterday';
  return day.format(instant);
}
export const hourMinute = (value: string) => hour.format(Date.parse(value));
export const orderStatus: Record<Order['status'], string> = {
  AWAITING_FUNDING: 'Awaiting funding', POS_PENDING: 'Awaiting the café', ACCEPTED: 'Order accepted',
  PREPARING: 'Being prepared', READY: 'Ready', DELIVERED: 'Delivered', COLLECTED: 'Collected',
  REJECTED: 'Declined', EXPIRED: 'Expired', CANCELLED: 'Cancelled',
};

function words(value: string) {
  return value.charAt(0) + value.slice(1).toLowerCase().replaceAll('_', ' ');
}

// A failed history read must never erase other confirmed plans. Suggestions
// come only from published campus inventory, separate from personal activity.
export async function agenda(employee: Employee, suggest = false, now = Date.now()): Promise<Agenda> {
  const model: Agenda = { upcoming: [], past: [], suggestions: [], missing: [] };
  const { upcoming, past, suggestions, missing } = model;
  const from = new Date(now - oneDay).toISOString();
  const until = new Date(now + 7 * oneDay).toISOString();
  const [bookings, visits, orders, registrations, events] = await Promise.allSettled([
    employee.bookings.history(), employee.visitors.list({ from, until }),
    employee.cafeteria.orders(), employee.community.events.history(), employee.community.events.list(),
  ]);
  if (bookings.status === 'fulfilled') {
    for (const item of bookings.value.items) {
      const lapsed = item.state === 'HELD' && Date.parse(item.expiresAt) <= now;
      const active = (item.state === 'CONFIRMED' || item.state === 'HELD') && !lapsed && Date.parse(item.endsAt) > now;
      (active ? upcoming : past).push({
        panel: 'room', key: 'room-' + item.bookingId, recordId: item.bookingId, time: item.startsAt,
        title: item.label, detail: lapsed ? 'Hold ended' : words(item.state),
      });
    }
  } else missing.push('bookings');
  if (visits.status === 'fulfilled') {
    for (const visit of visits.value.visits) {
      const active = Date.parse(visit.endsAt) > now && visit.members.some(item =>
        ['ARRIVED', 'PENDING_APPROVAL', 'EXPECTED'].includes(item.state));
      const member = visit.members[0];
      const title = visit.groupLabel ?? (visit.totalMembers > 1 ? visit.totalMembers + ' visitors' :
        guestLabel(member?.guestId ?? ''));
      const status = member && visit.totalMembers === 1 ? words(member.state) : visit.arrivalCount + ' arrived';
      (active ? upcoming : past).push({
        panel: 'invite', key: 'visit-' + visit.id, recordId: visit.id, title, time: visit.startsAt,
        detail: status + (visit.meetingPlaceId === 'lobby-a' ? ' · Tower A lobby' :
          visit.meetingPlaceId === 'cafe-a' ? ' · Courtyard café' : ''),
      });
    }
  } else missing.push('visitors');
  if (orders.status === 'fulfilled') {
    for (const order of orders.value.items) {
      const ended = ['DELIVERED', 'COLLECTED', 'EXPIRED', 'CANCELLED', 'REJECTED'].includes(order.status);
      (ended ? past : upcoming).push({
        panel: 'order', key: 'order-' + order.orderId, recordId: order.orderId, time: order.createdAt, order,
        title: order.fulfilment === 'DESK' ? 'Desk delivery' : 'Café pickup',
        detail: order.reviewOpen ? 'Under review' : orderStatus[order.status],
      });
    }
  } else missing.push('orders');
  const listings = events.status === 'fulfilled' ? events.value.items : [];
  const attending = new Set<string>();
  if (registrations.status === 'fulfilled') {
    for (const entry of registrations.value.items) {
      const event = listings.find(item => item.id === entry.eventId);
      const expired = entry.state === 'HELD' && Date.parse(entry.holdUntil) <= now;
      const active = !expired && ['CONFIRMED', 'HELD'].includes(entry.state);
      if (active) attending.add(entry.eventId);
      // The event catalogue omits past events. Never infer a date from a hold.
      const group = active && (event || events.status === 'rejected' ||
        (events.status === 'fulfilled' && events.value.nextCursor)) ? upcoming : past;
      group.push({
        panel: 'events', key: 'event-' + entry.id, recordId: entry.id, time: event?.startsAt,
        title: event?.title ?? 'Event registration', detail: expired ? 'Hold ended' : words(entry.state),
      });
    }
  } else missing.push('registrations');
  const byTime = (a: Moment, b: Moment) => (a.time ? Date.parse(a.time) : 0) - (b.time ? Date.parse(b.time) : 0);
  upcoming.sort(byTime);
  past.sort((a, b) => byTime(b, a));
  if (suggest && upcoming.length === 0 && !missing.length) {
    const nextEvent = listings.filter(event => !attending.has(event.id) && Date.parse(event.startsAt) > now)
      .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))[0];
    if (nextEvent) suggestions.push({
      panel: 'events', key: 'suggest-event', title: nextEvent.title, time: nextEvent.startsAt,
      detail: 'Campus event',
    });
    const available = await employee.bookings.slots({ from: new Date(now).toISOString() }).catch(() => undefined);
    const slot = available?.items.filter(item => item.availability === 'PUBLISHED' && item.remaining > 0 &&
      Date.parse(item.startsAt) > now).sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))[0];
    if (slot) suggestions.push({
      panel: 'room', key: 'suggest-room', title: slot.label, time: slot.startsAt,
      detail: 'Available to book',
    });
    suggestions.sort(byTime);
  }
  return model;
}
