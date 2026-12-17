import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { campusTheme } from '@rmz/mobile-design-system';
import type { ApiResponse } from '@rmz/api-clients';
import RunnerLayout from '../app/_layout';
import { RunnerProvider } from '../src/binding';
import { assigned, fixture, picked, press, ready, stamp } from './phone';

jest.mock('expo-router', () => ({
  get Slot() { return jest.requireActual<typeof import('../app/index')>('../app/index').default; },
}));

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

async function signIn(device: ReturnType<typeof fixture>) {
  const app = await render(
    <RunnerProvider adapter={device.adapter} createClient={device.createClient}>
      <RunnerLayout />
    </RunnerProvider>,
  );
  await press('Sign in');
  return app;
}

test('W-19 installed without trusted setup stays locked', async () => {
  await render(<RunnerLayout />);
  expect(screen.getByText('Delivery shift locked')).toBeTruthy();
  expect(screen.queryByText('Sign in')).toBeNull();
  expect(screen.queryByText('Refresh queue')).toBeNull();
});

test('W-19 claims the job, confirms pickup and records one delivery without recipient proof', async () => {
  const d = fixture(ready);
  await signIn(d);
  await screen.findByText('Delivery job-a');
  expect(screen.queryByText(/D-481/)).toBeNull();
  await press('Claim delivery');
  await screen.findByText('Desk D-481');
  expect(screen.getByText('Tower 7 · Floor 04')).toBeTruthy();
  expect(StyleSheet.flatten(screen.getByText('Desk D-481').props.style).color).toBe(campusTheme.colors.onInk);
  expect(StyleSheet.flatten(screen.getByText('Tower 7 · Floor 04').props.style).color)
    .toBe(campusTheme.colors.mutedOnInk);
  expect(screen.getByText('Release job')).toBeTruthy();
  await press('Confirm pickup');
  await screen.findByText('Delivered');
  expect(screen.queryByText('Release job')).toBeNull();
  expect(screen.queryByText(/PIN|photo|signature|scan/i)).toBeNull();
  await press('Delivered');
  await screen.findByText('Delivery confirmed');
  expect(screen.getByText('Order order-a')).toBeTruthy();
  expect(screen.getByText(/Version 4/)).toBeTruthy();
  expect(screen.queryByText(/D-481/)).toBeNull();
  expect(d.writes().map(r => r.path.split('/').at(-1))).toEqual(['claim', 'pickup', 'delivered']);
  expect(d.writes().map(r => JSON.parse(r.body!))).toEqual([
    { expectedVersion: 1 }, { expectedVersion: 2 }, { expectedVersion: 3 },
  ]);
  expect(new Set(d.writes().map(r => r.headers['idempotency-key'])).size).toBe(3);
  expect((await d.adapter.storage.readSlots()).every(slot => slot === null)).toBe(true);
  await press('Next delivery');
  await screen.findByText('No pickups waiting');
});

test.each([
  ['Desk A', 'Desk A'],
  ['D-481', 'Desk D-481'],
])('the assigned runner sees one desk label for %s', async (desk, label) => {
  const d = fixture(assigned);
  d.state.desk = desk;
  await signIn(d);
  await screen.findByText('Tower 7 · Floor 04');
  expect(screen.getByText(label, { exact: true })).toBeTruthy();
});

test('an uncollected job can be released and its destination disappears', async () => {
  const d = fixture(assigned);
  await signIn(d);
  await press('Release job');
  await screen.findByText('Claim delivery');
  expect(screen.queryByText(/D-481/)).toBeNull();
  expect(d.writes()[0].path).toMatch(/\/release$/);
});

test('only the current assignment is actionable, and a failed handover keeps custody open', async () => {
  const d = fixture(picked, { ...ready, id: 'job-b' });
  await signIn(d);
  await screen.findByText('Desk D-481');
  expect(screen.queryByText('Claim delivery')).toBeNull();
  expect(screen.queryByText('Next available job')).toBeNull();
  await press('Report a problem');
  await press('Desk inaccessible');
  await screen.findByText(/Desk inaccessible. Delivery remains open/);
  await screen.findByText('Delivered');
  expect(JSON.parse(d.writes()[0].body!)).toEqual({ expectedVersion: 3, reason: 'DESK_INACCESSIBLE' });
});

test('outgoing handover requires another shift, then hides desk and completion until accepted', async () => {
  const d = fixture(picked);
  await signIn(d);
  await press('Transfer to a runner');
  const field = screen.getByLabelText('Incoming shift ID');
  await fireEvent(field, 'focus');
  expect(StyleSheet.flatten(field.props.style)).toMatchObject({
    outlineColor: campusTheme.colors.focus, outlineWidth: campusTheme.stroke.focus,
  });
  await fireEvent.changeText(field, 'shift-a');
  await press('Offer transfer');
  expect(d.writes()).toHaveLength(0);
  await fireEvent.changeText(field, 'shift-b');
  await press('Offer transfer');
  await screen.findByText('Awaiting acceptance');
  expect(screen.queryByText('Desk D-481')).toBeNull();
  expect(screen.queryByText('Delivered')).toBeNull();
  expect(JSON.parse(d.writes()[0].body!)).toEqual({ expectedVersion: 3, incomingShiftId: 'shift-b' });
  await press('Report failed transfer');
  await screen.findByText(/Transfer failed. Delivery remains open/);
  expect(JSON.parse(d.writes()[1].body!).reason).toBe('TRANSFER_FAILED');
});

