import { afterEach, expect, jest, test } from '@jest/globals';
import { createApiClient, type ApiRequest } from '@rmz/api-clients';
import { operations as ops, type OperationName, type Output } from '@rmz/contracts';
import { openEmployee, type Employee, type Pending } from '@rmz/employee-journeys';
import { createQuerySession } from '@rmz/query-hooks';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { type ComponentProps } from 'react';
import Commerce from '../index';
import { TestScope } from '../../tests/scope';

const sessions: Employee[] = [];
const iso = (offset: number) => new Date(Date.now() + offset).toISOString();
const after = () => iso(3_600_000);
const before = () => iso(-3_600_000);
const denied = Symbol('denied');
type Respond = (path: string, req: ApiRequest) => unknown;

// Exercise the employee controller, API validation and query scope against a
// synthetic transport. No admission or money-moving operation is permitted.
async function pilot(panel: ComponentProps<typeof Commerce>['panel'], respond: Respond, recordId?: string,
  navigation?: Pick<ComponentProps<typeof Commerce>, 'open' | 'onPage'>, observe = false) {
  const calls: ApiRequest[] = [];
  const open = new Map<string, Pending>();
  const identity = ops.getIdentitySession.example.output;
  const employmentId = 'employment-headrun';
  const resources = [employmentId, 'tower-a', 'outlet-a'];
  const grants = resources.map(resourceId => ({ ...identity.grants[0], resourceId,
    grantId: 'grant-' + resourceId, startsAt: before() }));
  let sequence = 0;
  const newId = () => 'pilot-testing-reference-' + ++sequence;

  function binding(index: number, operations: OperationName[]) {
    const grant = grants[index];
    const authority = {
      tenant: 'headrun', campus: 'headrun-pilot', resource: grant.resourceId, role: 'employee',
      principal: identity.uid, sessionId: identity.sessionId, grantId: grant.grantId,
      grantVersion: grant.version, permissions: operations.map(name => ops[name].permission),
    };
    const api = createApiClient({
      authority, correlationId: newId,
      async transport(req) {
        calls.push(req);
        const path = req.path.split('?')[0].slice('/api/v1'.length);
        const body = path === '/auth/session' ? { ...identity, grants, expiresAt: after() } : await respond(path, req);
        return { status: body === denied ? 403 : 200, headers: { 'x-correlation-id': req.headers['x-correlation-id'] }, body };
      },
    });
    return { api, authority, employmentId, parentGrantId: grants[0].grantId };
  }
  const tower = binding(1, ['listBookingSlots', 'getBookingSlot', 'createBookingHold', 'getBooking',
    'listMyBookings', 'cancelBooking', 'listDeliveryDestinations', 'listMyPaymentActivity', 'getPaymentBenefits']);
  const outlet = binding(2, ['listCampusOutlets', 'listMyFoodOrders', 'getOutletMenu', 'quoteFoodCart',
    'placeFoodOrder', 'getFoodOrder', 'getFoodPickupCode', 'getDeliveryProgress', 'listMyPaymentActivity', 'getPaymentBenefits']);
  const campus = binding(0, ['getIdentitySession', 'getHome', 'getPublication', 'submitSurveyResponse',
    'listActiveOffers', 'listRetailListings', 'listCampusEvents', 'registerForEvent', 'listMyEventRegistrations',
    'getEventRegistration', 'cancelEventRegistration', 'submitRating', 'getContentOperation', 'listMyPaymentActivity']);
  const reader = binding(2, ['getFoodOrder', 'getDeliveryProgress']);
  const outletObserver = observe ? createQuerySession(reader.authority, reader.api) : undefined;
  const employee = await openEmployee({
    identity: campus,
    domains: {
      'workplace-services': tower, bookings: tower, 'food-ordering': outlet,
    },
    actions: { getDeliveryProgress: outlet },
    payers: { FOOD: outlet, BOOKING: tower, EVENT: campus },
    newId, staffedHelp: 'Pilot desk', onLock: async () => { outletObserver?.close(); reader.api.close(); },
    journal: {
      ttlMs: 3_600_000,
      async reserve(ref) { open.set(ref.operationId, ref); return true; },
      async settle(ref) { open.delete(ref.operationId); },
    },
  });
  sessions.push(employee);
  await render(<TestScope><Commerce {...navigation} {...(outletObserver && { outletObserver })}
    employee={employee} panel={panel} recordId={recordId} close={() => {}} /></TestScope>);
  return { calls, employee, open, outletObserver };
}

afterEach(async () => {
  await cleanup();
  await Promise.all(sessions.splice(0).map(employee => employee.close()));
});

async function press(name: string | RegExp, role: 'button' | 'radio' = 'button') {
  await fireEvent.press(await screen.findByRole(role, { name }));
}

function food(path: string) {
  const outletId = 'outlet-a';
  switch (path) {
    case '/outlets': return { items: [{ outletId, name: 'Café', open: true, version: 12 }] };
    case '/me/food-orders': return { items: [] };
    case '/outlets/outlet-a/menu': return { ...ops.getOutletMenu.example.output, outletId };
    case '/outlets/outlet-a/carts': return { ...ops.quoteFoodCart.example.output, outletId, expiresAt: after() };
    case '/delivery-destinations': return { destinations: [{ destinationId: 'desk-a', label: 'Tower A' }], nextCursor: null };
    case '/orders': return { ...ops.placeFoodOrder.example.output, outletId, fulfilment: 'DESK' };
    case '/orders/meal-42/delivery': return { ...ops.getDeliveryProgress.example.output, state: 'AVAILABLE' };
    case '/orders/meal-42': return { ...ops.getFoodOrder.example.output, outletId, fulfilment: 'DESK' };
  }
}

