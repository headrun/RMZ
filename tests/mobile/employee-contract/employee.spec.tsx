import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react-native';
import { type ReactNode } from 'react';
import { AccessibilityInfo } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import QRCode from 'react-native-qrcode-svg';

import EmployeeLayout from '../../../apps/mobile/employee/app/_layout';
import { campusSlots, CONTACTS, EMPLOYEE, MENU, ROOMS, useCampus } from '../../../apps/mobile/employee/src/domain';

// These fixture journeys exercise the web preview. The installed entry has a
// separate contract for authentication, isolation, pass issuance and SOS.
jest.mock('expo-router', () => ({
  Slot: jest.requireActual<typeof import('../../../apps/mobile/employee/src/Entry.web')>(
    '../../../apps/mobile/employee/src/Entry.web',
  ).default,
}));

// Capture only the fictional demo inputs at the native QR rendering boundary.
jest.mock('react-native-qrcode-svg', () => ({ __esModule: true, default: jest.fn(() => null) }));

// Keep the real shell, sheets, accessibility gates, shared buttons and demo store.
// The Reanimated mock's scroll offset is a plain object. Supply the v4 accessor API.
jest.mock('react-native-reanimated', () => {
  const animation = jest.requireActual<typeof import('react-native-reanimated')>('react-native-reanimated/mock');
  return {
    ...animation,
    useReducedMotion: () => true,
    useScrollOffset: () => animation.useSharedValue(0),
    clamp: (value: number, min: number, max: number) => Math.min(Math.max(value, min), max),
  };
});
jest.mock('react-native-gesture-handler', () => ({
  GestureHandlerRootView: jest.requireActual<typeof import('react-native')>('react-native').View,
  GestureDetector: ({ children }: { children: ReactNode }) => children,
  usePanGesture: () => undefined,
}));

const metrics = {
  insets: { top: 0, left: 0, right: 0, bottom: 0 },
  frame: { x: 0, y: 0, width: 390, height: 844 },
};

