import { afterEach, expect, jest, test } from '@jest/globals';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { campusTheme } from '@rmz/mobile-design-system';
import { ApiError, createApiClient, type ApiRequest } from '@rmz/api-clients';
import type { Authority, Output } from '@rmz/contracts';
import { syntheticShift } from '../../../../packages/mobile-auth-session/tests/synthetic';
import RootLayout from '../app/_layout';

import { FrontOfficeProvider, frontOfficeCommands as commands, type FrontOfficeDevice } from '../src/runtime';

// Jest uses CommonJS instead of Metro's dynamic import. Load the same pilot
// component, substituting synthetic grants for the network login and storage.
jest.mock('../src/pilot', () => ({
  loadPilot: async () => jest.requireActual('../../../../tools/headrun/mobile/front-office'),
}));
type TestDuty = Pick<FrontOfficeDevice, 'adapter' | 'createClient' | 'replacement' | 'facilitiesStaff'>;
let mockDuty: TestDuty | undefined;
jest.mock('../../../../tools/headrun/mobile/duty/Desk', () => ({
  Desk({ app, install, children }: {
    app: string; install(duty: TestDuty, children: React.ReactNode): React.ReactNode; children: React.ReactNode;
  }) {
    if (!mockDuty || app !== mockDuty.adapter.app) throw new Error('Unexpected pilot installation');
    return install(mockDuty, children);
  },
}));
const originalPilot = process.env.EXPO_PUBLIC_RMZ_PILOT;
afterEach(() => {
  mockDuty = undefined;
  if (originalPilot === undefined) delete process.env.EXPO_PUBLIC_RMZ_PILOT;
  else process.env.EXPO_PUBLIC_RMZ_PILOT = originalPilot;
});

jest.mock('expo-router', () => ({ get Slot() { return jest.requireActual<typeof import('../app/index')>('../app/index').default; } }));
// No native renderer in Jest. Keep the real shared actions, labels and disabled guards.
jest.mock('react-native-reanimated', () => {
  const { View } = jest.requireActual<typeof import('react-native')>('react-native');
  return {
    __esModule: true, default: { View, createAnimatedComponent: (component: unknown) => component },
    ReduceMotion: { Never: 'never' }, useReducedMotion: () => true, cubicBezier: () => 'linear',
    useAnimatedStyle: (read: () => unknown) => read(),
    useSharedValue: (v: number) => ({ get: () => v, set: (value: number) => { v = value; } }),
    withSpring: (value: number) => value,
  };
});
// Render every row without a native measurement pass. Recycling is checked on the installed build.
jest.mock('@shopify/flash-list', () => ({
  FlashList({ data, renderItem, ListFooterComponent }: {
    data: unknown[]; renderItem: (props: { item: unknown }) => React.ReactNode;
    ListFooterComponent?: React.ReactNode;
  }) {
    const React = jest.requireActual<typeof import('react')>('react');
    return React.createElement(React.Fragment, null, ...data.map(item => renderItem({ item })), ListFooterComponent);
  },
}));

const stamp = '2026-12-15T04:30:00Z';
const visits: Output<'listExpectedVisitors'> = { visits: [{
  id: 'visit-a', version: 1, hostId: 'host-a', groupLabel: 'Tour A', startsAt: stamp, endsAt: stamp,
  meetingPlaceId: 'lobby', totalMembers: 2, arrivalCount: 1,
  members: [
    { memberId: 'member-a', guestId: 'guest-a', state: 'EXPECTED', delivery: 'DELIVERED', version: 1 },
    { memberId: 'member-b', guestId: 'guest-b', state: 'ARRIVED', delivery: 'DELIVERED', version: 2 },
  ],
}] };
const pending: Output<'listParcels'>['parcels'][number] = {
  id: 'box-A', locationId: 'desk-A', state: 'HELD', version: 2, release: 'PENDING', custody: { state: 'ACCEPTED' },
};
type Serve = (path: string, input: ApiRequest) => unknown;
function fixture(role = 'reception', serve: Serve = () => undefined) {
  const auth: Authority = {
    principal: 'staff-a', tenant: 'tenant-a', campus: 'campus-a',
    resource: role === 'reception' ? 'desk-A' : 'tower-a', role, shiftId: 'shift-a',
    grantId: 'grant-a', grantVersion: 1, sessionId: 'session-a',
    permissions: [...Object.keys(commands), 'visitors-and-parcels.listExpectedVisitors',
      'visitors-and-parcels.listParcels', 'visitors-and-parcels.resolveVisitorScan',
      'visitors-and-parcels.getVisitorOperationStatus', 'workplace-services.listServiceRequests',
      'workplace-services.getServiceRequest', 'bookings.listTowerBookings',
      'workplace-services.listHelpCases', 'workplace-services.getHelpHistory',
      'workplace-services.getWorkplaceOperation', 'content-and-community.getRatingSummary',
      'access-and-safety.getAccessOperationStatus'],
  };
  const adapter = syntheticShift('front-office', auth, commands);
  const calls: ApiRequest[] = [];
  const device: FrontOfficeDevice = {
    adapter,
    reader: {
      scanVisitor: async () => ({ readerId: 'desk-A', scanId: 'scan-a', presentationRef: 'presentation-a' }),
      verifyRecipient: async () => 'proof-a',
    },
    createClient: authority => createApiClient({
      authority, correlationId: () => 'trace-a',
      transport: async request => {
        calls.push(request);
        const path = request.path.split('?')[0].slice('/api/v1'.length);
        const result = await serve(path, request);
        const body = result ?? (path === '/visits' ? visits : path === '/parcels' ? { parcels: [pending] } : undefined);
        if (body instanceof ApiError) return {
          status: body.status, headers: { 'x-correlation-id': body.correlationId },
          body: { code: body.code, correlationId: body.correlationId, message: body.message, retry: body.retry },
        };
        return { status: body === undefined ? 403 : 200, headers: { 'x-correlation-id': 'trace-a' }, body };
      },
    }),
  };
  return { device, auth, calls, adapter };
}

