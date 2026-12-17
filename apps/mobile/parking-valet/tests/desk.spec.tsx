import { expect, jest, test } from '@jest/globals';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { campusTheme } from '@rmz/mobile-design-system';
import { createApiClient, type ApiRequest, type ApiResponse } from '@rmz/api-clients';
import { operations, type Authority, type Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/mobility';
import { syntheticShift } from '@rmz/mobile-auth-session/tests/synthetic';
import Layout from '../app/_layout';
import { ParkingInstallation, type LaneEquipment } from '../src/device';

// Keep real, accessible shared buttons. Motion requires an installed build.
jest.mock('react-native-gesture-handler', () => ({
  GestureHandlerRootView: jest.requireActual<typeof import('react-native')>('react-native').View,
}));
jest.mock('@shopify/flash-list', () => ({
  FlashList: jest.requireActual<typeof import('react-native')>('react-native').FlatList,
}));
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: {
    View: jest.requireActual<typeof import('react-native')>('react-native').View,
    createAnimatedComponent: (component: unknown) => component,
  },
  ReduceMotion: { Never: 'never' }, useReducedMotion: () => true, cubicBezier: () => 'linear',
  useSharedValue: (value: number) => ({ get: () => value, set: (next: number) => { value = next; } }),
  useAnimatedStyle: (read: () => unknown) => read(), withSpring: (value: number) => value,
}));
jest.mock('expo-router', () => ({ Slot: jest.requireActual<typeof import('../app/index')>('../app/index').default }));

const response = (body: unknown, status = 200): ApiResponse => ({
  status, body, headers: { 'x-correlation-id': 'synthetic' },
});
const press = async (label: string) => fireEvent.press(await screen.findByLabelText(label));
const ticket = operations.openParkingSession.output.parse(operations.openParkingSession.example.output);
const pending = operations.requestParkingExit.output.parse(operations.requestParkingExit.example.output);
const valet = operations.requestValetReturn.example.output;

function setup(role: string, handler: (request: ApiRequest) => ApiResponse | Promise<ApiResponse>,
  options: { missing?: string; override?: Partial<Authority>; devices?: Partial<LaneEquipment> } = {}) {
  const authority: Authority = {
    principal: 'synthetic-attendant', campus: 'north', tenant: 'alpha', resource: 'deck-A',
    role, sessionId: 'session-A', shiftId: 'shift-A', grantId: 'grant-A', grantVersion: 1,
    permissions: [
      ...Object.values(domain.operations).map(operation => operation.permission),
      ...(options.devices?.scanPass ? [operations.validateCampusPass.permission, operations.getAccessOperationStatus.permission] : []),
    ].filter(permission => permission !== options.missing),
  };
  const adapter = syntheticShift('parking-valet', authority, Object.fromEntries(
    authority.permissions.map(permission => [permission, permission === operations.validateCampusPass.permission
      ? 'sensitive' as const : 'physical' as const])));
  const requests: ApiRequest[] = [];
  const equipment: LaneEquipment = {
    async observeVehicle(method) {
      return method === 'CAMPUS_PASS' ? { method, validationId: 'valid-pass' } : { method, observationId: 'reading' };
    },
    async selectValet() { return { assignmentId: 'assignment-2', label: 'Incoming duty' }; },
    ...options.devices,
  };
  const createClient = (auth: Authority) => createApiClient({
    authority: { ...auth, ...options.override }, correlationId: () => 'synthetic',
    transport: async request => {
      requests.push(request);
      if (request.path.endsWith('/availability')) return response(operations.getParkingAvailability.example.output);
      if (request.path.endsWith('/bays')) return response(operations.listParkingBays.example.output);
      return handler(request);
    },
  });
  return {
    authority, adapter, requests,
    async open() {
      await render(<ParkingInstallation adapter={adapter} equipment={equipment} createClient={createClient}>
        <Layout />
      </ParkingInstallation>);
      await press('Verify duty');
    },
  };
}

test('an unprovisioned tablet has no login shortcut or operational content', async () => {
  await render(<Layout />);
  expect(screen.getByText('Tablet locked')).toBeTruthy();
  expect(screen.queryByLabelText('Verify duty')).toBeNull();
  expect(screen.queryByText('Tenant capacity')).toBeNull();
});

test.each(['tenant', 'campus', 'resource', 'shiftId', 'principal', 'role'] as const)(
  'rejects a different %s in the API binding', async field => {
    const env = setup('parking', () => response(null), { override: { [field]: 'foreign' } });
    await env.open();
    expect(await screen.findByText('Tablet locked')).toBeTruthy();
    expect(env.requests).toHaveLength(0);
    expect(await env.adapter.storage.readSecret()).toBeNull();
  },
);

test('a guard with all mobility grants cannot enter the desk', async () => {
  const env = setup('guard', () => response(null));
  await env.open();
  expect(await screen.findByText('Tablet locked')).toBeTruthy();
  expect(env.requests).toHaveLength(0);
});

