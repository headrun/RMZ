import assert from 'node:assert/strict';
import test from 'node:test';
import {
  campusDay,
  campusGreeting,
  campusSlots,
  campusTime,
  CONTACTS,
  createCampusStore,
  demoPass,
  EMPLOYEE,
  MENU,
  ROOMS,
} from '../src/domain';
import { schedulePickup } from '../src/domain/hooks';

const morning = Date.parse('2026-12-15T08:15:00+05:30');

test('home dates, time and greetings follow Bengaluru across a UTC day boundary', () => {
  const midnight = Date.parse('2026-12-14T18:30:00Z');
  assert.equal(campusDay(midnight - 1), 'Monday, 14 December');
  assert.equal(campusDay(midnight), 'Tuesday, 15 December');
  assert.equal(campusTime(midnight), '12:00 AM');
  assert.equal(campusTime(morning), '8:15 AM');
  assert.equal(campusGreeting(morning), 'Good morning');
  assert.equal(campusGreeting(Date.parse('2026-12-15T06:30:00Z')), 'Good afternoon');
  assert.equal(campusGreeting(Date.parse('2026-12-15T11:30:00Z')), 'Good evening');
});

test('the 30-second display payload is synthetic, anonymous and changes exactly on the boundary', () => {
  const first = demoPass(morning);
  assert.deepEqual(first, { payload: `RMZ-DEMO-NO-ENTRY:${morning / 30_000}`, secondsLeft: 30 });
  assert.deepEqual(demoPass(morning + 29_999), { ...first, secondsLeft: 1 });
  const next = demoPass(morning + 30_000);
  assert.equal(next.secondsLeft, 30);
  assert.notEqual(first.payload, next.payload);
});

test('timer emits a single ready transition at one minute and keeps the order until collection', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: morning });
  const store = createCampusStore(() => Date.now());
  const { order, parking, syncOrder, placeOrder, collectOrder } = store.getState();
  assert.equal(EMPLOYEE.name, 'Priya Sharma');
  assert.equal(parking?.bay, 'B1 • 118');
  assert.equal(parking?.plate, 'KA 05 MN 4821');
  assert.ok(order);
  assert.equal(order.number, 284);
  assert.equal(order.item.name, 'Flat white');
  assert.equal(order.outlet, 'Café Indigo');
  let changes = 0;
  const unsubscribe = store.subscribe(() => { changes += 1; });
  const cancel = schedulePickup(order.readyAt, syncOrder);
  t.mock.timers.tick(59_999);
  assert.equal(store.getState().order?.status, 'preparing');
  assert.equal(collectOrder(), false);
  assert.equal(placeOrder(MENU[1].id), false);
  assert.equal(changes, 0);
  t.mock.timers.tick(1);
  assert.equal(store.getState().order?.status, 'ready');
  assert.equal(store.getState().notifications[0].title, 'Order #284 ready');
  t.mock.timers.tick(24 * 60 * 60_000);
  assert.equal(syncOrder(), false);
  assert.equal(placeOrder(MENU[1].id), false);
  assert.equal(changes, 1);
  assert.equal(collectOrder(), true);
  assert.equal(collectOrder(), false);
  assert.equal(store.getState().order, null);
  assert.equal(placeOrder('unknown'), false);
  assert.equal(placeOrder(MENU[2].id), true);
  assert.equal(placeOrder(MENU[2].id), false);
  assert.equal(store.getState().order?.number, 285);
  assert.equal(store.getState().order?.status, 'preparing');
  assert.equal(store.getState().order?.item.name, MENU[2].name);
  cancel();
  unsubscribe();
});

test('pickup timer is disposable and an overdue order is reconciled immediately on remount', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: morning });
  const store = createCampusStore(() => Date.now());
  const { order, syncOrder } = store.getState();
  assert.ok(order);
  const cancel = schedulePickup(order.readyAt, syncOrder);
  cancel();
  t.mock.timers.tick(120_000);
  assert.equal(store.getState().order?.status, 'preparing');
  const dispose = schedulePickup(order.readyAt, syncOrder);
  assert.equal(store.getState().order?.status, 'ready');
  dispose();
});

test('future slots cross closing time and the calendar year in campus time', () => {
  const late = Date.parse('2026-12-31T17:15:00+05:30');
  assert.deepEqual(campusSlots(late).map((slot) => slot.label), [
    'Today · 5:30 PM', 'Tomorrow · 9:00 AM', 'Tomorrow · 9:30 AM',
  ]);
  const night = Date.parse('2026-12-31T23:59:59+05:30');
  const slots = campusSlots(night);
  assert.ok(slots.every((slot) => slot.startsAt > night && slot.day === 'Tomorrow'));
  assert.equal(slots[0].startsAt, Date.parse('2027-01-01T09:00:00+05:30'));
  const store = createCampusStore(() => night);
  assert.ok(store.getState().bookRoom(ROOMS[0].id, slots[0].startsAt));
  assert.ok(store.getState().invite(CONTACTS[0].id, slots[0].startsAt));
});