async function press(name: string) {
  await fireEvent.press(await screen.findByRole('button', { name }));
}

async function signIn(device: FrontOfficeDevice) {
  await render(<FrontOfficeProvider device={device}><RootLayout /></FrontOfficeProvider>);
  await press('Sign in');
}

test('missing device has no operator data or unlock action', async () => {
  delete process.env.EXPO_PUBLIC_RMZ_PILOT;
  await render(<RootLayout />);
  expect(screen.getByText('Desk locked')).toBeTruthy();
  expect(screen.queryByText('Sign in')).toBeNull();
  expect(screen.queryByText('Arrivals')).toBeNull();
});

test('an opted-in pilot receives a parcel for a scoped member only after an explicit ID and a desk receipt', async () => {
  const member = 'f058e9c4-0f20-4f35-9d66-0af55b7031cf';
  const { auth, device, calls } = fixture('reception', (path, request) => {
    if (path !== '/parcels') return;
    if (request.method === 'GET') return { parcels: [{ ...pending, locationId: 'desk-a', release: 'APPROVED', mine: true }] };
    return { ...pending, locationId: 'desk-a' };
  });
  Object.assign(auth, { tenant: 'headrun', campus: 'headrun-pilot', resource: 'desk-a' });
  process.env.EXPO_PUBLIC_RMZ_PILOT = '1';
  mockDuty = { adapter: device.adapter, createClient: device.createClient, replacement: () => undefined };
  await render(<RootLayout />);
  expect(calls).toHaveLength(0);
  await press('Sign in');
  await screen.findByText(/Reader unavailable/);
  await press('Scan visitor pass');
  expect(screen.queryByText('Overview')).toBeNull();
  await press('Parcels');
  await screen.findByText(/Recipient reader unavailable/);
  expect(screen.queryByText('Offer handover')).toBeNull();
  await press('New parcel');
  expect(screen.queryByLabelText('Collection point')).toBeNull();
  expect(screen.getByText('Collection point · desk-a')).toBeTruthy();
  await fireEvent.changeText(screen.getByLabelText('Consignment reference'), 'box-1');
  await fireEvent.changeText(screen.getByLabelText('Parcel recipient ID'), 'somebody@example.invalid');
  await press('Confirm receipt');
  await press('Save draft');
  expect(calls.some(call => call.method === 'POST')).toBe(false);
  await fireEvent.changeText(screen.getByLabelText('Parcel recipient ID'), member);
  await press('Confirm receipt');
  await screen.findByText('Parcel received. Await employee approval.');
  const writes = calls.filter(call => call.method === 'POST');
  expect(writes).toHaveLength(1);
  expect(writes[0].headers).toMatchObject({ 'x-tenant-id': 'headrun', 'x-campus-id': 'headrun-pilot' });
  expect(JSON.parse(writes[0].body!)).toEqual({
    consignmentId: 'box-1', recipientId: member, locationId: 'desk-a', action: 'RECEIVE',
  });
  await press('New parcel');
  await fireEvent.changeText(screen.getByLabelText('Parcel recipient ID'), member);
  await press('End shift');
  await press('Sign in');
  await press('Parcels');
  await press('New parcel');
  expect(screen.getByLabelText('Parcel recipient ID').props.value).toBe('');
});