test('attendant falls back from an unreadable plate to the same pass and confirms a self-park bay', async () => {
  const env = setup('parking', request => {
    if (request.path.endsWith('/identifications')) return response(operations.identifyParkingVehicle.example.output);
    return response(ticket);
  }, { devices: { async observeVehicle(method) {
    return method === 'CAMPUS_PASS' ? { method, validationId: 'valid-pass' } : null;
  } } });
  await env.open();
  expect(await screen.findByText('Fixed bays used')).toBeTruthy();
  expect(screen.queryByText('Retrievals & handovers')).toBeNull();
  await press('Read plate');
  await screen.findByText(/No verified reading/);
  await press('Use campus pass');
  await screen.findByText('Vehicle ••42');
  await press('Select bay bay-1 on B1');
  const chosen = screen.getByRole('button', { name: 'Select bay bay-1 on B1', selected: true });
  expect(StyleSheet.flatten(chosen.props.style)).toMatchObject({
    backgroundColor: campusTheme.colors.ink, minHeight: campusTheme.target.standard,
  });
  expect(StyleSheet.flatten(screen.getByText('bay-1 · B1').props.style).color).toBe(campusTheme.colors.onInk);
  await press('Confirm entry');
  expect(await screen.findByText('Bay occupied · bay-1')).toBeTruthy();
  const entry = env.requests.find(request => request.path.endsWith('/sessions'));
  expect(JSON.parse(entry!.body!)).toEqual({ proof: { method: 'CAMPUS_PASS', validationId: 'valid-pass' },
    vehicleId: 'vehicle-1', mode: 'SELF', bayId: 'bay-1' });
  expect(entry?.headers['x-tenant-id']).toBe('alpha');
  expect(entry?.headers['x-campus-id']).toBe('north');
  expect(screen.queryByLabelText('Request exit and automatic fee')).toBeNull();
  await press('Lock & hand over');
  expect(await screen.findByText('Tablet locked')).toBeTruthy();
  expect(screen.queryByText('Vehicle ••42')).toBeNull();
});

test('a lost pass response fences the lane and recovers by operation ID without replaying the presentation', async () => {
  let committed = false;
  const env = setup('parking', request => {
    if (request.path.endsWith('/passes/validate')) throw new Error('lost response');
    const operationId = request.path.split('/').pop();
    return response({ operationId, version: 1, ...(committed ?
      { status: 'COMMITTED', resultId: 'verified-opaque-id' } : { status: 'PENDING' }) });
  }, { devices: { campusPassUnavailable: true, async scanPass(readerId) {
    return { readerId, scanId: 'test-scan', presentationRef: 'private-presentation' };
  } } });
  await env.open();
  await press('Use campus pass');
  await screen.findByText(/Confirmation is pending/);
  const saved = (await env.adapter.storage.readSlots())[0]!;
  expect(saved).not.toContain('private-presentation');
  expect(saved).not.toContain('test-scan');
  expect(screen.queryByLabelText('Read plate')).toBeNull();
  committed = true;
  await press('Check original status');
  await screen.findByText(/Obtain a fresh reading/);
  expect(env.requests.filter(request => request.method === 'POST')).toHaveLength(1);
  const lookup = '/api/v1/access-operations/' + JSON.parse(saved).operationId;
  expect(env.requests.filter(request => request.path === lookup)).toHaveLength(2);
  await press('Acknowledge result');
  await screen.findByLabelText('Use campus pass');
  expect(screen.queryByLabelText('Check linked vehicle')).toBeNull();
  expect(await env.adapter.storage.readSlots()).toEqual([null, null, null, null]);
});

test('a scan for a different reader cannot reach parking verification', async () => {
  const env = setup('parking', () => response(null), { devices: { async scanPass() {
    return { readerId: 'other-lane', scanId: 'another-scan', presentationRef: 'private-presentation' };
  } } });
  await env.open();
  await press('Use campus pass');
  await screen.findByText(/No verified scan/);
  expect(env.requests.filter(request => request.method === 'POST')).toHaveLength(0);
  expect(screen.queryByLabelText('Check linked vehicle')).toBeNull();
  expect(await env.adapter.storage.readSlots()).toEqual([null, null, null, null]);
});

test('only an explicit exception records an outstanding release, and never a second collection', async () => {
  let record: Output<'getParkingSession'> = ticket;
  const env = setup('parking', request => {
    if (request.path.endsWith('/identifications')) {
      return response({ ...operations.identifyParkingVehicle.example.output, activeSessionId: ticket.id });
    }
    if (request.path.endsWith('/exit')) record = pending;
    if (request.path.endsWith('/release')) record = operations.releaseParking.output.parse(operations.releaseParking.example.output);
    return response(record);
  });
  await env.open();
  await press('Read FASTag');
  await press('Request exit and automatic fee');
  await screen.findByText('Payment pending. Do not collect again.');
  await fireEvent.press(await screen.findByText('Provider timeout'));
  await press('Record exception and release');
  await screen.findByText('Exit authorised · bay-1');
  expect(screen.getByText('Payment pending. Do not collect again.')).toBeTruthy();
  expect(screen.queryByLabelText('Record exception and release')).toBeNull();
  expect(env.requests.filter(request => request.path.endsWith('/release')).map(request => JSON.parse(request.body!)))
    .toEqual([{ expectedVersion: pending.version, reason: 'PROVIDER_TIMEOUT' }]);
  expect(env.requests.some(request => request.path.includes('/payments'))).toBe(false);
});

