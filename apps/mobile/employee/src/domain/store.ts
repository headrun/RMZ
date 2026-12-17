import { create } from 'zustand';

import { CONTACTS, MENU, ROOMS } from './fixtures';
import type { Activity, CampusState, MenuItem, Order, Parking } from './index';
import { campusDay, campusTime, validSlot } from './time';

function pickup(item: MenuItem, number: number, now: number): Order {
  return {
    number,
    item,
    outlet: 'Café Indigo',
    location: 'Ground floor · Tower B',
    placedAt: now,
    readyAt: now + 60_000,
    status: 'preparing',
  };
}

function initialData(signedIn: boolean, now: number) {
  const order = signedIn ? pickup(MENU[0], 284, now) : null;
  const parking: Parking | null = signedIn ? {
    bay: 'B1 • 118',
    level: 'B1',
    space: '118',
    plate: 'KA 05 MN 4821',
    enteredAt: now - 47 * 60_000,
  } : null;
  const history: Activity[] = order && parking ? [
    {
      id: 'order-1', kind: 'order', title: 'Order #284 confirmed',
      detail: `${order.item.name} · ${order.outlet}`, at: order.placedAt,
    },
    {
      id: 'parking-1', kind: 'parking', title: 'Parking recorded',
      detail: `Bay ${parking.bay} · Tower B`, at: parking.enteredAt,
    },
  ] : [];
  return {
    signedIn, order, parking, history,
    invitations: [], bookings: [], sosAt: null,
    notifications: history.map((entry) => ({ ...entry, read: false })),
  };
}

function record(state: CampusState, kind: Activity['kind'], title: string, detail: string, at: number) {
  const id = `${kind}-${state.history.length + 1}`;
  const event = { id, kind, title, detail, at };
  return {
    history: [event, ...state.history],
    notifications: [{ ...event, read: false }, ...state.notifications],
  };
}

function slotDetail(startsAt: number) {
  return `${campusDay(startsAt)} · ${campusTime(startsAt)}`;
}

// All changes stay in this instance. A fresh action set per session also
// invalidates deferred UI callbacks and order timers after sign-out.
export function createCampusStore(clock: () => number = Date.now) {
  return create<CampusState>()((set, get) => {
    function session(signedIn: boolean): CampusState {
      let nextOrderNumber = 285;
      const isCurrent = () => get().signOut === signOut;
      function signOut() {
        if (!signedIn || !isCurrent()) return false;
        set(session(false), true);
        return true;
      }

      function update(change: (s: CampusState, now: number) => Partial<CampusState> | null) {
        if (!signedIn || !isCurrent()) return false;
        const patch = change(get(), clock());
        if (!patch) return false;
        set(patch);
        return true;
      }

      return {
        ...initialData(signedIn, clock()),
        signOut,
        returnToDemo() {
          if (signedIn || !isCurrent()) return false;
          set(session(true), true);
          return true;
        },
        syncOrder: () => update((s, now) => {
          const order = s.order;
          if (!order || order.status !== 'preparing' || now < order.readyAt) return null;
          return {
            order: { ...order, status: 'ready' },
            ...record(s, 'order', `Order #${order.number} ready`, `Pick up at ${order.outlet}`, now),
          };
        }),
        placeOrder: (itemId) => update((s, now) => {
          const item = MENU.find((entry) => entry.id === itemId);
          if (!item || s.order) return null;
          const order = pickup(item, nextOrderNumber++, now);
          return {
            order,
            ...record(s, 'order', `Order #${order.number} confirmed`, `${item.name} · ${order.outlet}`, now),
          };
        }),
        collectOrder: () => update((s, now) => {
          const { order } = s;
          if (order?.status !== 'ready') return null;
          return {
            order: null,
            ...record(s, 'order', `Order #${order.number} collected`, `${order.item.name} · ${order.outlet}`, now),
          };
        }),
        invite: (contactId, startsAt) => update((s, now) => {
          const contact = CONTACTS.find((entry) => entry.id === contactId);
          if (!contact || !validSlot(startsAt, now)) return null;
          if (s.invitations.some((i) => i.contact.id === contactId && i.startsAt === startsAt)) return null;
          const id = `invite-${s.invitations.length + 1}`;
          return {
            invitations: [{ id, contact, startsAt }, ...s.invitations],
            ...record(s, 'invite', `Visit with ${contact.name}`, slotDetail(startsAt), now),
          };
        }),
        bookRoom: (roomId, startsAt) => update((s, now) => {
          const room = ROOMS.find((entry) => entry.id === roomId);
          if (!room || !validSlot(startsAt, now)) return null;
          // One employee cannot hold two simultaneous half-hour reservations.
          if (s.bookings.some((b) => b.startsAt === startsAt)) return null;
          const id = `room-${s.bookings.length + 1}`;
          return {
            bookings: [{ id, room, startsAt }, ...s.bookings],
            ...record(s, 'room', `${room.name} booked`, slotDetail(startsAt), now),
          };
        }),
        markRead: (id) => update((s) => {
          if (!s.notifications.some((n) => n.id === id && !n.read)) return null;
          return { notifications: s.notifications.map((n) => n.id === id ? { ...n, read: true } : n) };
        }),
        markAllRead: () => update((s) => {
          if (s.notifications.every((n) => n.read)) return null;
          return { notifications: s.notifications.map((n) => ({ ...n, read: true })) };
        }),
        startSos: () => update((s, now) => {
          if (s.sosAt !== null) return null;
          return { sosAt: now, ...record(s, 'sos', 'SOS demo started', 'No alert was sent', now) };
        }),
        endSos: () => update((s, now) => {
          if (s.sosAt === null) return null;
          return { sosAt: null, ...record(s, 'sos', 'SOS demo ended', 'No alert was sent', now) };
        }),
      };
    }

    return session(true);
  });
}

export const useCampus = createCampusStore();