beforeEach(() => {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  jest.spyOn(AccessibilityInfo, 'isReduceTransparencyEnabled').mockResolvedValue(true);
  useCampus.getState().signOut();
  useCampus.getState().returnToDemo();
});
afterEach(async () => {
  await cleanup();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

async function openEmployee() {
  await render(
    <SafeAreaProvider initialMetrics={metrics}>
      <EmployeeLayout />
    </SafeAreaProvider>,
  );
}

async function press(name: string | RegExp) {
  await fireEvent.press(screen.getByRole('button', { name }));
}

test('W-02 · a single accessible action opens a demo pass and isolates the sheet', async () => {
  // Worklets hands sheet dismissal back to React through a microtask.
  jest.useFakeTimers({ now: new Date('2027-04-01T08:00:29.000Z'), doNotFake: ['queueMicrotask'] });
  await openEmployee();
  await press('Show campus pass');
  const previous = jest.mocked(QRCode).mock.lastCall?.[0].value;
  expect(previous).toMatch(/^RMZ-DEMO-NO-ENTRY:\d+$/);
  expect(screen.getByRole('image', { name: /Demo QR code.*No gate access/ })).toBeTruthy();
  expect(screen.getByRole('timer', { name: 'Refreshes in 1 second' })).toBeTruthy();
  expect(screen.queryByRole('tab', { name: 'Me' })).toBeNull();
  await act(async () => { jest.advanceTimersByTime(1000); });
  const next = jest.mocked(QRCode).mock.lastCall?.[0].value;
  expect(next).toMatch(/^RMZ-DEMO-NO-ENTRY:\d+$/);
  expect(next).not.toEqual(previous);
  expect(screen.getByRole('timer', { name: 'Refreshes in 30 seconds' })).toBeTruthy();
  await press('Close');
  expect(await screen.findByRole('button', { name: 'Show campus pass' })).toBeTruthy();
  expect(screen.queryByRole('image', { name: /Demo QR code/, includeHiddenElements: true })).toBeNull();
});

test('W-15 · SOS is reachable from home and closing the simulation does not silently end it', async () => {
  await openEmployee();
  await press('SOS demo');
  expect(screen.getByText('This test sends no messages and contacts no responders.')).toBeTruthy();
  await press('Start SOS demo');
  expect(screen.getByText('Simulation running')).toBeTruthy();
  await press('Close');
  await press('SOS demo active');
  await press('End SOS demo');
  expect(screen.getByText('Simulation ended')).toBeTruthy();
  await press('Close');
  expect(screen.getByRole('button', { name: 'SOS demo' })).toBeTruthy();
  expect(useCampus.getState().history.filter(item => item.kind === 'sos')).toHaveLength(2);
});

test('PRD-37 · unread status and accessible actions stay in sync across notifications and history', async () => {
  await openEmployee();
  const [first] = useCampus.getState().notifications;
  await press('Notifications, 2 unread');
  await press('Mark as read: ' + first.title);
  expect(screen.getByText('1 unread')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Mark as read: ' + first.title })).toBeNull();
  await press('Mark all as read');
  expect(screen.getByText('All caught up')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Mark all as read' })).toBeNull();
  await press('Close');
  expect(screen.getByRole('button', { name: 'Notifications' })).toBeTruthy();
  await fireEvent.press(screen.getByRole('tab', { name: 'Activity' }));
  await fireEvent.press(screen.getByRole('tab', { name: 'Past' }));
  expect(screen.getByRole('tab', { name: 'Past', selected: true })).toBeTruthy();
  expect(screen.getByText(first.title)).toBeTruthy();
  expect(screen.queryByText(/Unread/)).toBeNull();
});

test('W-03 · the demo saves one invitation and disables the occupied arrival time', async () => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  await openEmployee();
  await press('Invite');
  const contact = CONTACTS[1];
  const slot = campusSlots()[2];
  await press(`${contact.name}, ${contact.company}`);
  await press(slot.label);
  await press('Create demo invite');
  expect(screen.getByText('Saved in Activity. No message was sent.')).toBeTruthy();
  await press('Done');
  await press(/^Visit with /);
  expect(screen.getByRole('tab', { name: 'Upcoming', selected: true })).toBeTruthy();
  expect(screen.getByText('Visit with ' + contact.name)).toBeTruthy();
  expect(screen.getByRole('header', { name: slot.day })).toBeTruthy();
  expect(screen.getByText(slot.time)).toBeTruthy();
  await press('Invite a guest');
  await press(`${contact.name}, ${contact.company}`);
  const taken = screen.getByRole('button', { name: slot.label + ', already invited', disabled: true });
  await fireEvent.press(taken);
  expect(useCampus.getState().invitations).toHaveLength(1);
  expect(screen.getByRole('button', { name: /already invited/, selected: false })).toBeTruthy();
});

test('PRD-20 · an expired room selection cannot silently move the booking to a later time', async () => {
  jest.useFakeTimers({ now: new Date('2027-04-01T03:24:00.000Z'), doNotFake: ['queueMicrotask'] });
  await openEmployee();
  await press('Book');
  expect(screen.getByRole('button', { name: 'Today · 9:00 AM', selected: true })).toBeTruthy();
  await act(async () => { jest.advanceTimersByTime(6 * 60_000); });
  expect(screen.getByText('That time has passed. Choose another time.')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Book demo room', disabled: true }));
  expect(useCampus.getState().bookings).toEqual([]);
  await press(ROOMS[1].name + ', ' + ROOMS[1].floor + ' · Seats ' + ROOMS[1].capacity);
  await press('Today · 9:30 AM');
  expect(screen.getByRole('button', { name: 'Book demo room', disabled: false })).toBeTruthy();
  expect(screen.queryByText('That time has passed. Choose another time.')).toBeNull();
});

test('W-02 · the live parking action and campus directory identify the same bay without tracking', async () => {
  await openEmployee();
  const parking = useCampus.getState().parking!;
  await press(/^Parking, .*Bay/);
  expect(screen.getByLabelText(`Level ${parking.level}, bay ${parking.space}`)).toBeTruthy();
  expect(screen.getByText('Demo route · Location tracking is off')).toBeTruthy();
  await press('Done');
  await press(/Your campus,/);
  expect(screen.getByText('Your parking · Bay ' + parking.space)).toBeTruthy();
  await press('Close');
  await fireEvent.press(screen.getByRole('tab', { name: 'Campus' }));
  expect(screen.getByRole('tab', { name: 'Campus', selected: true })).toBeTruthy();
  await press(/^Parking, Bay/);
  expect(screen.getByLabelText(`Level ${parking.level}, bay ${parking.space}`)).toBeTruthy();
});

test('PRD-13 · only the ready demo order can be collected, and a repeated tap cannot reorder', async () => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  await openEmployee();
  const initial = useCampus.getState().order!;
  await press(/^Order #.*Preparing$/);
  expect(screen.queryByRole('button', { name: 'Mark as collected' })).toBeNull();
  // Resume an overdue local demo order. The mounted root clock must process it.
  await act(async () => {
    useCampus.setState({ order: { ...initial, readyAt: Date.now() - 1 } });
  });
  await press('Mark as collected');
  expect(screen.getByText(`Order #${initial.number} collected`)).toBeTruthy();
  const checkout = screen.getByRole('button', { name: /^Place demo order/, disabled: true });
  await fireEvent.press(checkout);
  expect(useCampus.getState().order).toBeNull();
  const choice = MENU[1];
  await press(new RegExp('^' + choice.name + ','));
  expect(screen.getByText(/No payment is taken/)).toBeTruthy();
  await press('Place demo order · ₹' + choice.price);
  expect(screen.getByText('Demo order · No charge')).toBeTruthy();
  expect(useCampus.getState().order).toMatchObject({ item: choice, status: 'preparing' });
  expect(useCampus.getState().history.filter(item => item.title.endsWith('collected'))).toHaveLength(1);
});

test('A01-03 · cancel preserves activity, confirmed sign-out removes data and invalidates old actions', async () => {
  await openEmployee();
  await press('Book');
  await press('Book demo room');
  expect(screen.getByText('Saved in Activity. No real room was reserved.')).toBeTruthy();
  await press('Done');
  await fireEvent.press(screen.getByRole('tab', { name: 'Me' }));
  await press('Sign out');
  await press('Cancel');
  expect(screen.getByText(EMPLOYEE.name)).toBeTruthy();
  const old = useCampus.getState();
  expect(old.bookings).toHaveLength(1);
  await press('Sign out');
  await press('Sign out');
  expect(screen.getByText('You’re signed out')).toBeTruthy();
  expect(screen.queryByText(EMPLOYEE.name, { includeHiddenElements: true })).toBeNull();
  expect(screen.queryByRole('tab', { name: 'Me', includeHiddenElements: true })).toBeNull();
  expect(useCampus.getState()).toMatchObject({
    signedIn: false, order: null, parking: null, bookings: [], notifications: [], invitations: [], history: [], sosAt: null,
  });
  await press('Open demo');
  expect(screen.getByRole('tab', { name: 'Today', selected: true })).toBeTruthy();
  expect(old.signOut()).toBe(false);
  expect(old.markAllRead()).toBe(false);
  expect(old.startSos()).toBe(false);
  expect(screen.getByRole('button', { name: 'Notifications, 2 unread' })).toBeTruthy();
  expect(useCampus.getState().bookings).toEqual([]);
});

test('A01-03 · sign-out while the pass is open removes the sheet and stops QR refresh', async () => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  await openEmployee();
  await press('Show campus pass');
  expect(screen.getByRole('image', { name: /Demo QR code/ })).toBeTruthy();
  const renders = jest.mocked(QRCode).mock.calls.length;
  await act(async () => { useCampus.getState().signOut(); });
  await act(async () => { jest.advanceTimersByTime(31000); });
  expect(screen.queryByRole('image', { name: /Demo QR code/, includeHiddenElements: true })).toBeNull();
  expect(screen.queryByText(EMPLOYEE.name, { includeHiddenElements: true })).toBeNull();
  expect(jest.mocked(QRCode).mock.calls).toHaveLength(renders);
  expect(screen.getByRole('button', { name: 'Open demo' })).toBeTruthy();
});

test('Campus search filters local places, shows an empty state and retains the query after returning', async () => {
  await openEmployee();
  await fireEvent.press(screen.getByRole('tab', { name: 'Campus' }));
  await press('Open map');
  expect(screen.getByText('Illustrative map · Location tracking is off')).toBeTruthy();
  await press('Close');
  const search = screen.getByLabelText('Find a place or service');
  await fireEvent.changeText(search, '  GULMOHAR  ');
  expect(screen.queryByRole('button', { name: /^Parking,/ })).toBeNull();
  await press(/^Meeting rooms,/);
  expect(screen.getByText('Gulmohar')).toBeTruthy();
  await press('Close');
  expect(screen.getByDisplayValue('  GULMOHAR  ')).toBeTruthy();
  await fireEvent.changeText(search, 'unlisted');
  expect(screen.getByText('No places or services found.')).toBeTruthy();
  await press('Clear search');
  expect(screen.getByRole('button', { name: /^Parking,/ })).toBeTruthy();
});

test('An SOS interruption preserves the selected guest without sending an invitation', async () => {
  await openEmployee();
  await press('Invite');
  const guest = CONTACTS[1];
  const label = guest.name + ', ' + guest.company;
  await press(label);
  await press('Show campus pass');
  expect(screen.getByRole('image', { name: /Demo QR code/ })).toBeTruthy();
  await press('SOS demo');
  expect(screen.queryByRole('button', { name: label })).toBeNull();
  expect(screen.queryByRole('image', { name: /Demo QR code/, includeHiddenElements: true })).toBeNull();
  expect(screen.getByText('Simulation only')).toBeTruthy();
  await press('Close');
  expect(screen.getByRole('image', { name: /Demo QR code/ })).toBeTruthy();
  await press('Close');
  expect(screen.getByRole('button', { name: label, selected: true })).toBeTruthy();
  expect(useCampus.getState().invitations).toEqual([]);
  expect(useCampus.getState().sosAt).toBeNull();
});

test('The pass is available on every root tab, and Unread filters seen notifications', async () => {
  await openEmployee();
  for (const name of ['Campus', 'Activity', 'Me', 'Today']) {
    await fireEvent.press(screen.getByRole('tab', { name }));
    await press('Show campus pass');
    expect(screen.getByRole('image', { name: /Demo QR code.*No gate access/ })).toBeTruthy();
    await press('Close');
    expect(screen.getByRole('tab', { name, selected: true })).toBeTruthy();
  }
  await press('Notifications, 2 unread');
  await fireEvent.press(screen.getByRole('tab', { name: 'Unread' }));
  await press('Mark as read: Parking recorded');
  expect(screen.queryByText('Parking recorded')).toBeNull();
  await fireEvent.press(screen.getByRole('tab', { name: 'All' }));
  expect(screen.getByText('Parking recorded')).toBeTruthy();
});

test('Dismissal restores native accessibility focus to the current opener', async () => {
  await openEmployee();
  const focus = jest.spyOn(AccessibilityInfo, 'sendAccessibilityEvent').mockImplementation(() => {});
  const trigger = { isConnected: true, measure: jest.fn() };
  await fireEvent.press(screen.getByRole('button', { name: 'Show campus pass' }), { currentTarget: trigger });
  await press('Close');
  expect(focus).toHaveBeenCalledWith(trigger, 'focus');
  focus.mockClear();
  trigger.isConnected = false;
  await fireEvent.press(screen.getByRole('button', { name: 'Show campus pass' }), { currentTarget: trigger });
  await press('Close');
  expect(focus).not.toHaveBeenCalled();
});