test('a denied member cannot fall back to another employee and a different location never confirms receipt', async () => {
  const unknown = 'd8a12563-81e1-49c4-86cb-76d931355266';
  const { auth, device, calls } = fixture('reception', (path, request) => {
    if (path === '/parcels' && request.method === 'POST') {
      return JSON.parse(request.body!).recipientId === unknown ? new ApiError('FORBIDDEN', 'trace-a')
        : { ...pending, locationId: 'desk-b' };
    }
  });
  Object.assign(auth, { tenant: 'headrun', campus: 'headrun-pilot', resource: 'desk-a' });
  process.env.EXPO_PUBLIC_RMZ_PILOT = '1';
  mockDuty = { adapter: device.adapter, createClient: device.createClient, replacement: () => undefined };
  await render(<RootLayout />);
  await press('Sign in');
  await press('Parcels');
  await press('New parcel');
  await fireEvent.changeText(screen.getByLabelText('Consignment reference'), 'box-2');
  await fireEvent.changeText(screen.getByLabelText('Parcel recipient ID'), unknown);
  await press('Confirm receipt');
  await screen.findByText(/Access denied/);
  expect(calls.filter(call => call.method === 'POST')).toHaveLength(1);
  expect(screen.getByLabelText('Parcel recipient ID').props.value).toBe(unknown);
  await fireEvent.changeText(screen.getByLabelText('Parcel recipient ID'), 'pilot-employee');
  await press('Confirm receipt');
  await screen.findByText(/Outcome unknown/);
  expect(screen.queryByText(/Parcel received/)).toBeNull();
  expect(calls.filter(call => call.method === 'POST').map(call => JSON.parse(call.body!).recipientId))
    .toEqual([unknown, 'pilot-employee']);
});

test('the pilot reads the current lobby technician after sign-in and never offers reception work', async () => {
  const technician = 'cee6b4d8-b1aa-4932-8515-96bc36daaee1';
  const job = {
    id: 'repair-a', title: 'Lift light', state: 'OPEN', priority: 'NORMAL', towerId: 'tower-a', overdue: false,
    version: 2, locationId: 'floor-a', dueAt: stamp, updatedAt: stamp,
  };
  const { auth, device, calls } = fixture('lobby-manager', path => {
    if (path === '/requests') return { requests: [job], nextCursor: null };
    if (path === '/requests/repair-a') return {
      ...job, details: 'Check fitting', assigneeId: null, progress: null, resolution: null, photoRef: 'private-photo',
    };
    if (path.endsWith('/assign')) return { ...job, state: 'ASSIGNED', version: 3 };
  });
  Object.assign(auth, { tenant: 'headrun', campus: 'headrun-pilot' });
  const team = jest.fn(() => [{ id: technician, label: 'Tower A technician' }]);
  process.env.EXPO_PUBLIC_RMZ_PILOT = '1';
  mockDuty = { adapter: device.adapter, createClient: device.createClient, facilitiesStaff: team };
  await render(<RootLayout />);
  await screen.findByText('Sign in');
  expect(team).not.toHaveBeenCalled();
  await press('Sign in');
  await press('View request Lift light');
  await press('Tower A technician');
  expect(screen.getByText('Request photo unavailable on this duty.')).toBeTruthy();
  expect(screen.queryByText('private-photo')).toBeNull();
  expect(screen.queryByText('Parcels')).toBeNull();
  expect(screen.queryByLabelText('Facilities staff ID')).toBeNull();
  await press('Assign repair');
  await screen.findByText('Repair assigned to Facilities.');
  expect(JSON.parse(calls.find(call => call.path.endsWith('/assign'))!.body!)).toEqual({
    expectedVersion: 2, assigneeId: technician, priority: 'NORMAL',
  });
});

test('a provisioned desk retains its own reader and refuses scans from another desk even when pilot is enabled', async () => {
  const { device, calls } = fixture('reception');
  process.env.EXPO_PUBLIC_RMZ_PILOT = '1';
  device.reader!.scanVisitor = async () => ({ readerId: 'desk-B', scanId: 'other-desk', presentationRef: 'other-pass' });
  await signIn(device);
  await press('Scan visitor pass');
  await screen.findByText(/reader is not assigned to your desk/);
  expect(calls.some(call => call.method === 'POST')).toBe(false);
});

test('W-13 validates the reception reader and resolves one group member before confirmation', async () => {
  const { device, calls } = fixture('reception', path => {
    if (path === '/passes/validate') return {
      validationId: 'verified-a', purpose: 'RECEPTION', kind: 'VISITOR',
      expiresAt: new Date(Date.now() + 60_000).toISOString(), version: 1,
    };
    if (path === '/visitor-scans/verified-a') return {
      target: { kind: 'VISITOR', id: 'visit-a', memberId: 'member-a', version: 1 },
    };
    if (path === '/visits/visit-a/check-ins') return {
      id: 'visit-a', memberId: 'member-a', arrivalId: 'arrival-a', state: 'ARRIVED', version: 2, confirmedAt: stamp,
    };
  });
  await signIn(device);
  await screen.findByText(/Guest guest-a/);
  expect(screen.getAllByText('1 of 2 arrived').length).toBe(2);
  const active = screen.getByRole('button', { name: 'Arrivals', selected: true });
  const inactive = screen.getByRole('button', { name: 'Parcels', selected: false });
  expect(StyleSheet.flatten(active.props.style).backgroundColor).toBe(campusTheme.actions.primary.face);
  expect(StyleSheet.flatten(inactive.props.style).backgroundColor).toBe(campusTheme.actions.secondary.face);
  expect(StyleSheet.flatten(screen.getByText('Checked in').props.style).color).toBe(campusTheme.colors.success);
  expect(screen.queryByText('Overview')).toBeNull();
  await press('Scan visitor pass');
  await screen.findByText(/Arrival confirmed/);
  const checkIns = calls.filter(call => call.path.endsWith('/check-ins'));
  expect(checkIns).toHaveLength(1);
  expect(JSON.parse(checkIns[0].body!)).toEqual({ memberId: 'member-a', validationId: 'verified-a', expectedVersion: 1 });
  expect(checkIns[0].headers['idempotency-key']).toBeTruthy();
  expect(calls.every(c => c.headers['x-campus-id'] === 'campus-a' && c.headers['x-tenant-id'] === 'tenant-a')).toBe(true);
});

