import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AppState, Platform } from 'react-native';
import { operations, type Authority, type Output } from '@rmz/contracts';
import type { ApiRequest } from '@rmz/api-clients';
import { syntheticShift } from '../../../../packages/mobile-auth-session/tests/synthetic';
import { parseContext } from '../../../../tools/headrun/client/context';
import { openNativeStorage } from '../../../../tools/headrun/native/storage';
import * as transport from '../../../../tools/headrun/native/transport';
import RootLayout from '../app/_layout';

// The CommonJS test runtime loads the actual pilot module instead of Metro's
// asynchronous import. Keep the real login, native desk, provider and routes.
jest.mock('../src/pilot', () => ({
  loadPilot: async () => jest.requireActual('../../../../tools/headrun/mobile/facilities'),
}));
jest.mock('expo/virtual/env', () => ({ env: { EXPO_PUBLIC_RMZ_PILOT: '1' } }));
jest.mock('expo-router', () => ({
  get Slot() { return jest.requireActual<typeof import('../app/index')>('../app/index').default; },
}));
jest.mock('@shopify/flash-list', () => ({
  FlashList: jest.requireActual<typeof import('react-native')>('react-native').FlatList,
}));
jest.mock('../../../../tools/headrun/native/storage', () => ({
  nativeUUID: jest.requireActual<typeof import('node:crypto')>('node:crypto').randomUUID,
  openNativeStorage: jest.fn(),
}));
jest.mock('../../../../tools/headrun/native/transport', () => ({
  mobileApps: { facilities: 'Facilities' },
  requestNativeCode: jest.fn(async () => {}),
  verifyNativeCode: jest.fn(async () => ({ state: 'VERIFIED' })),
  rememberLogin: jest.fn(async () => {}),
  retirePriorLogin: jest.fn(async () => {}),
  logoutNative: jest.fn(async () => {}),
  nativeContext: jest.fn(),
  nativeApiTransport: jest.fn(),
}));

const previous = AppState.currentState;
beforeEach(() => {
  jest.useFakeTimers();
  jest.replaceProperty(process, 'env', { ...process.env, EXPO_PUBLIC_RMZ_PILOT: '1' });
  AppState.currentState = 'active';
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove() {} });
});
afterEach(() => {
  AppState.currentState = previous;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

async function press(name: string | RegExp) {
  await fireEvent.press(await screen.findByRole('button', { name }));
}

async function authenticate(resource = 'tower-a') {
  const technician: Authority = {
    principal: '11111111-2222-4333-8444-555555555555', role: 'facilities', tenant: 'headrun',
    campus: 'headrun-pilot', resource, sessionId: '11111111-aaaa-4111-b111-111111111111',
    grantId: 'staff-' + 'c'.repeat(64), shiftId: 'staff-shift-' + 'c'.repeat(64), grantVersion: 1,
    permissions: [operations.listServiceRequests.permission, operations.getServiceRequest.permission,
      operations.closeRepair.permission, operations.getWorkplaceOperation.permission],
  };
  const actor = parseContext('facilities', {
    portal: 'facilities', sessionId: technician.sessionId, authorities: [technician],
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  });
  const { storage } = syntheticShift('facilities', technician, {});
  jest.mocked(openNativeStorage).mockResolvedValue(storage);
  jest.mocked(transport.nativeContext).mockResolvedValue({ actor, csrf: 'synthetic' });
  await render(<RootLayout />);
  await fireEvent.changeText(await screen.findByLabelText('Work email'), 'technician@example.invalid');
  await press('Send sign-in code');
  await fireEvent.changeText(await screen.findByLabelText('Email code'), '123456');
  await press('Verify and sign in');
  expect(transport.verifyNativeCode).toHaveBeenCalledWith('facilities', 'email', '123456', expect.anything());
  expect(transport.nativeApiTransport).not.toHaveBeenCalled();
  return { technician, storage };
}

test('web leaves the pilot binding to the exporter, even with the native flag enabled', async () => {
  jest.replaceProperty(Platform, 'OS', 'web');
  await render(<RootLayout />);
  expect(screen.getByText(/This device needs setup/)).toBeTruthy();
  expect(screen.queryByLabelText('Work email')).toBeNull();
  expect(openNativeStorage).not.toHaveBeenCalled();
});

test('a technician without a matching tower is denied before any repair reads', async () => {
  await authenticate('tower-b');
  await screen.findByText(/No eligible duty/);
  expect(screen.queryByText('My repairs')).toBeNull();
  expect(transport.nativeApiTransport).not.toHaveBeenCalled();
});

test('W-20 native pilot checks a named duty before opening the assigned job and clears it on handover', async () => {
  const { technician, storage } = await authenticate();
  const calls: ApiRequest[] = [];
  const repair: Output<'closeRepair'> = {
    ...operations.updateRepairProgress.example.output, id: 'repair-A', title: 'Dim lobby lights',
    state: 'IN_PROGRESS', towerId: technician.resource, priority: 'HIGH', version: 3,
  };
  jest.mocked(transport.nativeApiTransport).mockReturnValue(async request => {
    calls.push(request);
    const headers = { 'x-correlation-id': request.headers['x-correlation-id'] };
    if (request.path.startsWith('/api/v1/requests?')) {
      return { headers, status: 200, body: { requests: [{ ...repair }], nextCursor: null } };
    }
    if (request.path === '/api/v1/requests/repair-A') return { headers, status: 200, body: {
      ...repair, details: 'Please inspect the switch.', progress: 'Checked wiring', assigneeId: technician.principal,
      photoRef: 'pilot-request-photo', resolution: repair.state === 'CLOSED' ? 'Replaced switch' : null,
    } };
    if (request.path === '/api/v1/requests/repair-A/close') {
      repair.state = 'CLOSED';
      repair.version++;
      return { headers, status: 200, body: { ...repair } };
    }
    return { headers, status: 403 };
  });
  await press('Sign in for duty');
  await press(/Open Dim lobby lights/);
  await screen.findByText('Please inspect the switch.');
  expect(transport.nativeContext).toHaveBeenLastCalledWith('facilities', expect.anything(), technician.sessionId);
  expect(transport.nativeApiTransport).toHaveBeenCalledWith('facilities', technician, 'synthetic', expect.any(Function));
  expect(screen.getByText(/No photo is uploaded/)).toBeTruthy();
  expect(screen.queryByText('Upload a work photo')).toBeNull();
  await fireEvent.changeText(screen.getByLabelText('What did you fix?'), 'Replaced switch');
  await press('Attach repair proof');
  await screen.findByText('Repair evidence · Simulated photo');
  await press('Close repair');
  await screen.findByText('Repair closed');
  expect(calls.filter(r => r.method === 'POST').map(r => JSON.parse(r.body!))).toEqual([{
    expectedVersion: 3, resolution: 'Replaced switch', proofRef: 'pilot-repair-repair-A',
    repairPhotoRef: 'pilot-repair-photo',
  }]);
  await press('Hand over');
  await screen.findByLabelText('Work email');
  expect(screen.queryByText(/Replaced switch|Dim lobby lights|My repairs/)).toBeNull();
  await waitFor(() => expect(transport.logoutNative).toHaveBeenCalledWith('facilities', technician.sessionId));
  expect(await storage.readSecret()).toBeNull();
});