test('E15–18 places only the quoted desk order, then reads the server receipt without a pickup shortcut', async () => {
  const { calls, open } = await pilot('order', food);
  await press(/View menu for Café/);
  await press('Add one Lunch');
  await press(/Review order/);
  await press(/Desk delivery/, 'radio');
  await press(/Simulate order/);
  await screen.findByText('Ready');
  expect(screen.getByText('meal-42')).toBeTruthy();
  expect(screen.queryByText('Show pickup code')).toBeNull();
  expect(calls.filter(c => c.method === 'POST').map(c => JSON.parse(c.body!))).toEqual([
    { expectedVersion: 12, lines: [{ sku: 'lunch', quantity: 1 }] },
    { cartId: 'cart-9', expectedVersion: 1, checkout: 'SELECT_METHOD', fulfilment: { mode: 'DESK', destinationId: 'desk-a' } },
  ]);
  expect(calls.every(c => c.headers['x-tenant-id'] === 'headrun' && c.headers['x-campus-id'] === 'headrun-pilot')).toBe(true);
  expect(open.size).toBe(0);
});

test.each(['available', 'unavailable', 'denied'])('E15 resolves a %s handoff before displaying Add and Review', async status => {
  let reads = 0;
  let finish!: (value: unknown) => void;
  const pending = new Promise<unknown>(resolve => { finish = resolve; });
  const { calls } = await pilot('order', path => {
    if (path === '/delivery-destinations' && ++reads === 1) return pending;
    return food(path);
  });
  await press(/View menu for Café/);
  await waitFor(() => expect(reads).toBe(1));
  expect(screen.queryByRole('button', { name: 'Add one Lunch' })).toBeNull();
  expect(screen.queryByRole('button', { name: /Review order/ })).toBeNull();
  await act(async () => {
    finish(status === 'denied' ? denied : status === 'available' ? food('/delivery-destinations') :
      Promise.reject(new Error('Destination service offline')));
  });
  if (status === 'denied') {
    await screen.findByText('This service is unavailable for your campus access.');
    expect(screen.queryByRole('button', { name: 'Add one Lunch' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Review order/ })).toBeNull();
    expect(calls.every(c => c.method === 'GET')).toBe(true);
    return;
  }
  await press('Add one Lunch');
  if (status === 'unavailable') {
    expect(screen.getByText(/Counter pickup is available/)).toBeTruthy();
    await press('Try desk delivery again');
  }
  await screen.findByRole('button', { name: 'Desk delivery' });
  await press('Review order · ₹200');
  await screen.findByRole('radio', { name: 'Counter pickup', checked: true });
  expect(calls.filter(c => c.method === 'POST').map(c => JSON.parse(c.body!))).toEqual([
    { expectedVersion: 12, lines: [{ sku: 'lunch', quantity: 1 }] },
  ]);
});

test('E15 a removed desk cannot silently change the basket to pickup after editing', async () => {
  let reads = 0;
  const { calls } = await pilot('order', path => path === '/delivery-destinations' && ++reads > 1
    ? { destinations: [], nextCursor: null } : food(path));
  await press(/View menu for Café/);
  await press('Desk delivery');
  await press('Add one Lunch');
  await press('Review order · ₹200');
  await screen.findByRole('button', { name: /Simulate order/, disabled: true });
  await press('Edit items');
  await screen.findByRole('button', { name: 'Review order · ₹200', disabled: true });
  await press('Counter pickup', 'radio');
  expect(screen.getByRole('button', { name: 'Review order · ₹200', disabled: false })).toBeTruthy();
  expect(calls.some(c => c.path.endsWith('/orders'))).toBe(false);
});