test('gate-only scans and missing camera permission never check a visitor in', async () => {
  const { device, calls } = fixture('reception', path => path === '/passes/validate' ? {
    validationId: 'gate-result', purpose: 'GATE', kind: 'VISITOR',
    expiresAt: new Date(Date.now() + 60_000).toISOString(), version: 1,
  } : undefined);
  await signIn(device);
  await press('Scan visitor pass');
  await screen.findByText(/not valid for reception/);
  device.reader!.scanVisitor = async () => null;
  await press('Scan visitor pass');
  await screen.findByText(/Scan unavailable/);
  expect(calls.filter(c => c.path.includes('/check-ins'))).toHaveLength(0);
});

test('handover immediately removes unsaved input and ignores a late scan', async () => {
  const { device, calls, adapter } = fixture();
  let finish!: (value: Awaited<ReturnType<NonNullable<FrontOfficeDevice['reader']>['scanVisitor']>>) => void;
  let readerSignal!: AbortSignal;
  device.reader!.scanVisitor = signal => new Promise(resolve => { readerSignal = signal; finish = resolve; });
  await signIn(device);
  await press('Scan visitor pass');
  expect(readerSignal.aborted).toBe(false);
  await press('End shift');
  expect(readerSignal.aborted).toBe(true);
  await act(async () => { finish({ readerId: 'desk-a', scanId: 'late', presentationRef: 'expired' }); });
  expect(calls.some(c => c.path.includes('/passes/validate'))).toBe(false);
  expect(await adapter.storage.readSecret()).toBeNull();
  await press('Sign in');
  await press('Parcels');
  await press('New parcel');
  await fireEvent.changeText(screen.getByLabelText('Consignment reference'), 'discard-a');
  await press('End shift');
  await screen.findByText('Desk locked');
  await press('Sign in');
  await press('Parcels');
  await press('New parcel');
  expect(screen.getByLabelText('Consignment reference').props.value).toBe('');
});

test('parcel approval, transfer acceptance and proof are separate gates', async () => {
  let parcel = pending;
  const { device, calls } = fixture('reception', path => {
    if (path === '/parcels') return { parcels: [parcel] };
    if (path.endsWith('/handover-offers')) {
      parcel = { ...parcel, version: 3, custody: { state: 'OFFERED', transferId: 'transfer-a' } };
      return parcel;
    }
    if (path.endsWith('/handover-acceptances')) {
      parcel = { ...parcel, version: 4, custody: { state: 'ACCEPTED' }, release: 'APPROVED' };
      return parcel;
    }
    if (path.endsWith('/collections')) {
      parcel = { ...parcel, state: 'COLLECTED', custody: { state: 'RELEASED' }, version: 5 };
      return { id: parcel.id, version: 5, state: 'COLLECTED', collectionId: 'receipt-a', collectedAt: stamp };
    }
  });
  await signIn(device);
  await press('Parcels');
  await screen.findByText('Awaiting employee approval');
  expect(screen.queryByText('Collect')).toBeNull();
  await press('Offer handover');
  await fireEvent.changeText(screen.getByLabelText('Incoming duty ID'), 'shift-b');
  await press('Send custody offer');
  await screen.findByText(/Release paused/);
  expect(screen.queryByText('Collect')).toBeNull();
  await press('End shift');
  const getDuty = device.adapter.authenticateAndVerifyDuty;
  device.adapter.authenticateAndVerifyDuty = async signal => {
    const duty = (await getDuty(signal))!;
    return { ...duty, authority: { ...duty.authority, principal: 'staff-b', shiftId: 'shift-b', sessionId: 'session-b' } };
  };
  await press('Sign in');
  await press('Parcels');
  await press('Accept custody');
  await press('Collect');
  await fireEvent.changeText(screen.getByLabelText('Pickup code'), '001230');
  await press('Verify recipient and collect');
  await screen.findByText(/Collection confirmed/);
  const collections = calls.filter(c => c.path.endsWith('/collections'));
  expect(collections).toHaveLength(1);
  expect(JSON.parse(collections[0].body!)).toEqual({
    expectedVersion: 4, recipientProofId: 'proof-a', locationId: 'desk-A', pickupCode: '001230',
  });
  await screen.findByText('Collected');
  expect(screen.queryByText('Collect')).toBeNull();
});