test('no release without the separate grant, even on a pending payment', async () => {
  const env = setup('parking', request => response(request.path.endsWith('/identifications')
    ? { ...operations.identifyParkingVehicle.example.output, activeSessionId: ticket.id } : pending),
  { missing: operations.releaseParking.permission });
  await env.open();
  await press('Read FASTag');
  await screen.findByText(/Hold the vehicle/);
  expect(screen.queryByLabelText('Record exception and release')).toBeNull();
});

test('declined PIN leaves custody open, clears the form and requires a fresh confirmation', async () => {
  let attempts = 0;
  const env = setup('valet', request => {
    if (request.path.endsWith('/retrievals')) {
      return response(attempts === 2 ? { requests: [] } : operations.listValetRequests.example.output);
    }
    if (request.path.endsWith('/return')) {
      attempts++;
      return attempts === 1 ? response(null, 403) : response(operations.returnValetVehicle.example.output);
    }
    return response(null, 403);
  });
  await env.open();
  await press('Retrieve · bay-2');
  await fireEvent.changeText(screen.getByLabelText('Owner PIN'), '111111');
  await press('Verify PIN and return');
  await screen.findByText(/Return declined/);
  expect(screen.getByLabelText('Owner PIN').props.value).toBe('');
  expect(screen.getByLabelText('Owner PIN').props.secureTextEntry).toBe(true);
  expect(screen.getByLabelText('Owner PIN').props.autoComplete).toBe('off');
  expect(screen.queryByLabelText('Request exit and automatic fee')).toBeNull();
  await fireEvent.changeText(screen.getByLabelText('Owner PIN'), '012345');
  await press('Verify PIN and return');
  await screen.findByText('Return confirmed');
  expect(attempts).toBe(2);
  expect(screen.queryByLabelText('Owner PIN')).toBeNull();
  expect(await env.adapter.storage.readSlots()).toEqual([null, null, null, null]);
});

test('a pending return is fenced and status lookup reuses its operation ID without a PIN replay', async () => {
  let committed = false;
  const env = setup('valet', request => {
    if (request.path.endsWith('/retrievals')) return response(committed ? { requests: [] } : operations.listValetRequests.example.output);
    if (request.path.endsWith('/return')) throw new Error('synthetic interruption');
    return response({ id: request.path.split('/').pop(), result: committed
      ? { state: 'COMMITTED', entityId: valet.id, version: 5 } : { state: 'PENDING' } });
  });
  await env.open();
  await press('Retrieve · bay-2');
  await fireEvent.changeText(screen.getByLabelText('Owner PIN'), '912238');
  await press('Verify PIN and return');
  await screen.findByText(/Confirmation is pending/);
  const saved = (await env.adapter.storage.readSlots())[0]!;
  expect(saved).not.toContain('912238');
  expect(screen.queryByLabelText('Owner PIN')).toBeNull();
  const operationId = JSON.parse(saved).operationId;
  committed = true;
  await press('Check original status');
  await screen.findByText(/The original action was recorded/);
  expect(env.requests.filter(request => request.path.endsWith('/return'))).toHaveLength(1);
  expect(env.requests.filter(request => request.path.endsWith('/operations/' + operationId))).toHaveLength(2);
  await press('Acknowledge result');
  await screen.findByText(/No requests on this page/);
  await screen.findByText('Fixed bays used');
  expect(screen.queryByText('Previous work')).toBeNull();
  expect(await env.adapter.storage.readSlots()).toEqual([null, null, null, null]);
});

test('a transfer freezes PIN return and requires acceptance by the incoming duty', async () => {
  let offered = false;
  const outgoing = setup('valet', request => {
    if (request.path.endsWith('/retrievals')) return response(offered
      ? { requests: [] } : operations.listValetRequests.example.output);
    offered = true;
    return response(operations.offerValetCustody.example.output);
  });
  await outgoing.open();
  await press('Retrieve · bay-2');
  await press('Choose incoming valet');
  await press('Offer custody');
  await screen.findByText('Handover offered');
  expect(screen.queryByLabelText('Owner PIN')).toBeNull();
  expect(outgoing.requests.filter(request => request.path.endsWith('/handover'))).toHaveLength(1);
  await press('Lock & hand over');
  await screen.findByText('Tablet locked');
  await screen.unmount();
  const incoming = setup('valet', request => {
    if (request.path.endsWith('/retrievals')) return response({ requests: [{
      id: valet.id, version: 3, bayId: valet.bayId, task: { kind: 'HANDOVER', handoverId: 'handover-2' },
    }] });
    return response(operations.acceptValetCustody.example.output);
  });
  incoming.authority.principal = 'incoming';
  incoming.authority.shiftId = 'shift-B';
  await incoming.open();
  await press('Handover · bay-2');
  expect(screen.queryByLabelText('Owner PIN')).toBeNull();
  await press('Accept custody');
  await screen.findByText('Custody accepted');
  expect(incoming.requests.filter(request => request.path.endsWith('/acceptance')).map(request => JSON.parse(request.body!)))
    .toEqual([{ expectedVersion: 3, handoverId: 'handover-2' }]);
});

