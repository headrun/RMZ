import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AppState, Platform } from 'react-native';
import type { ApiRequest } from '@rmz/api-clients';
import { operations, type Authority, type OperationName } from '@rmz/contracts';
import { syntheticShift } from '@rmz/mobile-auth-session/tests/synthetic';
import { parseContext } from '../../../../tools/headrun/client/context';
import { openNativeStorage } from '../../../../tools/headrun/native/storage';
import * as transport from '../../../../tools/headrun/native/transport';
import Layout from '../app/_layout';

// Jest's CommonJS runtime uses the same pilot module via requireActual.
jest.mock('expo/virtual/env', () => ({ env: { EXPO_PUBLIC_RMZ_PILOT: '1' } }));
jest.mock('../src/pilot', () => ({
  loadPilot: async () => jest.requireActual('../../../../tools/headrun/mobile/parking-valet'),
}));

// Exercise the login, duty revalidation, API client and shift controller.
// Native device hosts, mail, HTTPS and the encrypted vault are simulated.
jest.mock('expo-router', () => ({ Slot: jest.requireActual<typeof import('../app/index')>('../app/index').default }));
jest.mock('react-native-gesture-handler', () => ({
  GestureHandlerRootView: jest.requireActual<typeof import('react-native')>('react-native').View,
}));
jest.mock('@shopify/flash-list', () => ({
  FlashList: jest.requireActual<typeof import('react-native')>('react-native').FlatList,
}));
jest.mock('../../../../tools/headrun/native/storage', () => ({
  nativeUUID: jest.requireActual<typeof import('node:crypto')>('node:crypto').randomUUID,
  openNativeStorage: jest.fn(),
}));
jest.mock('../../../../tools/headrun/native/transport', () => ({
  mobileApps: { 'parking-valet': 'Parking & Valet' },
  requestNativeCode: jest.fn(async () => {}),
  verifyNativeCode: jest.fn(async () => ({ state: 'VERIFIED' })),
  rememberLogin: jest.fn(async () => {}),
  retirePriorLogin: jest.fn(async () => {}),
  logoutNative: jest.fn(async () => {}),
  nativeContext: jest.fn(),
  nativeApiTransport: jest.fn(),
}));

const previous = AppState.currentState;
let background: () => void;
beforeEach(() => {
  AppState.currentState = 'active';
  const subscribers = new Set<() => void>();
  jest.spyOn(AppState, 'addEventListener').mockImplementation((event, listener) => {
    const notify = () => listener('background');
    if (event === 'change') subscribers.add(notify);
    return { remove() { subscribers.delete(notify); } };
  });
  background = () => {
    AppState.currentState = 'background';
    for (const notify of [...subscribers]) notify();
  };
});
afterEach(() => {
  AppState.currentState = previous;
  jest.restoreAllMocks();
});

const vehicleId = 'vehicle-m' + 'abcd'.repeat(8);
const plateHint = '••CDABCD';
const id = 'aaaaaaaa-1234-4567-8abc-999999999999';
const drop = 'bbbbbbbb-1234-4567-8abc-999999999999';
const ticket = { ...operations.openParkingSession.example.output, vehicleId, id, entryMethod: 'FASTAG' };
const proof = (method: string, direction: string, link?: string) => ({
  method, observationId: direction + '-' + vehicleId.slice('vehicle-'.length) + (link ? '-' + link : ''),
});
const match = { ...operations.identifyParkingVehicle.example.output, vehicleId, plateHint };
const press = async (name: string) => fireEvent.press(await screen.findByRole('button', { name }));
const lane: OperationName[] = ['identifyParkingVehicle', 'listParkingSessions', 'listParkingBays', 'openParkingSession',
  'getParkingSession'];

function provision(role: 'valet' | 'parking', allowed: OperationName[], serve: (request: ApiRequest) => unknown,
  override: Partial<Authority> = {}) {
  const authority: Authority = {
    principal: 'aaaaaaaa-1234-4567-8abc-111111111111', grantId: 'staff-' + 'b'.repeat(64),
    shiftId: 'staff-shift-' + 'b'.repeat(64), role, resource: 'parking-a', grantVersion: 1,
    tenant: 'headrun', campus: 'headrun-pilot', sessionId: 'aaaaaaaa-1234-4567-8abc-222222222222',
    permissions: allowed.map(name => operations[name].permission), ...override,
  };
  const vault = syntheticShift('parking-valet', authority, {}).storage;
  const calls: ApiRequest[] = [];
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  jest.mocked(openNativeStorage).mockResolvedValue(vault);
  jest.mocked(transport.nativeContext).mockImplementation(async () => ({
    actor: parseContext('parking-valet', { authorities: [authority], sessionId: authority.sessionId,
      portal: 'parking-valet', expiresAt }), csrf: 'synthetic',
  }));
  jest.mocked(transport.nativeApiTransport).mockReturnValue(async request => {
    calls.push(request);
    const headers = { 'x-correlation-id': request.headers['x-correlation-id'] };
    const body = request.path.endsWith('/bays') ? operations.listParkingBays.example.output : serve(request);
    return { status: body ? 200 : 403, headers, body };
  });
  const posts = () => calls.filter(request => request.method === 'POST').map(request => JSON.parse(request.body!));
  return { authority, vault, posts };
}

