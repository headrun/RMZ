// Local Employee demo only. This module has no server contracts or device storage.
import type { Contact, MenuItem, Room } from './fixtures';

export type { Contact, MenuItem, Room } from './fixtures';
export { CONTACTS, demoPass, EMPLOYEE, MENU, ROOMS } from './fixtures';
export { campusDay, campusGreeting, campusSlots, campusTime } from './time';
export type { CampusSlot } from './time';
export { useCampusClock, useNow } from './hooks';
export { createCampusStore, useCampus } from './store';

export interface Order {
  number: number;
  item: MenuItem;
  outlet: string;
  location: string;
  placedAt: number;
  readyAt: number;
  status: 'preparing' | 'ready';
}

export interface Parking {
  bay: string;
  plate: string;
  level: string;
  space: string;
  enteredAt: number;
}

export interface Invitation {
  id: string;
  contact: Contact;
  startsAt: number;
}

export interface Booking {
  id: string;
  room: Room;
  startsAt: number;
}

export interface Activity {
  id: string;
  kind: 'order' | 'parking' | 'invite' | 'room' | 'sos' | 'pass';
  title: string;
  detail: string;
  at: number;
}

export interface Notification extends Activity {
  read: boolean;
}

export interface CampusState {
  signedIn: boolean;
  order: Order | null;
  parking: Parking | null;
  invitations: Invitation[];
  bookings: Booking[];
  notifications: Notification[];
  history: Activity[];
  sosAt: number | null;
  placeOrder: (itemId: string) => boolean;
  collectOrder: () => boolean;
  invite: (contactId: string, startsAt: number) => boolean;
  bookRoom: (roomId: string, startsAt: number) => boolean;
  markRead: (id: string) => boolean;
  markAllRead: () => boolean;
  startSos: () => boolean;
  endSos: () => boolean;
  signOut: () => boolean;
  returnToDemo: () => boolean;
  syncOrder: () => boolean;
}