test('an incoming runner must accept custody before seeing a destination', async () => {
  const d = fixture({ ...picked, state: 'TRANSFER_PENDING', action: 'ACCEPT_CUSTODY' });
  await signIn(d);
  await screen.findByText('Accept custody');
  expect(d.calls.some(r => r.path.endsWith('/destination'))).toBe(false);
  await press('Accept custody');
  await screen.findByText('Desk D-481');
  expect(d.writes()[0].path).toMatch(/\/transfer\/accept$/);
});

test('W-19 lost completion reply uses the journaled key for status without a second effect', async () => {
  const d = fixture(picked);
  d.state.lost = '/delivered';
  await signIn(d);
  await press('Delivered');
  await screen.findByText('Delivery confirmed');
  const key = d.writes()[0].headers['idempotency-key'];
  expect(d.calls.some(r => r.path === '/api/v1/deliveries/job-a/operations/' + key)).toBe(true);
  expect(d.writes()).toHaveLength(1);
  expect(screen.queryByText('Delivered')).toBeNull();
  const retained = await d.adapter.storage.readSlots();
  expect(retained[0]).toContain(key);
  expect(retained[0]).not.toMatch(/D-481|Tower 7|order-a|secret|expectedVersion/);
  await press('Acknowledge');
  await screen.findByText('No pickups waiting');
  expect((await d.adapter.storage.readSlots())[0]).toBeNull();
});

test('W-19 an uncertain pickup blocks another action and offers an audited exception', async () => {
  const d = fixture(assigned);
  d.state.lost = '/pickup';
  d.state.status = 'PENDING';
  await signIn(d);
  await press('Confirm pickup');
  await screen.findByText(/Still checking submission/);
  expect(screen.queryByText('Delivered')).toBeNull();
  d.state.status = 'MISSING';
  await press('Check status');
  await screen.findByText(/Confirm physical custody/);
  await press('Send to dispatch for review');
  await screen.findByText('Desk D-481');
  expect(d.writes()).toHaveLength(1);
  expect((await d.adapter.storage.readSlots())[0]).toBeNull();
});

test('handover cancels the outgoing request, clears destination and isolates tenant, campus and shift', async () => {
  const d = fixture(assigned);
  await signIn(d);
  await screen.findByText('Desk D-481');
  let reply!: (value: ApiResponse) => void;
  d.state.intercept = async request => request.method === 'POST'
    ? new Promise(resolve => { reply = resolve; }) : undefined;
  await press('Confirm pickup');
  await waitFor(() => expect(d.writes()).toHaveLength(1));
  await press('Hand over shift');
  await screen.findByText('Sign in');
  expect(screen.queryByText(/D-481|outlet-a/)).toBeNull();
  expect(d.writes()[0].signal.aborted).toBe(true);
  Object.assign(d.auth, { principal: 'runner-b', tenant: 'tenant-b', campus: 'campus-b', shiftId: 'shift-b', sessionId: 'session-b' });
  d.state.items = [];
  await press('Sign in');
  await screen.findByText('No pickups waiting');
  await act(async () => reply({ status: 200, headers: { 'x-correlation-id': 'trace-1' },
    body: { id: 'job-a', updatedAt: stamp, version: 3, state: 'PICKED_UP' } }));
  expect(screen.getByText('campus-b · tenant-b')).toBeTruthy();
  expect(screen.getByText('Your shift ID')).toBeTruthy();
  expect(screen.getByText('shift-b').props.selectable).toBe(true);
  expect(screen.queryByText(/D-481|shift-a|job-a|Delivered/)).toBeNull();
  expect(d.calls.at(-1)?.headers).toMatchObject({ 'x-tenant-id': 'tenant-b', 'x-campus-id': 'campus-b' });
});

test('zero destination disclosure on foreign outlet, inconsistent assignment or destination mismatch', async () => {
  const d = fixture({ ...ready, outletId: 'outlet-b' });
  await signIn(d);
  await screen.findByText('Refresh delivery');
  expect(screen.queryByText('Claim delivery')).toBeNull();
  d.state.items = [assigned, { ...picked, id: 'job-b' }];
  await press('Refresh delivery');
  await screen.findByText('Refresh delivery');
  expect(d.calls.some(r => r.path.endsWith('/destination'))).toBe(false);
  d.state.items = [assigned];
  d.state.invalidDestination = true;
  await press('Refresh delivery');
  await waitFor(() => expect(d.calls.some(r => r.path.endsWith('/destination'))).toBe(true));
  await screen.findByText('Refresh delivery');
  expect(screen.queryByText(/D-481|Tower 7|Confirm pickup/)).toBeNull();
});