test('lost parcel acknowledgement recovers one receipt without re-sending the draft', async () => {
  const { device, calls, adapter } = fixture('reception', (path, input) => {
    if (path === '/parcels' && input.method === 'POST') throw new Error('Synthetic lost reply');
    if (path.startsWith('/visitor-operations/')) return { outcome: { state: 'COMMITTED', resultId: 'box-B', version: 1 } };
  });
  await signIn(device);
  await press('Parcels');
  await press('New parcel');
  for (const [label, value] of [['Consignment reference', 'box-B'], ['Employee ID', 'recipient-A'], ['Collection point', 'desk-A']]) {
    await fireEvent.changeText(screen.getByLabelText(label), value);
  }
  await press('Save draft');
  await screen.findByText(/Outcome unknown/);
  expect(JSON.stringify(await adapter.storage.readSlots())).not.toContain('recipient-A');
  await press('Pending work');
  await screen.findByText('Receipt box-B');
  await press('Acknowledge');
  await screen.findByText('No pending work for this duty.');
  expect(calls.filter(c => c.method === 'POST')).toHaveLength(1);
  const key = calls.find(c => c.method === 'POST')!.headers['idempotency-key'];
  expect(calls.some(c => c.path.endsWith('/visitor-operations/' + key))).toBe(true);
  expect((await adapter.storage.readSlots()).every(slot => slot === null)).toBe(true);
});

test('W-12 preserves local work on a denied booking read and assigns the current revision', async () => {
  const job = {
    id: 'repair-a', title: 'Lift light', state: 'OPEN', priority: 'NORMAL', towerId: 'tower-a', overdue: true,
    version: 3, locationId: 'floor-a', dueAt: stamp, updatedAt: stamp,
  };
  const { device, calls } = fixture('lobby-manager', path => {
    if (path === '/requests') return { requests: [job, { ...job, id: 'other', title: 'Other tower', towerId: 'tower-b' }], nextCursor: null };
    if (path === '/requests/repair-a') return { ...job, details: 'Check fitting', assigneeId: null, progress: null, resolution: null };
    if (path.endsWith('/assign')) return { ...job, state: 'ASSIGNED', version: 4 };
  });
  await signIn(device);
  await screen.findByText(/Access denied/);
  expect(screen.getByText(/^Overdue · Due /)).toBeTruthy();
  await press('Overdue only');
  expect(screen.getByText(/^Overdue · Due /)).toBeTruthy();
  expect(screen.queryByText('Other tower')).toBeNull();
  expect(screen.queryByText('No confirmed bookings.')).toBeNull();
  expect(screen.queryByText('Arrivals')).toBeNull();
  await press('View request Lift light');
  await fireEvent.changeText(await screen.findByLabelText('Facilities staff ID'), 'tech-a');
  await press('High');
  await press('Assign repair');
  await screen.findByText('Repair assigned to Facilities.');
  expect(JSON.parse(calls.find(c => c.path.endsWith('/assign'))!.body!)).toEqual({
    assigneeId: 'tech-a', priority: 'HIGH', expectedVersion: 3,
  });
  expect(calls.some(c => c.path.includes('/towers/tower-a/bookings'))).toBe(true);
});

test.each(['tenant', 'campus', 'resource', 'principal', 'role', 'shiftId'])(
  'SDK with a different %s cannot populate the desk', async key => {
    const { device, calls } = fixture();
    const original = device.createClient;
    device.createClient = (authority, signal) => original({ ...authority, [key]: 'other' }, signal);
    await signIn(device);
    await waitFor(() => expect(screen.getByText('Desk locked')).toBeTruthy());
    expect(screen.queryByText('Reception')).toBeNull();
    expect(calls).toHaveLength(0);
  });

test('selected guest mismatch blocks arrival and checkout requires a separate confirmation', async () => {
  const { device, calls } = fixture('reception', path => {
    if (path === '/passes/validate') return {
      validationId: 'verified-b', purpose: 'RECEPTION', kind: 'VISITOR',
      expiresAt: new Date(Date.now() + 60_000).toISOString(), version: 1,
    };
    if (path === '/visitor-scans/verified-b') return {
      target: { kind: 'VISITOR', id: 'visit-a', memberId: 'member-b', version: 2 },
    };
    if (path.endsWith('/checkout')) return {
      id: 'visit-a', memberId: 'member-b', state: 'CHECKED_OUT', version: 3, checkedOutAt: stamp,
    };
  });
  await signIn(device);
  await press('Scan for guest-a');
  await screen.findByText(/did not match the selected guest/);
  expect(calls.some(c => c.path.endsWith('/check-ins'))).toBe(false);
  await press('Check out guest-b');
  await press('Cancel');
  expect(calls.some(c => c.path.endsWith('/checkout'))).toBe(false);
  await press('Check out guest-b');
  await press('Confirm checkout');
  await screen.findByText(/Checked out at/);
  expect(JSON.parse(calls.find(c => c.path.endsWith('/checkout'))!.body!)).toEqual({
    memberId: 'member-b', expectedVersion: 2,
  });
});

