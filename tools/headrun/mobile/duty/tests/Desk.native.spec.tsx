import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react-native';
import { AppState, StyleSheet, Text, type AppStateStatus } from 'react-native';
import { operations, type Authority } from '@rmz/contracts';
import { OperationalProvider, useShiftSession } from '@rmz/mobile-auth-session';
import { campusTheme, SpecularButton } from '@rmz/mobile-design-system';

import { syntheticShift } from '../../../../../packages/mobile-auth-session/tests/synthetic';
import { parseContext } from '../../../client/context';
import { openNativeStorage } from '../../../native/storage';
import * as transport from '../../../native/transport';
import { Desk } from '../Desk.native';

jest.mock('expo/virtual/env', () => ({ env: { EXPO_PUBLIC_RMZ_PILOT: '1' } }));
jest.mock('../../../native/storage', () => ({
  nativeUUID: jest.requireActual<typeof import('node:crypto')>('node:crypto').randomUUID,
  openNativeStorage: jest.fn(),
}));
jest.mock('../../../native/transport', () => ({
  mobileApps: { 'front-office': 'Front Office' },
  nativeContext: jest.fn(), nativeApiTransport: jest.fn(), logoutNative: jest.fn(),
  requestNativeCode: jest.fn(), verifyNativeCode: jest.fn(), rememberLogin: jest.fn(), retirePriorLogin: jest.fn(),
}));

function Route() {
  const shift = useShiftSession();
  if (shift.phase === 'locked') return <SpecularButton label="Open desk" onPress={() => void shift.resume()} />;
  return shift.phase === 'active' && shift.isCurrent() ? <Text>{shift.scope.principal}</Text> : null;
}

const portal = 'front-office';
function TestApp() {
  return <Desk app={portal} commands={{}} install={({ adapter, createClient }, content) =>
    <OperationalProvider adapter={adapter} createClient={createClient}>{content}</OperationalProvider>}>
    <Route />
  </Desk>;
}

const previous = AppState.currentState;
const listeners = new Set<(state: AppStateStatus) => void>();
beforeEach(() => {
  jest.useFakeTimers();
  AppState.currentState = 'active';
  jest.spyOn(AppState, 'addEventListener').mockImplementation((event, handler) => {
    const listener = handler as (state: AppStateStatus) => void;
    if (event === 'change') listeners.add(listener);
    return { remove: () => listeners.delete(listener) };
  });
  jest.mocked(transport.verifyNativeCode).mockResolvedValue({ state: 'VERIFIED' });
  jest.mocked(transport.logoutNative).mockResolvedValue();
});
afterEach(async () => {
  await cleanup();
  AppState.currentState = previous;
  listeners.clear();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

function provision() {
  const sessionId = randomUUID();
  const authorities = ['', '-b'].map((suffix): Authority => ({
    sessionId, tenant: 'headrun', campus: 'headrun-pilot', role: 'reception', resource: 'desk-a',
    principal: 'pilot-reception' + suffix, shiftId: 'shift-reception' + suffix,
    grantId: 'pilot-reception' + suffix + '-desk-a', grantVersion: 1,
    permissions: [operations.listExpectedVisitors.permission],
  }));
  const actor = parseContext(portal, {
    portal, sessionId, expiresAt: new Date(Date.now() + 600_000).toISOString(), authorities,
  });
  const { storage } = syntheticShift(portal, authorities[0], {});
  jest.mocked(openNativeStorage).mockResolvedValue(storage);
  jest.mocked(transport.nativeContext).mockResolvedValue({ actor, csrf: 'synthetic' });
  jest.mocked(transport.nativeApiTransport).mockReturnValue(async () => {
    throw new Error('No business operation is expected on this test route');
  });
  return { storage, sessionId };
}

const press = async (name: string) => fireEvent.press(await screen.findByRole('button', { name }));
async function authenticate() {
  await fireEvent.changeText(await screen.findByLabelText('Work email'), 'desk@example.invalid');
  await press('Send sign-in code');
  await fireEvent.changeText(await screen.findByLabelText('Email code'), '123456');
  await press('Verify and sign in');
}

test('blocks the login screen on failed remote cleanup and preserves the original session reference', async () => {
  const { storage } = provision();
  const old = { sessionId: randomUUID(), bindingId: 'expired', version: 1 };
  await storage.rememberRevocation(old);
  jest.mocked(transport.logoutNative).mockRejectedValueOnce(new Error('Offline'));
  await render(<TestApp />);
  await screen.findByText('Sign-in is locked');
  expect(screen.queryByLabelText('Work email')).toBeNull();
  expect(transport.requestNativeCode).not.toHaveBeenCalled();
  expect(await storage.readRevocation()).toEqual(old);
  await press('Retry sign-out');
  await screen.findByLabelText('Work email');
  expect(transport.logoutNative).toHaveBeenLastCalledWith(portal, old.sessionId);
  expect(await storage.readRevocation()).toBeNull();
});

test('a relief choice cannot open before verification or outlive the foreground session', async () => {
  const { storage, sessionId } = provision();
  await render(<TestApp />);
  await authenticate();
  const pilot = await screen.findByText('Headrun pilot · Simulated operations only');
  expect(StyleSheet.flatten(pilot.props.style).color).toBe(campusTheme.colors.ink);
  await press('Reception B');
  expect(screen.getByRole('button', { name: 'Reception B', selected: true })).toBeTruthy();
  expect(transport.nativeApiTransport).not.toHaveBeenCalled();
  await press('Open desk');
  await screen.findByText('pilot-reception-b');
  expect(transport.nativeContext).toHaveBeenLastCalledWith(portal, expect.anything(), sessionId);
  expect(screen.queryByRole('button', { name: 'Reception' })).toBeNull();
  expect(screen.getByText('QR scanning is unavailable on this device.')).toBeTruthy();
  await act(async () => {
    AppState.currentState = 'background';
    for (const listener of [...listeners]) listener('background');
  });
  expect(screen.queryByText('pilot-reception-b')).toBeNull();
  expect(await storage.readSecret()).toBeNull();
  expect(transport.logoutNative).toHaveBeenCalledWith(portal, sessionId);
  await act(async () => {
    AppState.currentState = 'active';
    for (const listener of [...listeners]) listener('active');
  });
  expect((await screen.findByLabelText('Work email')).props.value).toBe('');
  expect(screen.queryByText('Open desk')).toBeNull();
});

test('the signed-in operator can leave before choosing a shift without opening an SDK', async () => {
  provision();
  await render(<TestApp />);
  await authenticate();
  await press('Sign out');
  expect((await screen.findByLabelText('Work email')).props.value).toBe('');
  expect(transport.nativeApiTransport).not.toHaveBeenCalled();
});