test('missing action permission or inaccessible journal blocks dispatch', async () => {
  const d = fixture(picked);
  d.auth.permissions = d.auth.permissions.filter(p => !p.endsWith('.offerDeliveryTransfer'));
  d.adapter.storage.saveSlot = async () => { throw new Error('storage unavailable'); };
  await signIn(d);
  await screen.findByText('Delivered');
  expect(screen.queryByText('Transfer to a runner')).toBeNull();
  await press('Delivered');
  await screen.findByText(/Cannot confirm submission/);
  expect(d.writes()).toHaveLength(0);
});

test('a denied queue never displays a destination or empty result', async () => {
  const d = fixture(picked);
  d.auth.permissions = ['runner-delivery.claimDelivery'];
  await signIn(d);
  await screen.findByText(/Queue access denied/);
  expect(d.calls).toHaveLength(0);
  expect(screen.queryByText('No pickups waiting')).toBeNull();
});

test.each([401, 403])('duty rejection %s covers the protected route and restores sign-in', async status => {
  const d = fixture(assigned);
  d.state.intercept = async request => request.path.endsWith('/destination')
    ? { status, headers: {} } : undefined;
  await signIn(d);
  await waitFor(() => expect(d.calls.some(r => r.path.endsWith('/destination'))).toBe(true));
  await screen.findByText('Sign in');
  expect(screen.getByText('Delivery shift locked')).toBeTruthy();
  expect(screen.queryByText(/D-481|job-a|Confirm pickup/)).toBeNull();
  expect(await d.adapter.storage.readSecret()).toBeNull();
});

test('failed cleanup cannot reveal an old form or let the next runner start prematurely', async () => {
  const d = fixture(picked);
  await signIn(d);
  await press('Transfer to a runner');
  await fireEvent.changeText(screen.getByLabelText('Incoming shift ID'), 'draft-shift');
  d.adapter.resetStoresAndForms = () => { throw new Error('wipe failed'); };
  await press('Hand over shift');
  await screen.findByText('Retry cleanup');
  expect(screen.queryByText('Sign in')).toBeNull();
  expect(screen.queryByDisplayValue('draft-shift')).toBeNull();
  d.adapter.resetStoresAndForms = () => {};
  await press('Retry cleanup');
  await screen.findByText('Sign in');
  expect(screen.queryByText('Desk D-481')).toBeNull();
});

test('review can refresh a newer job version after a definitive conflict without repeating a pickup', async () => {
  const d = fixture(assigned);
  d.state.intercept = async request => {
    if (request.method !== 'POST') return;
    d.state.items = [picked];
    return {
      status: 409, headers: { 'x-correlation-id': 'trace-1' },
      body: { code: 'VERSION_CONFLICT', correlationId: 'trace-1', retry: 'NEVER', message: 'synthetic' },
    };
  };
  await signIn(d);
  await press('Confirm pickup');
  await screen.findByText(/Reference trace-1/);
  await screen.findByText('Delivered');
  expect(d.writes()).toHaveLength(1);
  expect(screen.queryByText('Confirm pickup')).toBeNull();
  expect((await d.adapter.storage.readSlots()).every(slot => !slot)).toBe(true);
});

test('the outlet queue is browsable without exposing destinations before claim', async () => {
  const d = fixture(ready, { ...ready, id: 'job-b' });
  await signIn(d);
  await press('Next available job');
  await screen.findByText('Delivery job-b');
  expect(screen.queryByText('Delivery job-a')).toBeNull();
  await press('Refresh queue');
  await screen.findByText('Delivery job-a');
  expect(d.calls.every(request => request.path === '/api/v1/deliveries')).toBe(true);
});

test('mismatched operation receipt never confirms an unverified pickup', async () => {
  const d = fixture(assigned);
  d.state.lost = '/pickup';
  // The synthetic status endpoint returns a Delivered receipt for a pickup.
  await signIn(d);
  await press('Confirm pickup');
  await screen.findByText(/response is unclear/);
  expect(screen.queryByText('Delivery confirmed')).toBeNull();
  expect(screen.queryByText('Acknowledge')).toBeNull();
  expect((await d.adapter.storage.readSlots())[0]).not.toBeNull();
  expect(d.writes()).toHaveLength(1);
});

test('leaving a transfer form erases the shift entry and restores the delivery controls', async () => {
  const d = fixture(picked);
  await signIn(d);
  await press('Transfer to a runner');
  await fireEvent.changeText(screen.getByLabelText('Incoming shift ID'), 'incoming-shift');
  await press('Cancel');
  await screen.findByText('Delivered');
  await press('Transfer to a runner');
  expect(screen.queryByDisplayValue('incoming-shift')).toBeNull();
  expect(d.writes()).toHaveLength(0);
});