test('absent proof keeps an approved parcel at the desk and clears the pickup code', async () => {
  const { device, calls } = fixture('reception', path => path === '/parcels'
    ? { parcels: [{ ...pending, release: 'APPROVED' }] } : undefined);
  device.reader!.verifyRecipient = async () => null;
  await signIn(device);
  await press('Parcels');
  await press('Collect');
  await fireEvent.changeText(screen.getByLabelText('Pickup code'), '001234');
  await press('Verify recipient and collect');
  await screen.findByText(/Recipient not verified/);
  expect(screen.getByLabelText('Pickup code').props.value).toBe('');
  expect(calls.some(c => c.path.endsWith('/collections'))).toBe(false);
});

test('W-12 reads closed work and service feedback with a legacy reservation', async () => {
  const job = {
    id: 'repair-a', title: 'Lift light', state: 'CLOSED', priority: 'NORMAL', towerId: 'tower-a', overdue: false,
    version: 5, locationId: 'floor-a', dueAt: stamp, updatedAt: stamp,
  };
  const { device } = fixture('lobby-manager', path => {
    if (path === '/requests') return { requests: [job], nextCursor: null };
    if (path === '/requests/repair-a') return {
      ...job, details: 'Check fitting', assigneeId: 'tech-a', progress: 'Replaced fitting', resolution: 'Tested',
    };
    if (path === '/ratings/repair-a/summary') return { id: 'repair-a', kind: 'SERVICE', count: 2, scoreSum: 9 };
    if (path.endsWith('/bookings')) return { items: [{
      bookingId: 'book-a', slotId: 'slot-a', resourceId: 'room-a', label: 'Studio', kind: 'CLASS',
      startsAt: stamp, endsAt: stamp, version: 1, owner: 'LEGACY', state: 'CONFIRMED', overdue: true,
    }] };
  });
  await signIn(device);
  await screen.findByText(/Overdue · Legacy booking/);
  await press('View request Lift light');
  await screen.findByText('Feedback · 4.5 / 5');
  expect(screen.getByText('Replaced fitting')).toBeTruthy();
  expect(screen.getByText('Tested')).toBeTruthy();
  expect(screen.queryByText('Assign repair')).toBeNull();
});

test('W-12 reads chat history, sends a versioned reply and resolves the case', async () => {
  let helpCase: Output<'replyToHelpCase'> = {
    id: 'case-a', subject: 'Pool hours', channel: 'CHAT', state: 'OPEN', updatedAt: stamp, version: 1,
  };
  const messages: Output<'getHelpHistory'>['messages'] = [
    { id: 'inquiry-a', sequence: 1, sender: 'REQUESTER', body: 'When does the pool close?', sentAt: stamp },
  ];
  const { device, calls } = fixture('lobby-manager', (path, request) => {
    if (path === '/help-cases') return { cases: [helpCase], nextCursor: null };
    if (path.endsWith('/messages') && request.method === 'GET') return { helpCase, messages, nextCursor: null };
    if (path.endsWith('/messages')) {
      messages.push({ id: 'answer-a', sequence: 2, sender: 'LOBBY', body: JSON.parse(request.body!).body, sentAt: stamp });
      helpCase = { ...helpCase, version: 2 };
      return helpCase;
    }
    if (path.endsWith('/resolve')) {
      helpCase = { ...helpCase, state: 'RESOLVED', version: 3 };
      return helpCase;
    }
  });
  await signIn(device);
  await press('Help desk');
  await press('Open conversation Pool hours');
  await screen.findByText('When does the pool close?');
  await fireEvent.changeText(screen.getByLabelText('Reply or resolution'), 'At 8 pm.');
  await press('Reply');
  await screen.findByText('At 8 pm.');
  await fireEvent.changeText(screen.getByLabelText('Reply or resolution'), 'Hours confirmed.');
  await press('Resolve case');
  await screen.findByText('Resolved');
  expect(screen.queryByLabelText('Reply or resolution')).toBeNull();
  const writes = calls.filter(c => c.method === 'POST').map(c => JSON.parse(c.body!));
  expect(writes.map(write => write.expectedVersion)).toEqual([1, 2]);
  expect(writes[0].messageRef).not.toBe(writes[1].messageRef);
  expect(writes[1].resolution).toEqual('Hours confirmed.');
});