async function signIn() {
  await render(<Layout />);
  await fireEvent.changeText(await screen.findByLabelText('Work email'), 'attendant@example.invalid');
  await press('Send sign-in code');
  await fireEvent.changeText(await screen.findByLabelText('Email code'), '123456');
  await press('Verify and sign in');
  expect(transport.nativeApiTransport).not.toHaveBeenCalled();
}

test('a standard web launch cannot install the native pilot', async () => {
  jest.replaceProperty(Platform, 'OS', 'web');
  await render(<Layout />);
  expect(screen.getByText('Tablet locked')).toBeTruthy();
  expect(screen.queryByLabelText('Work email')).toBeNull();
  expect(openNativeStorage).not.toHaveBeenCalled();
});

test.each(['tenant', 'campus'] as const)('a different %s cannot open the parking lane', async dimension => {
  provision('parking', lane, () => undefined, { [dimension]: 'unassigned' });
  await signIn();
  await screen.findByText(/couldn’t confirm sign-in/);
  expect(screen.queryByText('Verify duty')).toBeNull();
  expect(transport.nativeApiTransport).not.toHaveBeenCalled();
});

test('entry and exit use the same employee vehicle with fresh evidence after verified parking duty', async () => {
  let parked = false;
  const { authority, vault, posts } = provision('parking', [...lane, 'requestParkingExit'], request => {
    if (request.path.endsWith('/identifications')) return parked ? { ...match, activeSessionId: id } : match;
    if (request.path.endsWith('/sessions')) {
      if (request.method === 'GET') return { sessions: parked ? [ticket] : [] };
      parked = true;
      return ticket;
    }
    if (request.path.endsWith('/' + id)) return ticket;
  });
  await signIn();
  await press('Verify duty');
  await screen.findByText('Parking lane');
  expect(transport.nativeContext).toHaveBeenLastCalledWith('parking-valet', expect.anything(), authority.sessionId);
  expect(transport.nativeApiTransport).toHaveBeenCalledWith('parking-valet', authority, 'synthetic', expect.any(Function));
  expect(screen.queryByLabelText('Use campus pass')).toBeNull();
  await press('Read FASTag');
  const field = await screen.findByLabelText('Employee vehicle ID');
  await fireEvent.changeText(field, vehicleId + '-' + id);
  await press('Read employee vehicle');
  expect(posts()).toHaveLength(0);
  await fireEvent.changeText(field, vehicleId);
  await press('Read employee vehicle');
  await press('Select bay bay-1 on B1');
  await press('Confirm entry');
  await screen.findByText('Bay occupied · bay-1');
  expect(screen.queryByText('Request exit and automatic fee')).toBeNull();
  await press('Clear vehicle');
  await press('Read plate');
  await press('Exit');
  await press('Vehicle ' + plateHint);
  await screen.findByLabelText('Request exit and automatic fee');
  expect(posts()).toEqual([
    { proof: proof('FASTAG', 'entry') },
    { proof: proof('FASTAG', 'entry'), vehicleId, bayId: 'bay-1', mode: 'SELF' },
    { proof: proof('PLATE', 'exit', id) },
  ]);
  await press('Lock & hand over');
  await screen.findByLabelText('Work email');
  expect(screen.queryByText('Vehicle ' + plateHint)).toBeNull();
  await waitFor(() => expect(transport.logoutNative).toHaveBeenCalledWith('parking-valet', authority.sessionId));
  expect(await vault.readSecret()).toBeNull();
});

test('a named valet can read the selected pending drop-off only, and a mismatched receipt cannot start custody', async () => {
  const waiting = { ...operations.requestValetDropoff.example.output, vehicleId, id: drop };
  const { posts } = provision('valet', [...lane, 'listValetDropoffs'], request => {
    if (request.path.endsWith('/dropoffs')) return { dropoffs: [waiting] };
    if (request.path.endsWith('/sessions')) return { sessions: [] };
    if (request.path.endsWith('/identifications')) return { ...match, vehicleId: 'vehicle-a' };
  });
  await signIn();
  await press('Verify duty');
  await press('Check plate for ' + vehicleId);
  await screen.findByLabelText('Vehicle ' + plateHint);
  expect(screen.queryByLabelText('Vehicle A')).toBeNull();
  expect(screen.queryByLabelText('Exit')).toBeNull();
  expect(screen.queryByLabelText('Employee vehicle ID')).toBeNull();
  await press('Vehicle ' + plateHint);
  await screen.findByText(/does not match the selected vehicle/);
  expect(posts()).toEqual([{ proof: proof('PLATE', 'entry', drop) }]);
  expect(screen.queryByLabelText('Take valet custody')).toBeNull();
});

test('backgrounding dismisses the open reader, clears unsaved vehicle input and sends no proof', async () => {
  const { posts, vault } = provision('parking', ['identifyParkingVehicle'], () => undefined);
  await signIn();
  await press('Verify duty');
  await press('Read plate');
  await fireEvent.changeText(await screen.findByLabelText('Employee vehicle ID'), vehicleId);
  await act(async () => { background(); });
  expect(screen.queryByDisplayValue(vehicleId)).toBeNull();
  expect(screen.queryByText('Parking lane')).toBeNull();
  expect(posts()).toEqual([]);
  await waitFor(async () => expect(await vault.readSecret()).toBeNull());
});