test.each(['available', 'unavailable', 'denied'])('E15 resolves a %s desk lookup before order confirmation', async status => {
  let reads = 0;
  let finish!: (value: unknown) => void;
  const pending = new Promise<unknown>(resolve => { finish = resolve; });
  const { calls } = await pilot('order', path => {
    if (path === '/delivery-destinations' && ++reads === 2) return pending;
    if (path === '/orders') return { ...ops.placeFoodOrder.example.output, outletId: 'outlet-a' };
    if (path === '/orders/meal-42') return { ...ops.getFoodOrder.example.output, outletId: 'outlet-a' };
    return food(path);
  });
  await press(/View menu for Café/);
  await screen.findByRole('button', { name: 'Desk delivery' });
  await press('Add one Lunch');
  await press(/Review order/);
  await screen.findByText('1 × Lunch');
  expect(reads).toBe(2);
  expect(screen.queryByRole('button', { name: /Simulate order/ })).toBeNull();
  expect(calls.some(c => c.path.endsWith('/orders'))).toBe(false);
  await act(async () => {
    finish(status === 'denied' ? denied : status === 'available' ? food('/delivery-destinations') :
      Promise.reject(new Error('Destination service offline')));
  });
  if (status === 'denied') {
    await screen.findByText('This service is unavailable for your campus access.');
    expect(screen.queryByRole('button', { name: /Simulate order/ })).toBeNull();
    expect(screen.queryByText(/Counter pickup is available/)).toBeNull();
    expect(calls.some(c => c.path.endsWith('/orders'))).toBe(false);
    return;
  }
  await screen.findByRole('radio', { name: 'Counter pickup', checked: true });
  if (status === 'available') {
    expect(screen.getByRole('radio', { name: 'Desk delivery · Tower A' })).toBeTruthy();
  } else {
    expect(screen.getByText(/Counter pickup is available/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try desk delivery again' })).toBeTruthy();
    expect(screen.queryByRole('radio', { name: /Desk delivery/ })).toBeNull();
  }
  await press(/Simulate order/);
  await screen.findByText('Ready');
  const orders = calls.filter(c => c.path.endsWith('/orders') && c.method === 'POST');
  expect(orders.map(c => JSON.parse(c.body!))).toEqual([
    { cartId: 'cart-9', expectedVersion: 1, checkout: 'SELECT_METHOD', fulfilment: { mode: 'PICKUP' } },
  ]);
});

test('E16 shows a pickup code only on request and discards it on refresh', async () => {
  const { calls } = await pilot('order', path => path.endsWith('/pickup-code') ?
    { ...ops.getFoodPickupCode.example.output, expiresAt: after() } : ops.getFoodOrder.example.output, 'meal-42');
  await screen.findByText('Ready');
  expect(calls.some(c => c.path.endsWith('/pickup-code'))).toBe(false);
  await press('Show pickup code');
  await screen.findByText('002156');
  expect(screen.getByText(/Show this test code only to the pilot counter/)).toBeTruthy();
  await press('Refresh');
  expect(screen.queryByText('002156')).toBeNull();
});

test('E23 a held receipt cannot imply confirmation, cancellation requires the current platform version', async () => {
  const slot = { ...ops.getBookingSlot.example.output, startsAt: after(), endsAt: iso(7_200_000) };
  let result: Output<'getBooking'>['booking'];
  const { calls } = await pilot('room', (path, req) => {
    switch (path) {
      case '/booking-slots': return { items: [slot] };
      case '/bookings': return { items: [] };
      case '/booking-slots/slot-21': return slot;
      case '/booking-holds':
        result = ops.createBookingHold.output.parse({ ...ops.createBookingHold.example.output,
          bookingId: JSON.parse(req.body!).bookingId, expiresAt: after(), startsAt: slot.startsAt, endsAt: slot.endsAt });
        return result;
      default:
        if (path.endsWith('/cancel')) {
          result = ops.cancelBooking.output.parse({ ...ops.cancelBooking.example.output, bookingId: result.bookingId,
            slotId: result.slotId, resourceId: result.resourceId, label: result.label, kind: result.kind,
            startsAt: result.startsAt, endsAt: result.endsAt, recovery: 'NONE_DUE', version: 2 });
          return result;
        }
        return { booking: result };
    }
  });
  await press(/Review booking for/);
  await press('Simulate booking');
  await screen.findByText('Booking · Held');
  expect(JSON.parse(calls.find(c => c.path.endsWith('/booking-holds'))!.body!).checkout).toBe('SELECT_METHOD');
  expect(screen.queryByText('Booking · Confirmed')).toBeNull();
  await press('Cancel booking');
  expect(calls.filter(c => c.method === 'POST')).toHaveLength(1);
  await press('Confirm cancellation');
  await screen.findByText('Booking · Cancelled');
  expect(JSON.parse(calls.find(c => c.path.endsWith('/cancel'))!.body!)).toEqual({ expectedVersion: 1 });
});

test('E28 re-reads a free registration before showing the pass instruction', async () => {
  const event = { ...ops.listCampusEvents.example.output.items[0], pricePaise: 0, salesOpenAt: before(), salesCloseAt: after(),
    startsAt: after(), endsAt: iso(7_200_000) };
  const visits: string[] = [];
  const { calls } = await pilot('events', (path, req) => {
    if (path === '/events') return { items: [event] };
    if (req.method === 'POST') return { ...ops.registerForEvent.example.output, pricePaise: 0, holdUntil: after() };
    if (path === '/registrations') return { items: [] };
    return { ...ops.getEventRegistration.example.output, pricePaise: 0 };
  }, undefined, { open: panel => visits.push(panel) });
  await press(/Review registration for/);
  await press('Simulate registration');
  await screen.findByText('Registration · Confirmed');
  expect(screen.getByText(/Use your campus pass/)).toBeTruthy();
  await press('Show campus pass');
  expect(visits).toEqual(['pass']);
  expect(calls.filter(call => call.path.endsWith('/registrations/reg-42')).length).toBeGreaterThan(0);
});

function content(path: string) {
  const live = { startsAt: before(), endsAt: after() };
  const offer = { ...ops.listActiveOffers.example.output.items[0], ...live };
  const poll = { ...ops.getHome.example.output.items[1], ...live };
  switch (path) {
    case '/home': return { ...ops.getHome.example.output, refreshAt: after(), items: [poll] };
    case '/publications/vote-1': return poll;
    case '/publications/vote-1/responses': return ops.submitSurveyResponse.example.output;
    case '/offers': return { items: [offer] };
    case '/publications/deal-1': return offer;
    case '/retail-listings': return { items: [{ ...ops.listRetailListings.example.output.items[0], ...live }] };
  }
}

test('E20 loads outlet terms from the current publication, without a redemption command', async () => {
  const { calls } = await pilot('retail', content);
  await press(/View offer/);
  await screen.findByText('One per order');
  expect(calls.some(req => req.path.endsWith('/publications/deal-1'))).toBe(true);
  expect(calls.every(req => req.method === 'GET')).toBe(true);
});

test('E30 records a reviewed poll choice, presents the receipt and removes the submit control', async () => {
  const { calls } = await pilot('community', content);
  await press(/Open poll/);
  await press('Art', 'radio');
  await press('Submit vote');
  await screen.findByText('response-1');
  expect(screen.queryByText('Submit vote')).toBeNull();
  expect(calls.filter(c => c.method === 'POST').map(c => JSON.parse(c.body!))).toEqual([
    { expectedVersion: 2, answers: [{ questionId: 'q1', choiceId: 'c2' }] },
  ]);
});

test('E30 retains the journal reference and blocks duplicate votes on a dropped response', async () => {
  const { calls, open } = await pilot('community', path => {
    if (path.endsWith('/responses')) throw new Error('simulated lost reply');
    return content(path);
  }, 'vote-1');
  await press('Art', 'radio');
  await press('Submit vote');
  await screen.findByText(/Confirmation is pending/);
  expect(screen.queryByText('Submit vote')).toBeNull();
  expect(calls.filter(c => c.method === 'POST')).toHaveLength(1);
  expect(open.size).toBe(1);
  expect(screen.queryByText('Vote recorded')).toBeNull();
});

test('Late community details cannot replace the next panel', async () => {
  let resolve!: (value: unknown) => void;
  const pending = new Promise<unknown>(done => { resolve = done; });
  const { employee } = await pilot('community', path => path === '/publications/vote-1' ? pending : content(path), 'vote-1');
  await screen.rerender(<Commerce employee={employee} panel="retail" close={() => {}} />);
  await screen.findByText('Morning special');
  await act(async () => { resolve(content('/publications/vote-1')); });
  expect(screen.queryByText('Submit vote')).toBeNull();
});

test('A denied receipt refresh removes both the last status and the pickup action', async () => {
  let allowed = true;
  await pilot('order', () => allowed ? ops.getFoodOrder.example.output : denied, 'meal-42');
  await screen.findByText('Ready');
  allowed = false;
  await press('Refresh');
  await screen.findByText(/unavailable for your campus access/);
  expect(screen.queryByText('meal-42')).toBeNull();
  expect(screen.queryByText('Show pickup code')).toBeNull();
});

test('Closing the authenticated session hides the ballot immediately', async () => {
  const { employee } = await pilot('community', content, 'vote-1');
  await press('Art', 'radio');
  await act(async () => { await employee.close(); });
  expect(screen.queryByText('Art')).toBeNull();
  expect(screen.queryByText('Submit vote')).toBeNull();
});

test('E16 opening the mapped café or help from a receipt conceals the code and sends no commands', async () => {
  const visits: unknown[] = [];
  const { calls } = await pilot('order', path => path.endsWith('/pickup-code') ?
    { ...ops.getFoodPickupCode.example.output, outletId: 'outlet-a', expiresAt: after() } :
    { ...ops.getFoodOrder.example.output, outletId: 'outlet-a' }, 'meal-42',
  { open: (...args) => visits.push(args) });
  await press('Show pickup code');
  await screen.findByText('002156');
  await press('Directions to outlet');
  expect(screen.queryByText('002156')).toBeNull();
  await press('Get help');
  expect(visits).toEqual([['directions', 'cafe-a'], ['help']]);
  expect(calls.every(req => req.method === 'GET')).toBe(true);
});

function survey(path: string) {
  const item = { ...ops.getHome.example.output.items[1], startsAt: before(), endsAt: after(), title: 'Shuttle survey',
    content: { kind: 'SURVEY', questions: ['Morning route?', 'Return route?'].map((prompt, index) => ({
      prompt, questionId: 'q' + index, choices: [{ choiceId: 'a', label: 'East' }, { choiceId: 'b', label: 'West' }],
    })) } };
  if (path === '/home') return { ...ops.getHome.example.output, refreshAt: after(), items: [item] };
  if (path === '/publications/vote-1') return item;
  return content(path);
}

test('E30 header Back preserves survey answers and leaving explicitly discards them without submitting', async () => {
  let back!: () => void;
  const { calls } = await pilot('community', survey, undefined, { onPage: (_title, handler) => {
    back = handler;
    return () => {};
  } });
  await press(/Take survey/);
  await press('East', 'radio');
  await press('Next question');
  expect(screen.getByText('Question 2 of 2')).toBeTruthy();
  await press('West', 'radio');
  await press('Leave survey');
  await press('Continue survey');
  expect(screen.getByRole('radio', { name: 'West', checked: true })).toBeTruthy();
  await act(async () => back());
  expect(screen.getByRole('radio', { name: 'East', checked: true })).toBeTruthy();
  await act(async () => back());
  await press('Discard answers');
  await press(/Take survey/);
  await screen.findByText('Question 1 of 2');
  expect(screen.queryByRole('radio', { checked: true })).toBeNull();
  expect(calls.every(call => call.method === 'GET')).toBe(true);
});

test('E30 the last answer requires an explicit submit and the server acknowledges one complete survey', async () => {
  const { calls } = await pilot('community', survey, 'vote-1');
  await press('East', 'radio');
  await press('Next question');
  await press('West', 'radio');
  await press('Previous question');
  await press('West', 'radio');
  await press('Next question');
  expect(calls.every(call => call.method === 'GET')).toBe(true);
  await press('Submit response');
  await screen.findByText('Response recorded');
  expect(calls.filter(req => req.method === 'POST').map(req => JSON.parse(req.body!))).toEqual([
    { expectedVersion: 2, answers: [{ questionId: 'q0', choiceId: 'b' }, { questionId: 'q1', choiceId: 'b' }] },
  ]);
});

test('E15 reorder reads the completed receipt, clips current stock and re-quotes at the current menu version only on review', async () => {
  const outletId = 'outlet-a';
  const order = { ...ops.listMyFoodOrders.example.output.items[0], outletId, status: 'DELIVERED', fulfilment: 'DESK' };
  const { calls } = await pilot('order', path => {
    switch (path) {
      case '/me/food-orders': return { items: [order] };
      case '/orders/meal-42': return { ...order, lines: [
        { sku: 'lunch', pricePaise: 20000, quantity: 4 },
        { sku: 'wrap', pricePaise: 10000, quantity: 2 },
        { sku: 'old', pricePaise: 10000, quantity: 1 },
      ] };
      case '/outlets/outlet-a/menu': return { ...ops.getOutletMenu.example.output, outletId, version: 16, items: [
        { sku: 'lunch', name: 'Lunch', pricePaise: 21000, stock: 2 },
        { sku: 'wrap', name: 'Wrap', pricePaise: 9000, stock: 0 },
        { sku: 'new', name: 'Other dish', pricePaise: 30000, stock: 16 },
      ] };
      case '/outlets/outlet-a/carts': return { ...ops.quoteFoodCart.example.output, outletId, menuVersion: 16,
        lines: [{ sku: 'lunch', pricePaise: 21000, quantity: 2 }], grossPaise: 42000, expiresAt: after() };
      default: return food(path);
    }
  });
  await press('Reorder');
  await screen.findByText(/Some items or quantities are unavailable/);
  expect(screen.queryByText('Wrap')).toBeNull();
  expect(screen.queryByText('Other dish')).toBeNull();
  expect(screen.getByText('₹210')).toBeTruthy();
  expect(calls.every(req => req.method === 'GET')).toBe(true);
  await press('Review order · ₹420');
  await screen.findByText('Checkout');
  expect(screen.getByRole('radio', { name: 'Counter pickup', checked: true })).toBeTruthy();
  expect(calls.filter(req => req.method === 'POST').map(req => JSON.parse(req.body!))).toEqual([
    { expectedVersion: 16, lines: [{ sku: 'lunch', quantity: 2 }] },
  ]);
});

test.each(['closed', 'other menu', 'review', 'sold out'])('E15 refuses to reorder if the outlet or item is unavailable (%s)', async reason => {
  const outletId = 'outlet-a';
  const order = { ...ops.getFoodOrder.example.output, outletId, status: 'COLLECTED' };
  let seen = false;
  const { calls } = await pilot('order', path => {
    if (path === '/orders/meal-42') {
      const reviewOpen = seen && reason === 'review';
      seen = true;
      return { ...order, reviewOpen };
    }
    if (path === '/outlets') return { items: [{ outletId, name: 'Café', version: 4, open: reason !== 'closed' }] };
    return { ...ops.getOutletMenu.example.output, outletId: reason === 'other menu' ? 'outlet-b' : outletId,
      items: [{ sku: 'lunch', name: 'Lunch', pricePaise: 20000, stock: reason === 'sold out' ? 0 : 1 }] };
  }, order.orderId);
  await press('Reorder');
  await screen.findByText('Order unavailable');
  expect(screen.queryByText(/Review order/)).toBeNull();
  expect(calls.every(req => req.method === 'GET')).toBe(true);
});

test('E18 a ready order shows the verified milestones without inventing preparation, runner events or times', async () => {
  await pilot('order', food, 'meal-42');
  await screen.findByText('Awaiting delivery');
  expect(screen.getByText('Order placed')).toBeTruthy();
  expect(screen.getByText('Accepted')).toBeTruthy();
  expect(screen.queryByText('Preparing')).toBeNull();
  expect(screen.queryByText('Out for delivery')).toBeNull();
  expect(screen.queryByText('Reorder')).toBeNull();
});

test('E23 cancelling a shower re-reads history, showing only other confirmed unexpired reservations', async () => {
  const base = { ...ops.confirmBooking.example.output, startsAt: after(), endsAt: iso(7_200_000) };
  const shower = { ...base, kind: 'SHOWER', label: 'Shower', resourceId: 'shower-a' };
  const cancelled = { ...ops.cancelBooking.example.output, bookingId: shower.bookingId, slotId: shower.slotId,
    resourceId: shower.resourceId, kind: shower.kind, label: shower.label, version: 3 };
  let done = false;
  const { calls } = await pilot('room', path => {
    if (path.endsWith('/cancel')) { done = true; return cancelled; }
    if (path === '/bookings') return { items: [
      shower,
      { ...base, bookingId: 'gym', label: 'Fitness studio', kind: 'GYM' },
      { ...base, bookingId: 'locker', label: 'Locker L12', kind: 'LOCKER' },
      { ...base, bookingId: 'past', label: 'Yesterday', startsAt: iso(-7_200_000), endsAt: before() },
      { ...ops.createBookingHold.example.output, bookingId: 'tentative', label: 'On hold', expiresAt: after() },
      { ...cancelled, bookingId: 'other', label: 'Already cancelled' },
    ] };
    return { booking: done ? cancelled : shower };
  }, shower.bookingId);
  await press('Cancel booking');
  expect(screen.queryByText('Still confirmed')).toBeNull();
  await press('Confirm cancellation');
  await screen.findByText('Still confirmed');
  expect(screen.getByText('Fitness studio')).toBeTruthy();
  expect(screen.getByText('Locker L12')).toBeTruthy();
  expect(screen.getAllByText('Shower')).toHaveLength(1);
  expect(screen.queryByText(/Yesterday|On hold|Already cancelled/)).toBeNull();
  expect(calls.at(-1)?.path).toEqual('/api/v1/bookings');
  expect(calls.filter(req => req.method === 'POST')).toHaveLength(1);
});

test('The pilot pass and SOS overlays discard pickup codes until explicitly requested again', async () => {
  const { employee, calls } = await pilot('order', path => path.endsWith('/pickup-code') ?
    { ...ops.getFoodPickupCode.example.output, expiresAt: after() } : ops.getFoodOrder.example.output, 'meal-42');
  await press('Show pickup code');
  await screen.findByText('002156');
  for (const active of [false, true]) {
    await screen.rerender(<Commerce employee={employee} panel="order" recordId="meal-42" active={active} close={() => {}} />);
    expect(screen.queryByText('002156')).toBeNull();
  }
  expect(screen.getByText('Show pickup code')).toBeTruthy();
  expect(calls.filter(call => call.path.endsWith('/pickup-code'))).toHaveLength(1);
});

test('E18 shows the reported kitchen and runner times for a desk order, without a pickup or rating control', async () => {
  const order = { ...ops.getFoodOrder.example.output, outletId: 'outlet-a', fulfilment: 'DESK',
    timeline: [
      { status: 'ACCEPTED', at: '2026-12-15T06:05:00Z' },
      { status: 'PREPARING', at: '2026-12-15T06:07:00Z' },
      { status: 'READY', at: '2026-12-15T06:17:00Z' },
    ] };
  const { calls } = await pilot('order', path => path.endsWith('/delivery') ?
    ops.getDeliveryProgress.example.output : order, order.orderId);
  await screen.findByText('Out for delivery');
  expect(screen.getByText('Preparing')).toBeTruthy();
  expect(screen.getByText('11:37 IST')).toBeTruthy();
  expect(screen.getByText(/Updated .*12:32/)).toBeTruthy();
  expect(screen.queryByText('Show pickup code')).toBeNull();
  expect(screen.queryByText('Send rating')).toBeNull();
  expect(calls.filter(c => c.path.endsWith('/delivery'))).toHaveLength(1);
  expect(calls.every(c => c.method === 'GET')).toBe(true);
});

test('E15 checkout resolves the original unpaid order, then re-reads without placing a second order', async () => {
  let paid = false;
  const { calls } = await pilot('order', path => {
    if (path === '/payment-activity') return { items: [] };
    if (path === '/payment-benefits') return { vouchers: [], availablePoints: 0 };
    return { ...ops.getFoodOrder.example.output, outletId: 'outlet-a', status: paid ? 'READY' : 'AWAITING_FUNDING' };
  }, 'meal-42');
  await press('Choose payment and benefits');
  await screen.findByText('Review payment');
  expect(screen.getByText('Estimated total')).toBeTruthy();
  expect(calls.find(c => c.path.includes('payment-benefits'))?.path).toContain('sourceId=meal-42');
  expect(calls.find(c => c.path.includes('payment-benefits'))?.path).toContain('sourceType=FOOD');
  paid = true;
  await press('Back to order');
  await screen.findByText('Show pickup code');
  expect(screen.queryByText('Choose payment and benefits')).toBeNull();
  expect(calls.every(c => c.method === 'GET')).toBe(true);
});

test.each(['recorded', 'pending', 'disputed'])('E18 a meal rating uses fresh proof with a trimmed sample comment (%s)', async state => {
  let dispute = false;
  const { calls, open } = await pilot('order', path => {
    if (path === '/ratings') {
      if (state === 'pending') throw new Error('dropped acknowledgement');
      return ops.submitRating.example.output;
    }
    return { ...ops.getFoodOrder.example.output, outletId: 'outlet-a', status: 'COLLECTED', reviewOpen: dispute };
  }, 'meal-42');
  await press('Send rating');
  expect(calls.every(call => call.method === 'GET')).toBe(true);
  await press('4 stars', 'radio');
  await fireEvent.changeText(screen.getByLabelText('Add a comment (optional)'), '  Warm lunch  ');
  dispute = state === 'disputed';
  await press('Send rating');
  if (dispute) {
    await screen.findByText(/This action is no longer available/);
    expect(calls.every(call => call.method === 'GET')).toBe(true);
    return;
  }
  await screen.findByText(state === 'pending' ? /Confirmation is pending/ : /Rating recorded/);
  expect(screen.queryByText('Send rating')).toBeNull();
  expect(open.size).toBe(state === 'pending' ? 1 : 0);
  expect(calls.filter(c => c.method === 'POST').map(c => JSON.parse(c.body!))).toEqual([
    { kind: 'OUTLET', evidenceId: 'meal-42', score: 4, comment: 'Warm lunch' },
  ]);
  expect(calls.filter(c => c.path.endsWith('/orders/meal-42'))).toHaveLength(2);
});

test('E23 room time, capacity, access and equipment filters intersect and can be cleared', async () => {
  const items = ['Jacaranda · 6 seats', 'Gulmohar · 10 seats · Screen · Step-free', 'Amaltas · 4 seats · Whiteboard']
    .map((label, index) => ({ ...ops.getBookingSlot.example.output, kind: 'MEETING_ROOM', slotId: 'room-' + index, label,
      startsAt: '2080-12-16T0' + (index === 2 ? '8' : '4') + ':30:00Z', endsAt: '2080-12-16T09:30:00Z' }));
  const { calls } = await pilot('room', () => ({ items }));
  await press('6+ seats');
  expect(screen.queryByText(/Amaltas/)).toBeNull();
  await fireEvent.press(screen.getByRole('checkbox', { name: 'Step-free' }));
  expect(screen.queryByText(/Jacaranda/)).toBeNull();
  expect(screen.getByText(/Gulmohar/)).toBeTruthy();
  await press('14:00');
  expect(screen.getByText('No matching rooms')).toBeTruthy();
  await press('Clear filters');
  await fireEvent.press(screen.getByRole('checkbox', { name: 'Whiteboard' }));
  expect(screen.queryByText(/Gulmohar/)).toBeNull();
  await press(/Review booking for Amaltas/);
  expect(calls.every(c => c.method === 'GET')).toBe(true);
});

test('E23 a legacy reservation opens a help draft only and cannot be cancelled or paid', async () => {
  const legacy = ops.listMyBookings.example.output.items[1];
  const visits: unknown[] = [];
  const { calls } = await pilot('room', () => ({ booking: legacy }), legacy.bookingId,
    { open: (...args) => visits.push(args) });
  await press('Ask for help with this booking');
  expect(visits).toEqual([['help', 'booking-' + legacy.bookingId]]);
  expect(screen.queryByText('Cancel booking')).toBeNull();
  expect(screen.queryByText('Choose payment and benefits')).toBeNull();
  expect(calls.every(c => c.method === 'GET')).toBe(true);
});

test('E23 gym, locker and shower require three independent, server-verified confirmations', async () => {
  const start = Date.UTC(2080, 11, 16, 11, 30);
  const at = (minutes: number) => new Date(start + minutes * 60_000).toISOString();
  const base = { ...ops.getBookingSlot.example.output, startsAt: at(0), pricePaise: 0 };
  const gym = { ...base, label: 'Fitness studio', kind: 'GYM', slotId: 'gym-slot', resourceId: 'gym-a', endsAt: at(60) };
  const locker = { ...base, label: 'Locker L18 · Large', kind: 'LOCKER', slotId: 'locker-slot', resourceId: 'locker-l18', endsAt: at(90) };
  const shower = { ...base, label: 'Step-free shower', kind: 'SHOWER', slotId: 'shower-slot', resourceId: 'shower-a',
    startsAt: at(60), endsAt: at(75) };
  const items = [gym, locker, shower];
  const confirmed = new Map<string, unknown>();
  const { calls } = await pilot('room', (path, req) => {
    if (path === '/booking-slots') return { items };
    if (path.startsWith('/booking-slots/')) return items.find(item => path.endsWith('/' + item.slotId));
    if (path === '/booking-holds') {
      const { slotId, bookingId } = JSON.parse(req.body!);
      const { label, kind, resourceId, startsAt, endsAt } = items.find(item => item.slotId === slotId)!;
      const visit = { bookingId, slotId, label, kind, resourceId, startsAt, endsAt, pricePaise: 0 };
      confirmed.set('/bookings/' + bookingId, { ...ops.confirmBooking.example.output, ...visit });
      return { ...ops.createBookingHold.example.output, ...visit, expiresAt: after() };
    }
    return { booking: confirmed.get(path) };
  });
  await press(/Review booking for Fitness studio/);
  await press('Reserve a locker');
  await press(/Locker L18 · Large · 17:00/, 'radio');
  await press('Add a shower');
  await press(/Step-free shower · 18:00/, 'radio');
  expect(calls.every(c => c.method === 'GET')).toBe(true);
  await press('Simulate booking');
  await press('Review Locker L18 · Large');
  expect(screen.getByText('Large')).toBeTruthy();
  expect(calls.filter(c => c.method === 'POST')).toHaveLength(1);
  await press('Simulate booking');
  await press('Review Step-free shower');
  expect(calls.filter(c => c.method === 'POST')).toHaveLength(2);
  await press('Simulate booking');
  await screen.findByText('Booking · Confirmed');
  expect(screen.queryByText('Finish planning your visit')).toBeNull();
  expect(calls.filter(c => c.method === 'POST').map(c => JSON.parse(c.body!).slotId)).toEqual(items.map(item => item.slotId));
  expect(confirmed.size).toBe(3);
});

test('E28 a paid ticket requires verified funding before a pass or venue directions are offered', async () => {
  const event = { ...ops.listCampusEvents.example.output.items[0], pricePaise: 15000, venueId: 'courtyard',
    salesOpenAt: before(), salesCloseAt: after(), startsAt: after(), endsAt: iso(7_200_000) };
  const hold = { ...ops.registerForEvent.example.output, holdUntil: after(), pricePaise: event.pricePaise };
  let funded = false;
  const visits: unknown[] = [];
  const { calls } = await pilot('events', path => {
    if (path === '/events') return { items: [event] };
    if (path === '/payment-activity') return { items: [] };
    return funded ? { ...hold, state: 'CONFIRMED', funding: 'CONFIRMED', version: hold.version + 1 } : hold;
  }, undefined, { open: (...args) => visits.push(args) });
  await press(/Review registration for/);
  expect(screen.getByText('Cancellation terms')).toBeTruthy();
  expect(screen.getByText(/before admission/)).toBeTruthy();
  expect(calls.every(c => c.method === 'GET')).toBe(true);
  await press('Hold ticket · ₹150');
  await screen.findByText('Registration · Held');
  expect(screen.queryByText('Show campus pass')).toBeNull();
  expect(screen.queryByText('Directions to event')).toBeNull();
  await press('Choose payment method');
  await screen.findByText('Review payment');
  funded = true;
  await press('Back to registration');
  await press('Directions to event');
  await press('Show campus pass');
  expect(visits).toEqual([['directions', 'courtyard'], ['pass']]);
  expect(screen.queryByText('Choose payment method')).toBeNull();
  expect(screen.queryByText('Send rating')).toBeNull();
  expect(calls.filter(c => c.method === 'POST').map(c => JSON.parse(c.body!))).toEqual([
    { eventId: event.id, expectedVersion: event.version },
  ]);
});

test.each(['ADMITTED', 'CONFIRMED', 'OTHER'])('E30 a gallery only accepts evidence of admission to the pictured event (%s)', async eligibility => {
  const gallery = { ...ops.getHome.example.output.items[0], id: 'gallery-1', title: 'Pilot preview',
    startsAt: before(), endsAt: after(), content: {
      kind: 'GALLERY', eventId: 'event-42',
      photos: [{ assetId: 'pilot-event', alt: 'Campus stage' }, { assetId: 'pilot-coffee', alt: 'Coffee break' },
        { assetId: 'not-available', alt: 'Unpublished picture' }],
    } };
  const entry = { ...ops.getEventRegistration.example.output, eventId: eligibility === 'OTHER' ? 'other-event' : 'event-42',
    state: eligibility === 'CONFIRMED' ? 'CONFIRMED' : 'ADMITTED' };
  const { calls } = await pilot('community', path => {
    if (path === '/publications/gallery-1') return gallery;
    if (path === '/registrations') return { items: [entry] };
    if (path === '/registrations/reg-42') return entry;
    if (path === '/ratings') return ops.submitRating.example.output;
    throw new Error('Unexpected request');
  }, 'gallery-1');
  await screen.findByRole('image', { name: 'Campus stage' });
  await press('View photo 2, Coffee break');
  expect(screen.getByRole('image', { name: 'Coffee break' })).toBeTruthy();
  await press('View photo 3, Unpublished picture');
  expect(screen.getByText('Photo unavailable')).toBeTruthy();
  expect(screen.getByText('Unpublished picture')).toBeTruthy();
  if (eligibility !== 'ADMITTED') {
    await screen.findByText(/ratings are available to attendees/);
    expect(screen.queryByText('Send rating')).toBeNull();
    expect(calls.every(c => c.method === 'GET')).toBe(true);
    return;
  }
  await press('5 stars', 'radio');
  await press('Send rating');
  await screen.findByText(/Rating recorded/);
  expect(calls.filter(c => c.method === 'POST').map(c => JSON.parse(c.body!))).toEqual([
    { kind: 'EVENT', evidenceId: entry.id, score: 5 },
  ]);
});

test('E18 the outlet observer follows active order and runner progress, pausing under overlays and stopping at handoff', async () => {
  jest.useFakeTimers();
  const tick = async (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
  try {
    let status = 'PREPARING';
    let version = 2;
    let state = 'ASSIGNED';
    const { calls, employee, outletObserver } = await pilot('order', path => path.endsWith('/delivery') ?
      { ...ops.getDeliveryProgress.example.output, state, version } :
      { ...ops.getFoodOrder.example.output, outletId: 'outlet-a', fulfilment: 'DESK', status, version },
    'meal-42', undefined, true);
    const view = (active: boolean) => <TestScope><Commerce employee={employee} panel="order" recordId="meal-42"
      active={active} outletObserver={outletObserver!} close={() => {}} /></TestScope>;
    await tick(50);
    expect(screen.getAllByText('Preparing').length).toBeGreaterThan(0);
    expect(calls.some(c => c.path.endsWith('/delivery'))).toBe(false);
    await screen.rerender(view(false));
    const suspended = calls.length;
    await tick(12_000);
    expect(calls).toHaveLength(suspended);
    status = 'READY';
    version++;
    await screen.rerender(view(true));
    await tick(100);
    await tick(100);
    expect(screen.getByText('Runner assigned')).toBeTruthy();
    state = 'PICKED_UP';
    version++;
    await tick(5_200);
    expect(screen.getByText('Out for delivery')).toBeTruthy();
    status = 'DELIVERED';
    state = 'DELIVERED';
    version++;
    await tick(5_200);
    await tick(100);
    expect(screen.getByText('Send rating')).toBeTruthy();
    expect(screen.getByText('Delivery completed')).toBeTruthy();
    const settled = calls.length;
    await tick(15_000);
    expect(calls).toHaveLength(settled);
    expect(calls.every(c => c.method === 'GET')).toBe(true);
    await act(async () => employee.close());
    expect(screen.queryByText('Delivery completed')).toBeNull();
  } finally { jest.useRealTimers(); }
});

test('E23 only a mapped booking opens the verified campus destination', async () => {
  const room = { ...ops.confirmBooking.example.output, resourceId: 'room-a', kind: 'MEETING_ROOM' };
  const visits: unknown[] = [];
  await pilot('room', () => ({ booking: room }), room.bookingId, { open: (...args) => visits.push(args) });
  await press('Directions to booking');
  expect(visits).toEqual([['directions', 'room-a']]);
});

test.each(['current', 'cancelled', 'denied', 'reassigned', 'different slot', 'older import', 'changed without version'])(
  'E23 previous-system handoff verifies the imported record before showing its reference (%s)', async state => {
    const original = { ...ops.listMyBookings.example.output.items[1], bookingId: 'HR-MAG-202701-12',
      label: 'Magnolia · Tower A', resourceId: 'legacy-magnolia', slotId: 'legacy-magnolia-202701', verifiedAt: before() };
    const visits: unknown[] = [];
    let reads = 0;
    const { calls } = await pilot('room', () => {
      if (++reads === 1) return { booking: original };
      if (state === 'denied') return denied;
      if (state === 'reassigned') return { booking: { ...ops.confirmBooking.example.output, bookingId: original.bookingId } };
      if (state === 'different slot') return { booking: { ...original, slotId: 'another-slot' } };
      if (state === 'older import') return { booking: { ...original, verifiedAt: iso(-7_200_000) } };
      if (state === 'changed without version') return { booking: { ...original, label: 'Different venue' } };
      if (state === 'cancelled') return { booking: { ...original, state: 'CANCELLED', version: original.version + 1 } };
      return { booking: original };
    }, original.bookingId, { open: (...args) => visits.push(args) });
    await press('View in previous booking system');
    await screen.findByText('Previous booking system');
    if (state === 'current' || state === 'cancelled') {
      await screen.findByText('Read-only pilot record');
      expect(screen.getByText(state === 'cancelled' ? 'Cancelled' : 'Confirmed')).toBeTruthy();
      expect(screen.getByText('Original reference')).toBeTruthy();
      expect(screen.getByText(original.bookingId)).toBeTruthy();
      await press('Ask for help with this booking');
      expect(visits).toEqual([['help', 'booking-' + original.bookingId]]);
    } else {
      await screen.findByText(state === 'denied' ? /unavailable for your campus access/ : /could not be verified/);
      expect(screen.queryByText('Ask for help with this booking')).toBeNull();
      expect(screen.queryByText(original.bookingId)).toBeNull();
      expect(screen.queryByText(original.label)).toBeNull();
    }
    expect(reads).toBe(2);
    expect(calls.every(call => call.method === 'GET')).toBe(true);
    expect(screen.queryByText('Cancel booking')).toBeNull();
    expect(screen.queryByText('Choose payment and benefits')).toBeNull();
  });

test('E18 a failed active receipt lookup can be explicitly checked again without reviving cached pickup data', async () => {
  let allowed = false;
  const { calls } = await pilot('order', () => allowed ? { ...ops.getFoodOrder.example.output, outletId: 'outlet-a' } :
    denied, 'meal-42', undefined, true);
  await screen.findByText(/unavailable for your campus access/);
  expect(screen.queryByText('Show pickup code')).toBeNull();
  allowed = true;
  await press('Refresh');
  await screen.findByText('Show pickup code');
  expect(calls.filter(c => c.path.endsWith('/orders/meal-42'))).toHaveLength(2);
  expect(calls.every(call => call.method === 'GET')).toBe(true);
});