test('a second lobby manager wins assignment and a conflict refreshes the current revision', async () => {
  let assigned = false;
  const { device, calls, adapter } = fixture('lobby-manager', path => {
    const job = {
      id: 'repair-b', title: 'Dripping tap', state: assigned ? 'ASSIGNED' : 'OPEN', priority: 'NORMAL',
      towerId: 'tower-a', overdue: false, version: assigned ? 4 : 3, locationId: 'floor-b', dueAt: stamp, updatedAt: stamp,
    };
    if (path === '/requests') return { requests: [job], nextCursor: null };
    if (path === '/requests/repair-b') return {
      ...job, details: 'Repair the tap', assigneeId: assigned ? 'tech-b' : null, progress: null, resolution: null,
    };
    if (path.endsWith('/bookings')) return { items: [] };
    if (path.endsWith('/assign')) {
      assigned = true;
      return new ApiError('VERSION_CONFLICT', 'trace-a');
    }
  });
  await signIn(device);
  await press('View request Dripping tap');
  await fireEvent.changeText(await screen.findByLabelText('Facilities staff ID'), 'tech-a');
  await press('Assign repair');
  await screen.findByText('Assigned to tech-b');
  await screen.findByText(/Refresh before making changes/);
  expect(screen.getByLabelText('Facilities staff ID').props.value).toBe('');
  expect(calls.filter(c => c.path.endsWith('/assign'))).toHaveLength(1);
  expect((await adapter.storage.readSlots()).every(slot => slot === null)).toBe(true);
});

test('interrupted validation verifies the original ID and never replays a pass', async () => {
  let match = false;
  const { device, calls, adapter } = fixture('reception', path => {
    if (path === '/passes/validate') throw new Error('No reply');
    if (path.startsWith('/access-operations/')) return {
      operationId: match ? path.split('/').at(-1) : 'wrong-operation', status: 'REJECTED', version: 1,
    };
  });
  await signIn(device);
  await press('Scan visitor pass');
  await screen.findByText(/Outcome unknown/);
  expect(JSON.stringify(await adapter.storage.readSlots())).not.toContain('presentation-a');
  await press('Pending work');
  await screen.findByText(/Outcome unclear/);
  expect(screen.queryByText('Acknowledge')).toBeNull();
  match = true;
  await press('Check status');
  await screen.findByText(/service rejected this request/);
  await press('Acknowledge');
  await screen.findByText('No pending work for this duty.');
  expect(calls.filter(c => c.method === 'POST')).toHaveLength(1);
});

test('unreceived collection requires fresh verification and never stores or replays the code', async () => {
  const { device, calls, adapter } = fixture('reception', path => {
    if (path === '/parcels') return { parcels: [{ ...pending, release: 'APPROVED' }] };
    if (path.endsWith('/collections')) throw new Error('Connection dropped before dispatch');
    if (path.startsWith('/visitor-operations/')) return { outcome: { state: 'NOT_RECEIVED' } };
  });
  await signIn(device);
  await press('Parcels');
  await press('Collect');
  await fireEvent.changeText(screen.getByLabelText('Pickup code'), '554433');
  await press('Verify recipient and collect');
  await screen.findByText(/Outcome unknown/);
  const journal = JSON.stringify(await adapter.storage.readSlots());
  expect(journal).not.toContain('554433');
  expect(journal).not.toContain('proof-a');
  await press('Pending work');
  await screen.findByText(/No receipt found/);
  expect(screen.queryByText('Acknowledge')).toBeNull();
  await press('Refer for review');
  await screen.findByText('No pending work for this duty.');
  expect(calls.filter(c => c.path.endsWith('/collections'))).toHaveLength(1);
});

test('reception pages through scoped parcels and receives a saved draft', async () => {
  let draft: typeof pending = {
    ...pending, id: 'draft-a', state: 'DRAFT', custody: { state: 'UNASSIGNED' },
  };
  const { device, calls } = fixture('reception', (path, input) => {
    if (path === '/parcels' && input.method === 'GET') return input.path.includes('cursor=page-b')
      ? { parcels: [draft] } : { parcels: [pending], nextCursor: 'page-b' };
    if (path.endsWith('/receipt')) {
      draft = { ...pending, id: 'draft-a', version: 3 };
      return draft;
    }
  });
  await signIn(device);
  await press('Parcels');
  await press('New parcel');
  await press('Discard');
  await press('Next page');
  await press('Receive draft');
  await screen.findByText(/Parcel received/);
  await press('Previous page');
  await screen.findByText('Parcel box-A');
  expect(calls.filter(c => c.path.endsWith('/draft-a/receipt'))).toHaveLength(1);
});

test('offline revocation blocks a replacement operator until a successful retry', async () => {
  const { device, adapter } = fixture();
  await signIn(device);
  await screen.findByText(/Guest guest-a/);
  const revoke = adapter.revoke;
  adapter.revoke = async () => { throw new Error('Offline'); };
  await press('End shift');
  await screen.findByText(/Waiting for a connection/);
  expect(screen.queryByText('Sign in')).toBeNull();
  expect(screen.queryByText(/Guest guest-a/)).toBeNull();
  adapter.revoke = revoke;
  await press('Retry cleanup');
  await screen.findByText('Sign in');
});