test('reader completion after handover cannot dispatch under the next tenant, campus or duty', async () => {
  let finish!: () => void;
  const env = setup('parking', () => response({ requests: [] }), { devices: {
    observeVehicle: () => new Promise(resolve => {
      finish = () => resolve({ method: 'FASTAG', observationId: 'previous-reader' });
    }),
  } });
  await env.open();
  await press('Read FASTag');
  await press('Lock & hand over');
  await screen.findByText('Tablet locked');
  Object.assign(env.authority, { principal: 'next', tenant: 'beta', campus: 'south', role: 'valet', shiftId: 'B' });
  await press('Verify duty');
  await screen.findByText('Valet desk');
  await act(async () => { finish(); });
  expect(env.requests.some(request => request.path.endsWith('/identifications'))).toBe(false);
  expect(screen.queryByText('Parking lane')).toBeNull();
});

test('zero due displays one receipt for the recorded host without a release or debit control', async () => {
  const env = setup('parking', request => response(request.path.endsWith('/identifications')
    ? { ...operations.identifyParkingVehicle.example.output, activeSessionId: ticket.id }
    : { ...ticket, state: 'EXITED', payer: 'HOST', settlement: {
      state: 'SETTLED', receiptId: 'receipt-free', feePaise: 0, cashPaise: 0, benefitPaise: 0, obligationId: 'free',
    } }));
  await env.open();
  await press('Read plate');
  await screen.findByText('Receipt receipt-free');
  expect(screen.getByText(/Host pays/)).toBeTruthy();
  expect(screen.getByText(/Fee .*0\.00/)).toBeTruthy();
  expect(screen.queryByLabelText('Record exception and release')).toBeNull();
  expect(env.requests.filter(request => request.method === 'POST')).toHaveLength(1);
});

test('valet receives a visitor vehicle and confirms owner PIN issuance without showing a PIN', async () => {
  const record = { ...valet, version: 1, service: { mode: 'VALET', custody: { state: 'PARKED' } } };
  const env = setup('valet', request => {
    if (request.path.endsWith('/retrievals')) return response({ requests: [] });
    if (request.path.endsWith('/identifications')) return response(operations.identifyParkingVehicle.example.output);
    return response(record);
  });
  await env.open();
  await press('Read plate');
  await press('Select bay bay-1 on B1');
  await press('Take custody and issue PIN');
  await screen.findByText(/Owner PIN issued/);
  expect(screen.queryByLabelText('Owner PIN')).toBeNull();
  expect(screen.queryByLabelText('Check EV charging')).toBeNull();
  const entry = env.requests.find(request => request.path.endsWith('/sessions'));
  expect(JSON.parse(entry!.body!).mode).toBe('VALET');
});

test('a contested assignment refreshes the bay list and does not confirm entry', async () => {
  const env = setup('parking', request => request.path.endsWith('/identifications')
    ? response(operations.identifyParkingVehicle.example.output)
    : response({ code: 'CONFLICT', retry: 'NEVER', correlationId: 'synthetic', message: 'occupied' }, 409));
  await env.open();
  await press('Read plate');
  await press('Select bay bay-1 on B1');
  await press('Confirm entry');
  await screen.findByText(/bay is unavailable/);
  expect(screen.queryByText('Bay occupied · bay-1')).toBeNull();
  expect(env.requests.filter(request => request.path.endsWith('/bays'))).toHaveLength(2);
  expect(env.requests.filter(request => request.path.endsWith('/sessions'))).toHaveLength(1);
});

test('the original release is checked on lost acknowledgement and the fee remains pending', async () => {
  const env = setup('parking', request => {
    if (request.path.endsWith('/identifications')) {
      return response({ ...operations.identifyParkingVehicle.example.output, activeSessionId: ticket.id });
    }
    if (request.path.endsWith('/release')) throw new Error('lost acknowledgement');
    if (request.path.includes('/operations/')) return response({ id: request.path.split('/').pop(),
      result: { state: 'COMMITTED', entityId: ticket.id, version: 3 } });
    return response(env.requests.some(req => req.path.endsWith('/release'))
      ? operations.releaseParking.example.output : pending);
  });
  await env.open();
  await press('Read FASTag');
  await fireEvent.press(await screen.findByText('Awaiting confirmation'));
  await press('Record exception and release');
  await screen.findByText(/exit authorised · v3/);
  expect(screen.getByText('Payment pending. Do not collect again.')).toBeTruthy();
  expect(env.requests.filter(request => request.path.endsWith('/release'))).toHaveLength(1);
});