test('only known contacts and rooms can be scheduled, without duplicates or overlapping rooms', () => {
  let now = morning;
  const store = createCampusStore(() => now);
  const { invite, bookRoom } = store.getState();
  const [one, two, three] = campusSlots(now).map((slot) => slot.startsAt);
  assert.equal(invite('unknown', one), false);
  assert.equal(bookRoom('unknown', one), false);
  for (const invalid of [now, one - 30 * 60_000, one + 1, one + 2 * 86_400_000, NaN]) {
    assert.equal(invite(CONTACTS[0].id, invalid), false);
    assert.equal(bookRoom(ROOMS[0].id, invalid), false);
  }
  assert.equal(invite(CONTACTS[0].id, one), true);
  assert.equal(invite(CONTACTS[0].id, one), false);
  assert.equal(store.getState().invitations[0].contact.name, 'Ana Lopes');
  assert.equal(invite(CONTACTS[1].id, one), true);
  assert.equal(bookRoom(ROOMS[0].id, one), true);
  assert.equal(bookRoom(ROOMS[0].id, one), false);
  assert.equal(bookRoom(ROOMS[1].id, one), false);
  assert.equal(bookRoom(ROOMS[1].id, two), true);
  now = three;
  assert.equal(invite(CONTACTS[2].id, three), false);
  assert.equal(bookRoom(ROOMS[2].id, three), false);
  assert.equal(store.getState().bookings.length, 2);
  assert.equal(store.getState().invitations.length, 2);
});

test('SOS is an in-memory demo event and notification reads do not rewrite history', () => {
  const store = createCampusStore(() => morning);
  const { startSos, endSos, markRead, markAllRead } = store.getState();
  assert.equal(endSos(), false);
  assert.equal(startSos(), true);
  assert.equal(startSos(), false);
  const { notifications, history, sosAt } = store.getState();
  assert.equal(sosAt, morning);
  assert.equal(notifications[0].read, false);
  assert.equal(notifications[0].detail, 'No alert was sent');
  assert.equal(markRead('unknown'), false);
  assert.equal(markRead(notifications[0].id), true);
  assert.equal(markRead(notifications[0].id), false);
  assert.equal(markAllRead(), true);
  assert.equal(markAllRead(), false);
  assert.ok(store.getState().notifications.every((n) => n.read));
  assert.equal(store.getState().history, history);
  assert.equal(endSos(), true);
  assert.equal(endSos(), false);
  assert.equal(store.getState().sosAt, null);
  assert.equal(store.getState().notifications[0].read, false);
  const ids = store.getState().history.map((event) => event.id);
  assert.equal(new Set(ids).size, ids.length);
});

test('sign-out clears the session and prior callbacks cannot act in a new demo', () => {
  let now = morning;
  const store = createCampusStore(() => now);
  const another = createCampusStore(() => now);
  const prior = store.getState();
  const { startsAt } = campusSlots(now)[0];
  prior.startSos();
  prior.invite(CONTACTS[0].id, startsAt);
  prior.bookRoom(ROOMS[0].id, startsAt);
  prior.markAllRead();
  assert.equal(another.getState().sosAt, null);
  assert.equal(another.getState().invitations.length, 0);
  assert.equal(prior.signOut(), true);
  const out = store.getState();
  assert.equal(out.signedIn, false);
  assert.equal(out.sosAt, null);
  assert.equal(out.order, null);
  assert.equal(out.parking, null);
  assert.deepEqual(out.invitations, []);
  assert.deepEqual(out.bookings, []);
  assert.deepEqual(out.history, []);
  assert.deepEqual(out.notifications, []);
  assert.equal(out.invite(CONTACTS[1].id, startsAt), false);
  assert.equal(out.placeOrder(MENU[1].id), false);
  assert.equal(out.startSos(), false);
  assert.equal(out.signOut(), false);
  now += 600_000;
  assert.equal(out.returnToDemo(), true);
  assert.equal(out.returnToDemo(), false);
  const current = store.getState();
  assert.equal(current.signedIn, true);
  assert.equal(current.order?.number, 284);
  assert.equal(current.order?.placedAt, now);
  assert.equal(current.sosAt, null);
  assert.deepEqual(current.invitations, []);
  assert.deepEqual(current.bookings, []);
  assert.deepEqual(current.history.map((event) => event.kind), ['order', 'parking']);
  assert.ok(current.notifications.every((n) => !n.read));
  now += 60_000;
  assert.equal(prior.syncOrder(), false);
  assert.equal(prior.signOut(), false);
  assert.equal(prior.invite(CONTACTS[0].id, startsAt), false);
  assert.equal(store.getState(), current);
  assert.equal(current.syncOrder(), true);
});