test('a parcel requires a fresh employee reception scan and a separate pickup code, with no fallback on mismatch', async () => {
  let allowed = false;
  const { device, calls, auth, adapter } = fixture('reception', path => {
    if (path === '/parcels') return { parcels: [{ ...pending, release: 'APPROVED' }] };
    if (path === '/passes/validate') return {
      purpose: 'RECEPTION', kind: allowed ? 'EMPLOYEE' : 'VISITOR', version: 1,
      validationId: 'check-2', expiresAt: new Date(Date.now() + 30_000).toISOString(),
    };
    if (path.endsWith('/collections')) return {
      id: pending.id, version: 3, state: 'COLLECTED', collectionId: 'receipt-2', collectedAt: stamp,
    };
  });
  auth.resource = pending.locationId;
  device.reader!.scanRecipient = async parcelId => ({
    readerId: auth.resource, presentationRef: 'single-use', scanId: 'parcel-' + parcelId + '-scan',
  });
  await signIn(device);
  await press('Parcels');
  await press('Collect');
  await fireEvent.changeText(screen.getByLabelText('Pickup code'), '002244');
  await press('Verify recipient and collect');
  await screen.findByText(/Recipient not verified/);
  expect(calls.some(call => call.path.endsWith('/collections'))).toBe(false);
  expect(screen.getByLabelText('Pickup code').props.value).toBe('');
  allowed = true;
  await fireEvent.changeText(screen.getByLabelText('Pickup code'), '003355');
  await press('Verify recipient and collect');
  await screen.findByText(/Collection confirmed/);
  const writes = calls.filter(call => call.method === 'POST');
  expect(writes.map(r => r.path.split('/').at(-1))).toEqual(['validate', 'validate', 'collections']);
  expect(JSON.parse(writes[2].body!)).toEqual({
    recipientProofId: 'check-2', pickupCode: '003355', locationId: auth.resource, expectedVersion: 2,
  });
  expect((await adapter.storage.readSlots()).every(row => row === null)).toBe(true);
});

function itemDesk() {
  const item: Output<'getWorkplaceItem'> = {
    id: 'bag-a', kind: 'FOUND', version: 1, state: 'REPORTED', category: 'Bag',
    locationId: 'lobby-a', description: 'Blue with a white stripe',
  };
  const claim: Output<'getItemClaim'> = {
    id: 'claim-a', version: 1, itemId: item.id, state: 'SUBMITTED', updatedAt: stamp, ownership: 'Initials inside',
  };
  const desk = fixture('reception', path => {
    const { id, kind, version, state, category, locationId } = item;
    const summary = { id: claim.id, itemId: claim.itemId, state: claim.state, version: claim.version, updatedAt: stamp };
    if (path === '/claims') return { claims: [summary], nextCursor: null };
    if (path === '/items') return { items: [{ id, kind, version, state, category, locationId }], nextCursor: null };
    if (path === '/claims/claim-a') return claim;
    if (path === '/items/bag-a') return item;
    if (path === '/items/bag-a/accept') {
      item.state = 'HELD';
      item.version++;
      return { id, kind, version: item.version, state: item.state, category, locationId };
    }
    if (path === '/claims/claim-a/review' || path === '/claims/claim-a/return') {
      claim.state = path.endsWith('/review') ? 'VERIFIED' : 'RETURNED';
      if (claim.state === 'RETURNED') item.state = 'RETURNED';
      claim.version++;
      return { ...summary, version: claim.version, state: claim.state };
    }
  });
  desk.auth.permissions.push(...['listItemClaims', 'getItemClaim', 'listWorkplaceItems', 'getWorkplaceItem']
    .map(name => 'workplace-services.' + name));
  return { ...desk, item };
}

test('item custody, ownership review and return require three separate confirmed actions and matched versions', async () => {
  const { device, calls } = itemDesk();
  device.claimEvidence = async (id, action) => action + '-' + id;
  await signIn(device);
  await press('Lost & found');
  await press('Items');
  await press('View item bag-a');
  await press('Accept item custody');
  await screen.findByText(/Custody accepted/);
  await press('Back to lost & found');
  await press('Claims');
  await press('View claim claim-a');
  await screen.findByText('Initials inside');
  expect(screen.queryByText('Record return')).toBeNull();
  await press('Deny claim');
  await press('Cancel');
  await press('Verify ownership');
  await press('Confirm · Verify ownership');
  await screen.findByText(/Ownership verified/);
  await press('Record return');
  await press('Confirm · Record return');
  await screen.findByText(/Return recorded/);
  const writes = calls.filter(call => call.method === 'POST').map(call => JSON.parse(call.body!));
  expect(writes).toEqual([{ expectedVersion: 1 }, { expectedVersion: 1, decision: 'VERIFY', decisionRef: 'VERIFY-claim-a' },
    { expectedVersion: 2, expectedItemVersion: 2, receiptRef: 'RETURN-claim-a' }]);
});

test('missing ownership evidence holds the item and sends no decision', async () => {
  const { device, calls, item } = itemDesk();
  item.state = 'HELD';
  device.claimEvidence = async () => null;
  await signIn(device);
  await press('Lost & found');
  await press('View claim claim-a');
  await press('Verify ownership');
  await press('Confirm · Verify ownership');
  await screen.findByText(/Evidence unavailable/);
  expect(calls.some(call => call.method === 'POST')).toBe(false);
});