test('a lost acceptance with verified non-receipt goes to a staffed case without automatic replay', async () => {
  const env = setup('valet', request => {
    if (request.path.endsWith('/retrievals')) return response({ requests: [{
      id: valet.id, version: 3, bayId: valet.bayId, task: { kind: 'HANDOVER', handoverId: 'handover-2' },
    }] });
    if (request.path.endsWith('/acceptance')) throw new Error('connection closed');
    return response({ id: request.path.split('/').pop(), result: { state: 'NOT_RECEIVED' } });
  });
  await env.open();
  await press('Handover · bay-2');
  await press('Accept custody');
  await screen.findByText(/No receipt was found/);
  expect(screen.queryByLabelText('Owner PIN')).toBeNull();
  await press('Send for review');
  await screen.findByText(/Review requested/);
  await screen.findByLabelText('Handover · bay-2');
  await screen.findByText('Fixed bays used');
  expect(env.requests.filter(request => request.path.endsWith('/acceptance'))).toHaveLength(1);
  expect(await env.adapter.storage.readSlots()).toEqual([null, null, null, null]);
});

test('staff reconcile the operator meter once using the reservation version', async () => {
  let complete = false;
  const env = setup('parking', request => {
    if (request.path.includes('/slots?')) return response(operations.listEvSlots.example.output);
    if (request.path.endsWith('/reconciliation')) complete = true;
    return response(complete ? operations.reconcileEvSession.example.output : operations.getEvReservation.example.output);
  }, { devices: { async readCharger() { return 'ev-1'; } } });
  await env.open();
  await press('Check EV charging');
  await screen.findByText(/charger-1/);
  await press('Read charging session');
  await screen.findByText('Meter meter-1 · 4000 to 6000 Wh');
  await press('Reconcile operator reading');
  await screen.findByText('Receipt receipt-3');
  expect(screen.queryByLabelText('Reconcile operator reading')).toBeNull();
  expect(env.requests.filter(request => request.path.endsWith('/reconciliation')).map(request => JSON.parse(request.body!)))
    .toEqual([{ expectedVersion: 4 }]);
});

test('a failed journal write blocks dispatch until the operator can check pending work', async () => {
  const env = setup('parking', () => response(null));
  env.adapter.storage.saveSlot = async () => { throw new Error('synthetic device locked'); };
  await env.open();
  await press('Read plate');
  await screen.findByText(/Cannot confirm submission/);
  expect(screen.queryByLabelText('Read FASTag')).toBeNull();
  expect(env.requests.every(request => request.method === 'GET')).toBe(true);
});

test('a failed cleanup hides all previous work until revocation succeeds', async () => {
  const env = setup('parking', () => response(null), { devices: { emergencyContact: 'Synthetic security desk' } });
  await env.open();
  await screen.findByText('Tenant capacity');
  env.adapter.revoke = async () => ({ sessionRevoked: true, bindingRevoked: false });
  await press('Lock & hand over');
  await screen.findByText('Handover paused');
  expect(screen.queryByText('Tenant capacity')).toBeNull();
  expect(screen.queryByLabelText('Verify duty')).toBeNull();
  expect(screen.getByText(/Synthetic security desk/)).toBeTruthy();
  env.adapter.revoke = async () => ({ sessionRevoked: true, bindingRevoked: true });
  await press('Finish handover');
  await screen.findByLabelText('Verify duty');
});

test('a denied queue never looks empty and can refresh after authority is restored', async () => {
  let denied = true;
  const env = setup('valet', () => denied ? response(null, 403) : response(operations.listValetRequests.example.output));
  await env.open();
  await screen.findByText(/Current details are unavailable/);
  expect(screen.queryByText(/No requests/)).toBeNull();
  expect(screen.queryByLabelText('Retrieve · bay-2')).toBeNull();
  denied = false;
  await press('Check again');
  await press('Retrieve · bay-2');
  await fireEvent.changeText(screen.getByLabelText('Owner PIN'), '145902');
  await press('Back to requests');
  await press('Retrieve · bay-2');
  expect(screen.getByLabelText('Owner PIN').props.value).toBe('');
  expect(env.requests.every(request => request.method === 'GET')).toBe(true);
});

test('a denied charger lookup cannot expose meter or recovery controls', async () => {
  let allowed = false;
  const env = setup('parking', request => {
    if (request.path.includes('/slots?')) return response({ slots: [], asOf: '2026-12-16T00:00:00Z' });
    return allowed ? response(operations.getEvReservation.example.output) : response(null, 403);
  }, { devices: { async readCharger() { return 'ev-1'; } }, missing: operations.reconcileEvSession.permission });
  await env.open();
  await press('Check EV charging');
  await screen.findByText('No upcoming slots at this facility.');
  await press('Refresh available slots');
  await press('Read charging session');
  await screen.findByText(/Current details are unavailable/);
  expect(screen.queryByText(/Meter meter/)).toBeNull();
  expect(screen.queryByLabelText('Reconcile operator reading')).toBeNull();
  allowed = true;
  await press('Check again');
  await screen.findByText(/Meter meter/);
  expect(screen.queryByLabelText('Reconcile operator reading')).toBeNull();
  await press('Refresh meter');
  await press('Back to lane');
  await screen.findByLabelText('Read FASTag');
});

