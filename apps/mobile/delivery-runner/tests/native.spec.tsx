import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { AppState, Platform } from 'react-native';
import type { Authority } from '@rmz/contracts';
import { parseContext } from '../../../../tools/headrun/client/context';
import { nativeUUID, openNativeStorage } from '../../../../tools/headrun/native/storage';
import {
  logoutNative, nativeApiTransport, nativeContext, requestNativeCode, verifyNativeCode,
} from '../../../../tools/headrun/native/transport';
import RunnerLayout from '../app/_layout';
import { fixture, picked, press } from './phone';

// Jest runs CommonJS. Load the same wrapper that Metro imports on pilot phones.
jest.mock('../src/pilot', () => {
  const runner = jest.requireActual('../../../../tools/headrun/mobile/delivery-runner');
  return { loadPilot: async () => runner };
});
// Keep the real login, native duty desk, provider, SDK and journal.
jest.mock('expo-router', () => ({
  get Slot() { return jest.requireActual<typeof import('../app/index')>('../app/index').default; },
}));
jest.mock('../../../../tools/headrun/native/storage', () => ({
  nativeUUID: jest.fn(), openNativeStorage: jest.fn(),
}));
jest.mock('../../../../tools/headrun/native/transport', () => ({
  mobileApps: { 'delivery-runner': 'Delivery Runner' },
  requestNativeCode: jest.fn(async () => {}), verifyNativeCode: jest.fn(async () => ({ state: 'VERIFIED' })),
  rememberLogin: jest.fn(async () => {}), retirePriorLogin: jest.fn(async () => {}),
  logoutNative: jest.fn(async () => {}), nativeContext: jest.fn(), nativeApiTransport: jest.fn(),
}));

const pilot = process.env.EXPO_PUBLIC_RMZ_PILOT;
const activity = AppState.currentState;
beforeEach(() => {
  jest.useFakeTimers();
  AppState.currentState = 'active';
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove() {} });
  process.env.EXPO_PUBLIC_RMZ_PILOT = '1';
});
afterEach(() => {
  AppState.currentState = activity;
  jest.restoreAllMocks();
  jest.useRealTimers();
  if (pilot === undefined) delete process.env.EXPO_PUBLIC_RMZ_PILOT;
  else process.env.EXPO_PUBLIC_RMZ_PILOT = pilot;
});

function named(phone: ReturnType<typeof fixture>, digit: 'a' | 'b') {
  const suffix = digit.repeat(64);
  return {
    ...phone.auth, tenant: 'headrun', campus: 'headrun-pilot',
    principal: '00000000-0000-4000-8000-' + digit.repeat(12),
    sessionId: '11111111-1111-4111-8111-' + digit.repeat(12),
    shiftId: 'staff-shift-' + suffix, grantId: 'staff-' + suffix,
  };
}

async function verify(grant: Authority) {
  jest.mocked(nativeContext).mockResolvedValue({
    actor: parseContext('delivery-runner', {
      portal: 'delivery-runner', authorities: [grant], sessionId: grant.sessionId,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    }),
    csrf: 'synthetic',
  });
  await fireEvent.changeText(await screen.findByLabelText('Work email'), 'runner@example.invalid');
  await press('Send sign-in code');
  await fireEvent.changeText(await screen.findByLabelText('Email code'), '123456');
  await press('Verify and sign in');
}

test('W-19 the native pilot admits only the signed-in runner and reconciles a lost proof after handover', async () => {
  const phone = fixture(picked);
  const outgoing = named(phone, 'a');
  const incoming = named(phone, 'b');
  const { storage } = phone.adapter;
  jest.mocked(openNativeStorage).mockResolvedValue(storage);
  jest.mocked(nativeUUID).mockImplementation(phone.adapter.reconciliation.newOperationId);
  jest.mocked(nativeApiTransport).mockReturnValue(phone.transport);

  await render(<RunnerLayout />);
  await verify(outgoing);
  expect(phone.calls).toHaveLength(0);
  await press('Sign in');
  await screen.findByText('Desk D-481');
  expect(screen.getByText(outgoing.shiftId).props.selectable).toBe(true);
  expect(screen.queryByText(incoming.shiftId)).toBeNull();
  await press('Transfer to a runner');
  await fireEvent.changeText(screen.getByLabelText('Incoming shift ID'), incoming.shiftId);
  await press('Offer transfer');
  await screen.findByText('Awaiting acceptance');
  expect(JSON.parse(phone.writes()[0].body!)).toEqual({ expectedVersion: 3, incomingShiftId: incoming.shiftId });
  expect(screen.queryByText('Desk D-481')).toBeNull();

  await press('Hand over shift');
  await screen.findByLabelText('Work email');
  expect(logoutNative).toHaveBeenCalledWith('delivery-runner', outgoing.sessionId);
  expect(await storage.readSecret()).toBeNull();
  expect(screen.queryByText(outgoing.shiftId)).toBeNull();
  phone.state.items = [{ ...picked, version: 4, state: 'TRANSFER_PENDING', action: 'ACCEPT_CUSTODY' }];
  const prior = phone.calls.length;
  await verify(incoming);
  await press('Sign in');
  await screen.findByText('Accept custody');
  expect(screen.getByText(incoming.shiftId).props.selectable).toBe(true);
  expect(screen.queryByText(outgoing.shiftId)).toBeNull();
  expect(phone.calls.slice(prior).some(call => call.path.endsWith('/destination'))).toBe(false);
  expect(jest.mocked(nativeApiTransport).mock.calls.map(([portal, grant]) => [portal, grant]))
    .toEqual([['delivery-runner', outgoing], ['delivery-runner', incoming]]);
  expect(requestNativeCode).toHaveBeenCalledTimes(2);
  expect(verifyNativeCode).toHaveBeenCalledTimes(2);

  await press('Accept custody');
  await screen.findByText('Desk D-481');
  phone.state.lost = '/delivered';
  phone.state.status = 'PENDING';
  await press('Delivered');
  await screen.findByText(/Still checking submission/);
  const key = phone.writes()[2].headers['idempotency-key'];
  expect((await storage.readSlots())[0]).toContain(key);
  expect(screen.queryByText('Delivered')).toBeNull();
  phone.state.status = 'COMMITTED';
  await press('Check status');
  await screen.findByText('Delivery confirmed');
  expect(phone.calls.filter(call => call.path.endsWith('/operations/' + key))).toHaveLength(2);
  expect(phone.writes().map(call => call.path.split('/').at(-1))).toEqual(['transfer', 'accept', 'delivered']);
  await press('Acknowledge');
  await screen.findByText('No pickups waiting');
  expect((await storage.readSlots()).every(slot => !slot)).toBe(true);
});

test('a grant for an unassigned outlet cannot open the pilot runner queue', async () => {
  const phone = fixture(picked);
  jest.mocked(openNativeStorage).mockResolvedValue(phone.adapter.storage);
  await render(<RunnerLayout />);
  await verify({ ...named(phone, 'b'), resource: 'outlet-b' });
  await screen.findByText(/No eligible duty/);
  expect(screen.queryByText('Sign in')).toBeNull();
  expect(nativeApiTransport).not.toHaveBeenCalled();
});

test('the native pilot flag does not install another provider on web', async () => {
  jest.replaceProperty(Platform, 'OS', 'web');
  await render(<RunnerLayout />);
  expect(screen.getByText('Delivery shift locked')).toBeTruthy();
  expect(openNativeStorage).not.toHaveBeenCalled();
});
