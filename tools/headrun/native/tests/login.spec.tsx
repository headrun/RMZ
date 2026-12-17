import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react-native';
import { AppState, Text, type AppStateStatus } from 'react-native';
import { ApiError } from '../../../../packages/api-clients/src/index';
import { parseContext } from '../../client/context';
import { grants } from '../../runtime/grants';
import { NativeLogin } from '../login';
import type { NativePilotSession } from '../session';
import * as transport from '../transport';

jest.mock('../storage', () => ({ nativeUUID: jest.requireActual<typeof import('node:crypto')>('node:crypto').randomUUID }));
jest.mock('../transport', () => ({
  mobileApps: { customer: 'Employee', security: 'Security' },
  nativeContext: jest.fn(), verifyNativeCode: jest.fn(), requestNativeCode: jest.fn(),
  rememberLogin: jest.fn(), retirePriorLogin: jest.fn(), logoutNative: jest.fn(),
}));

const listeners = new Set<(state: AppStateStatus) => void>();
const previousActivity = AppState.currentState;
let current: NativePilotSession | undefined;
const mount = (portal: 'customer' | 'security' = 'customer', prepare?: () => Promise<void>) => {
  const session = { portal, sessionId: randomUUID(), expiresAtMs: Date.now() + 600_000, mfaVerified: false };
  const actor = parseContext(portal, { ...session, expiresAt: new Date(session.expiresAtMs).toISOString(),
    authorities: grants(session).map(row => row.authority) });
  jest.mocked(transport.nativeContext).mockResolvedValue({ actor, csrf: 'synthetic' });
  return render(
    <NativeLogin portal={portal} beforeLogin={prepare}>
      {session => { current = session; return <Text>Protected campus</Text>; }}
    </NativeLogin>,
  );
};
const press = async (name: string) => fireEvent.press(await screen.findByRole('button', { name }));
const text = async (label: string, value: string) => fireEvent.changeText(await screen.findByLabelText(label), value);
const change = (next: AppStateStatus) => act(async () => {
  AppState.currentState = next;
  for (const listener of [...listeners]) listener(next);
});
beforeEach(() => {
  jest.useFakeTimers();
  AppState.currentState = 'active';
  current = undefined;
  jest.spyOn(AppState, 'addEventListener').mockImplementation((event, handler) => {
    const listener = handler as (state: AppStateStatus) => void;
    if (event === 'change') listeners.add(listener);
    return { remove() { listeners.delete(listener); } };
  });
  jest.mocked(transport.retirePriorLogin).mockResolvedValue();
  jest.mocked(transport.logoutNative).mockResolvedValue();
  jest.mocked(transport.requestNativeCode).mockResolvedValue();
  jest.mocked(transport.verifyNativeCode).mockResolvedValue({ state: 'VERIFIED' });
});
afterEach(async () => {
  await cleanup();
  listeners.clear();
  AppState.currentState = previousActivity;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test('registration shows the verified reference only, then requires a fresh sign-in after approval', async () => {
  const caseId = randomUUID();
  jest.mocked(transport.verifyNativeCode).mockResolvedValueOnce({ state: 'REVIEW', caseId });
  await mount();
  await text('Work email', 'pilot@example.invalid');
  await press('Add company ID');
  await text('Company ID', 'headrun');
  await press('Send registration code');
  expect(transport.requestNativeCode).toHaveBeenCalledWith('customer', {
    email: 'pilot@example.invalid', intent: 'register', companyCode: 'headrun',
  }, expect.anything());
  await text('Email code', '003927');
  await press('Verify and register');
  expect(await screen.findByText('Waiting for approval')).toBeTruthy();
  expect(screen.getByText(caseId)).toBeTruthy();
  expect(screen.queryByLabelText('Email code')).toBeNull();
  expect(transport.nativeContext).not.toHaveBeenCalled();
  expect(transport.rememberLogin).not.toHaveBeenCalled();
  await press('Go to sign in');
  expect(screen.getByLabelText('Work email').props.value).toBe('');
  expect(screen.queryByText(caseId)).toBeNull();
  expect(transport.requestNativeCode).toHaveBeenCalledTimes(1);
  await text('Work email', 'pilot@example.invalid');
  await press('Send sign-in code');
  await text('Email code', '065327');
  await press('Verify and sign in');
  expect(await screen.findByText('Protected campus')).toBeTruthy();
  await act(async () => { await current!.logout(); });
  expect(current!.signal.aborted).toBe(true);
  expect(transport.logoutNative).toHaveBeenCalledWith('customer', current!.sessionId);
  expect(screen.queryByText('Protected campus')).toBeNull();
  expect(await screen.findByLabelText('Work email')).toBeTruthy();
});

test('backgrounding to read mail keeps the step, clears the code and retires a signed-in duty', async () => {
  const prepare = jest.fn(async () => {});
  await mount('security', prepare);
  expect(screen.queryByRole('button', { name: 'Use an employer code' })).toBeNull();
  await text('Work email', 'staff@example.invalid');
  await press('Send sign-in code');
  await text('Email code', '123');
  await change('background');
  await change('active');
  expect(screen.getByLabelText('Email code').props.value).toBe('');
  await text('Email code', '123456');
  await press('Verify and sign in');
  expect(await screen.findByText('Protected campus')).toBeTruthy();
  await change('inactive');
  expect(current!.signal.aborted).toBe(true);
  expect(screen.queryByText('Protected campus')).toBeNull();
  await change('active');
  expect(await screen.findByLabelText('Work email')).toBeTruthy();
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(transport.verifyNativeCode).toHaveBeenCalledTimes(1);
});

test('a failed cleanup blocks the next OTP, including on a shared device restart', async () => {
  const prepare = jest.fn(async () => {}).mockRejectedValueOnce(new Error('synthetic cleanup failure'));
  await mount('security', prepare);
  expect(await screen.findByText('Sign-in is locked')).toBeTruthy();
  expect(screen.getByText('For urgent help, radio the control room or go to a staffed desk.')).toBeTruthy();
  expect(screen.queryByLabelText('Work email')).toBeNull();
  expect(transport.retirePriorLogin).not.toHaveBeenCalled();
  await press('Retry sign-out');
  expect(await screen.findByLabelText('Work email')).toBeTruthy();
  expect(transport.retirePriorLogin).toHaveBeenCalledTimes(1);
  expect(prepare).toHaveBeenCalledTimes(2);
});

test('an unconfirmed employer code is never replayed and the next action only checks access', async () => {
  jest.mocked(transport.verifyNativeCode).mockRejectedValueOnce(new ApiError('UNAVAILABLE', 'pilot'));
  await mount();
  await press('Use an employer code');
  const code = 'a'.repeat(43);
  await text('Employer code', code);
  expect(screen.getByLabelText('Employer code').props.secureTextEntry).toBe(true);
  await press('Continue');
  expect(await screen.findByText('We couldn’t confirm sign-in')).toBeTruthy();
  expect(transport.verifyNativeCode).toHaveBeenCalledWith('customer', 'employer', code, expect.anything());
  await press('Check access');
  expect(await screen.findByLabelText('Work email')).toBeTruthy();
  expect(transport.verifyNativeCode).toHaveBeenCalledTimes(1);
  expect(transport.requestNativeCode).not.toHaveBeenCalled();
  expect(transport.nativeContext).not.toHaveBeenCalled();
});

test('invalid OTP clears the secret, respects resend delay and locks on failed foreground revalidation', async () => {
  await mount();
  await press('Sign in');
  await text('Work email', 'worker@example.invalid');
  await press('Send sign-in code');
  await act(async () => { await jest.advanceTimersByTimeAsync(61_000); });
  await press('Resend code');
  expect(transport.requestNativeCode).toHaveBeenCalledTimes(2);
  jest.mocked(transport.verifyNativeCode).mockRejectedValueOnce(new ApiError('UNAUTHENTICATED', 'pilot'));
  await text('Email code', '123456');
  await press('Verify and sign in');
  expect(screen.getByLabelText('Email code').props.value).toBe('');
  expect(screen.getByText(/Check your six-digit/)).toBeTruthy();
  await text('Email code', '092310');
  await press('Verify and sign in');
  expect(await screen.findByText('Protected campus')).toBeTruthy();
  jest.mocked(transport.nativeContext).mockRejectedValueOnce(new Error('stale'));
  await act(async () => { await jest.advanceTimersByTimeAsync(31_000); });
  expect(current!.signal.aborted).toBe(true);
  expect(screen.queryByText('Protected campus')).toBeNull();
  expect(await screen.findByLabelText('Work email')).toBeTruthy();
});

test('an interrupted proof cannot open protected UI after a foreground transition', async () => {
  let deliver!: () => void;
  jest.mocked(transport.verifyNativeCode).mockImplementationOnce(() => new Promise(resolve => {
    deliver = () => resolve({ state: 'VERIFIED' });
  }));
  await mount('security');
  await text('Work email', 'guard@example.invalid');
  await press('Send sign-in code');
  await text('Email code', '002343');
  await press('Verify and sign in');
  await change('inactive');
  await change('active');
  await act(async () => { deliver(); });
  expect(transport.nativeContext).not.toHaveBeenCalled();
  expect(screen.queryByText('Protected campus')).toBeNull();
  expect(await screen.findByLabelText('Work email')).toBeTruthy();
});

test('idle lock retires the local session even while periodic checks still succeed', async () => {
  await mount('security');
  await text('Work email', 'guard@example.invalid');
  await press('Send sign-in code');
  await text('Email code', '003927');
  await press('Verify and sign in');
  expect(await screen.findByText('Protected campus')).toBeTruthy();
  await act(async () => { await jest.advanceTimersByTimeAsync(300_001); });
  expect(current!.signal.aborted).toBe(true);
  expect(screen.queryByText('Protected campus')).toBeNull();
  expect(await screen.findByLabelText('Work email')).toBeTruthy();
});