test('a different duty sees neither the previous page nor the unfinished PIN', async () => {
  let switched = false;
  const env = setup('valet', request => response(switched ? { requests: [] }
    : request.path.includes('cursor=next') ? operations.listValetRequests.example.output
    : { nextCursor: 'next', requests: Array.from({ length: 8 }, (_, index) => ({
      ...operations.listValetRequests.example.output.requests[0], id: 'row-' + index, bayId: 'level-A-' + index,
    })) }));
  await env.open();
  await screen.findByLabelText('Retrieve · level-A-0');
  await press('More requests');
  await press('Retrieve · bay-2');
  await fireEvent.changeText(screen.getByLabelText('Owner PIN'), '432107');
  await press('Lock & hand over');
  await screen.findByText('Tablet locked');
  switched = true;
  Object.assign(env.authority, { principal: 'next', shiftId: 'shift-next', tenant: 'beta' });
  await press('Verify duty');
  await screen.findByText(/No requests on this page/);
  expect(screen.queryByLabelText('Owner PIN')).toBeNull();
  expect(screen.queryByLabelText('First requests')).toBeNull();
  expect(screen.queryByLabelText('Retrieve · level-A-0')).toBeNull();
  expect(env.requests.every(request => request.method === 'GET')).toBe(true);
});

test('a stale reader is never reused after a cancelled bay choice', async () => {
  const env = setup('parking', () => response(operations.identifyParkingVehicle.example.output));
  await env.open();
  await press('Read plate');
  await press('Select bay bay-1 on B1');
  await press('Refresh bays');
  await press('Clear vehicle');
  expect(screen.queryByText(/Campus identity/)).toBeNull();
  await press('Refresh capacity');
  expect(env.requests.filter(request => request.method === 'POST')).toHaveLength(1);
  expect(env.requests.some(request => request.path.endsWith('/sessions'))).toBe(false);
});

test.each([
  ['parking', 'requestParkingExit', 'park-1', 'park-2'],
  ['parking', 'releaseParking', 'park-1', 'park-2'],
  ['valet', 'offerValetCustody', 'park-1', 'park-2'],
  ['valet', 'acceptValetCustody', 'park-1', 'park-2'],
  ['valet', 'returnValetVehicle', 'park-1', 'park-2'],
  ['parking', 'reconcileEvSession', 'ev-1', 'ev-2'],
] as const)('%s recovery keeps %s ambiguous when a committed receipt identifies another record',
  async (role, name, businessRef, entityId) => {
    const operationId = 'bd265b3c-73af-45fc-9d19-dc9f8247474b';
    const env = setup(role, () => response({ id: operationId, result: { state: 'COMMITTED', entityId, version: 4 } }));
    const { principal, tenant, campus, resource, shiftId } = env.authority;
    const stored = JSON.stringify({ principal, tenant, campus, resource, shiftId, role, businessRef, operationId,
      operation: operations[name].permission, custody: 'physical', status: 'pending',
      createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
    await env.adapter.storage.saveSlot(0, stored);
    await env.open();
    await screen.findByText(/The outcome needs review/);
    expect(screen.queryByLabelText('Acknowledge result')).toBeNull();
    expect(screen.queryByText(/Return confirmed/)).toBeNull();
    expect(screen.queryByText('Reference ' + entityId)).toBeNull();
    expect(env.requests.map(request => request.path)).toEqual(['/api/v1/mobility/operations/' + operationId]);
    expect((await env.adapter.storage.readSlots())[0]).toBe(stored);
  });

test('a direct PIN return for another session cannot clear custody before verified recovery', async () => {
  let matched = false;
  const env = setup('valet', request => {
    if (request.path.endsWith('/retrievals')) return response(matched ? { requests: [] } : operations.listValetRequests.example.output);
    if (request.path.endsWith('/return')) return response({ ...operations.returnValetVehicle.example.output, id: 'park-1' });
    return response({ id: request.path.split('/').pop(),
      result: { state: 'COMMITTED', entityId: matched ? valet.id : 'park-1', version: 5 } });
  });
  await env.open();
  await press('Retrieve · bay-2');
  await fireEvent.changeText(screen.getByLabelText('Owner PIN'), '392610');
  await press('Verify PIN and return');
  await screen.findByText(/The outcome needs review/);
  expect(screen.queryByLabelText('Acknowledge result')).toBeNull();
  expect(screen.queryByText(/Return confirmed/)).toBeNull();
  const saved = (await env.adapter.storage.readSlots())[0]!;
  expect(JSON.parse(saved).businessRef).toBe(valet.id);
  expect(saved).not.toContain('392610');
  matched = true;
  await press('Check original status');
  await screen.findByText(/Return confirmed/);
  expect((await env.adapter.storage.readSlots())[0]).toBe(saved);
  await press('Acknowledge result');
  await screen.findByText(/No requests on this page/);
  await screen.findByText('Fixed bays used');
  expect(screen.queryByText('Previous work')).toBeNull();
  expect(env.requests.filter(request => request.path.endsWith('/return'))).toHaveLength(1);
  expect((await env.adapter.storage.readSlots())[0]).toBeNull();
});

test.each(['PREPAID', 'METERED'] as const)('%s controls act on the current booking and meter revision through interruption and completion', async billing => {
  const now = Date.now();
  const record: Output<'getEvReservation'> = {
    ...operations.getEvReservation.output.parse(operations.getEvReservation.example.output),
    vehicleId: 'car-1', state: 'CONFIRMED', version: 1, reading: undefined, billing,
    slot: { id: 'slot-1', chargerId: 'charger-test', tariffId: 'flat', version: 1,
      ...(billing === 'METERED' && { ratePaisePerKwh: 1250 }),
      startsAt: new Date(now - 60_000).toISOString(), endsAt: new Date(now + 60_000).toISOString() },
    settlement: billing === 'METERED' ? { state: 'UNPRICED', obligationId: 'ev-meter' }
      : { state: 'SETTLED', receiptId: 'charge-paid', feePaise: 100, benefitPaise: 0, cashPaise: 100, obligationId: 'ev-paid' },
  };
  const env = setup('parking', request => {
    if (request.path.endsWith('/reservations')) return response({ reservations: [record] });
    if (request.path.includes('/slots?')) return response({ slots: [] });
    if (request.path.endsWith('/reconciliation')) {
      const { action } = JSON.parse(request.body!);
      record.state = action === 'STOP' ? 'COMPLETED' : action === 'INTERRUPT' ? 'INTERRUPTED' : 'CHARGING';
      record.version++;
      if (billing === 'METERED' && action === 'STOP') {
        record.settlement = { state: 'PENDING', obligationId: 'ev-meter', feePaise: 750, benefitPaise: 100, cashPaise: 650 };
      }
      record.reading = { startWh: 500, latestWh: 500 + record.version * 100, providerSessionId: 'source',
        ...(billing === 'METERED' && { runningPaise: record.version * 125 }),
        meterId: 'meter-1', asOf: new Date().toISOString() };
    }
    return response(record);
  }, { devices: { controlsMeter: true } });
  await env.open();
  await press('Check EV charging');
  await press('View meter ev-1');
  if (billing === 'METERED') await screen.findByText('Metered · ₹12.50 per kWh');
  for (const [i, name] of ['Start charging', 'Read meter', 'Interrupt charging', 'Resume charging', 'Stop charging'].entries()) {
    await press(name);
    await screen.findByText('Meter meter-1 · 500 to ' + (700 + i * 100) + ' Wh');
    if (billing === 'METERED' && i === 0) await screen.findByText('Meter charge so far ₹2.50 · Billed at stop');
  }
  expect(screen.queryByText('Stop charging')).toBeNull();
  if (billing === 'METERED') {
    expect(screen.queryByText(/Meter charge so far/)).toBeNull();
    await screen.findByText('Payment pending. Do not collect again.');
    await screen.findByText('Fee ₹7.50');
  }
  expect(env.requests.filter(r => r.method === 'POST').map(r => JSON.parse(r.body!))).toEqual(
    ['START', 'READ', 'INTERRUPT', 'RESUME', 'STOP'].map((action, i) => ({ action, expectedVersion: i + 1 })));
  await press('Back to reservations');
  await screen.findByText('car-1 · charger-test · completed');
});

test('an unpriced reservation without metered billing never enables charging', async () => {
  const now = Date.now();
  const record = {
    ...operations.getEvReservation.example.output, state: 'CONFIRMED', reading: undefined,
    slot: { id: 'slot-1', chargerId: 'charger-test', tariffId: 'flat', version: 1, ratePaisePerKwh: 1250,
      startsAt: new Date(now - 60_000).toISOString(), endsAt: new Date(now + 60_000).toISOString() },
    settlement: { state: 'UNPRICED', obligationId: 'ev-unpaid' },
  };
  const env = setup('parking', request => {
    if (request.path.endsWith('/reservations')) return response({ reservations: [record] });
    if (request.path.includes('/slots?')) return response({ slots: [] });
    return response(record);
  }, { devices: { controlsMeter: true } });
  await env.open();
  await press('Check EV charging');
  await press('View meter ev-1');
  await screen.findByText('Payment must be verified before charging.');
  await press('Start charging');
  expect(env.requests.filter(r => r.method === 'POST')).toHaveLength(0);
});

test('a waiting valet request requires fresh matching lane evidence before taking custody', async () => {
  let observed = '';
  const env = setup('valet', request => {
    if (request.path.endsWith('/dropoffs')) return response(operations.listValetDropoffs.example.output);
    if (request.path.endsWith('/retrievals')) return response({ requests: [] });
    if (request.path.endsWith('/sessions')) return response({ sessions: [] });
    if (request.path.endsWith('/identifications')) {
      return response({ ...operations.identifyParkingVehicle.example.output, vehicleId: 'other' });
    }
    return response(null, 403);
  }, { devices: {
    linksPassages: true, pinOnRequest: true, campusPassUnavailable: true,
    async observeVehicle(method, _authority, _signal, observations) {
      observed = observations?.vehicleId ?? '';
      return method === 'PLATE' ? { method, observationId: 'entry-linked' } : null;
    },
  } });
  await env.open();
  await press('Check plate for vehicle-1');
  await screen.findByText(/does not match the selected vehicle/);
  expect(observed).toBe('vehicle-1');
  expect(screen.queryByText('Use campus pass')).toBeNull();
  expect(env.requests.filter(r => r.method === 'POST').map(r => r.path)).toEqual(['/api/v1/parking/identifications']);
});

test('the session list shows status without acting as fresh exit proof', async () => {
  const env = setup('parking', request => {
    if (request.path.endsWith('/sessions')) return response({ sessions: [ticket] });
    return response(ticket);
  });
  await env.open();
  await press('View parking sessions');
  await press('View session park-1');
  await screen.findByText('Use a fresh exit reading at the lane.');
  expect(screen.queryByText('Request exit and automatic fee')).toBeNull();
  expect(env.requests.every(r => r.method === 'GET')).toBe(true);
});

test('a valet must confirm readiness for the exact request before accepting an owner PIN', async () => {
  let current = operations.requestValetReturn.output.parse(valet);
  const env = setup('valet', request => {
    if (request.path.endsWith('/retrievals')) return response({ requests: [{
      id: current.id, version: current.version, bayId: current.bayId, task: { kind: 'RETRIEVAL', requestedAt: current.enteredAt },
    }] });
    if (request.path.endsWith('/ready')) current = operations.markValetReady.output.parse(operations.markValetReady.example.output);
    if (request.path.endsWith('/return')) current = operations.returnValetVehicle.output.parse(operations.returnValetVehicle.example.output);
    return response(current);
  }, { devices: { pinOnRequest: true } });
  await env.open();
  await press('Retrieve · bay-2');
  await screen.findByText('Mark vehicle ready');
  expect(screen.queryByLabelText('Owner PIN')).toBeNull();
  await press('Mark vehicle ready');
  await fireEvent.changeText(await screen.findByLabelText('Owner PIN'), '001234');
  await press('Verify PIN and return');
  await screen.findByText('Return confirmed');
  expect(env.requests.filter(r => r.method === 'POST').map(r => JSON.parse(r.body!))).toEqual([
    { expectedVersion: 2 }, { expectedVersion: 3, pin: '001234' },
  ]);
});

test.each(['matching', 'different'] as const)(
  'a confirmed return clears only the matching vehicle when the lane selection is %s',
  async selection => {
    const ready = { ...operations.markValetReady.example.output, payer: 'EMPLOYEE', vehicleId: 'vehicle-owner' };
    const other = { ...ready, id: 'park-other', vehicleId: 'vehicle-other', bayId: 'bay-other' };
    const selected = selection === 'matching' ? ready : other;
    let returned = false;
    let expiredReads = 0;
    const env = setup('valet', request => {
      if (request.path.endsWith('/retrievals')) return response({ requests: returned ? [] : [{
        id: ready.id, version: ready.version, bayId: ready.bayId, task: { kind: 'RETRIEVAL', requestedAt: ready.enteredAt },
      }] });
      if (request.path.endsWith('/dropoffs')) return response({ dropoffs: [] });
      if (request.path.endsWith('/identifications')) return response({
        ...operations.identifyParkingVehicle.example.output, vehicleId: selected.vehicleId, activeSessionId: selected.id,
      });
      if (request.path.endsWith('/sessions/' + other.id)) return response(other);
      if (request.path.endsWith('/sessions/' + ready.id)) {
        if (!returned) return response(ready);
        expiredReads++;
        return response(null, 404);
      }
      if (request.path.endsWith('/return')) {
        returned = true;
        return response({ ...operations.returnValetVehicle.example.output, payer: 'EMPLOYEE' });
      }
      return response(null, 403);
    }, { devices: { pinOnRequest: true } });
    await env.open();
    await press('Read plate');
    await screen.findByText('Bay occupied · ' + selected.bayId);
    await press('Retrieve · bay-2');
    await fireEvent.changeText(await screen.findByLabelText('Owner PIN'), '001234');
    await press('Verify PIN and return');
    await screen.findByText('Return confirmed');
    expect(screen.getByText(/Release the keys once/)).toBeTruthy();
    expect(screen.queryByLabelText('Owner PIN')).toBeNull();
    if (selection === 'matching') {
      expect(screen.queryByLabelText('Clear vehicle')).toBeNull();
      expect(screen.queryByText(/Campus identity/)).toBeNull();
      expect(screen.getByText('Receive vehicle')).toBeTruthy();
    } else {
      expect(screen.getByText('Bay occupied · ' + other.bayId)).toBeTruthy();
      expect(screen.getByLabelText('Clear vehicle')).toBeTruthy();
    }
    await press('Back to requests');
    await screen.findByText(/No requests on this page/);
    expect(screen.queryByText(/Current details are unavailable/)).toBeNull();
    expect(expiredReads).toBe(0);
  },
);
