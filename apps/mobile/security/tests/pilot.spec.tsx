import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AppState, Platform } from 'react-native';
import type { ApiRequest } from '@rmz/api-clients';
import { operations, type Authority, type OperationName, type Output } from '@rmz/contracts';
import { syntheticShift } from '@rmz/mobile-auth-session/tests/synthetic';
import { parseContext } from '../../../../tools/headrun/client/context';
import { openNativeStorage } from '../../../../tools/headrun/native/storage';
import * as transport from '../../../../tools/headrun/native/transport';
import SecurityLayout from '../app/_layout';

jest.mock('expo-router', () => ({
  Slot: () => {
    const Home = jest.requireActual<typeof import('../app/index')>('../app/index').default;
    return <Home />;
  },
}));
jest.mock('expo/virtual/env', () => ({ env: { EXPO_PUBLIC_RMZ_PILOT: '1' } }));
// The Jest CommonJS runtime cannot evaluate a Metro dynamic import.
jest.mock('../src/pilot', () => ({
  loadPilot: async () => jest.requireActual('../../../../tools/headrun/mobile/security'),
}));

// Keep the real native login, Desk, shift controller, SDK, hooks and routes.
// The device vault, email service and pilot HTTP boundary are synthetic.
jest.mock('../../../../tools/headrun/native/storage', () => ({
  nativeUUID: jest.requireActual<typeof import('node:crypto')>('node:crypto').randomUUID,
  openNativeStorage: jest.fn(),
}));
jest.mock('../../../../tools/headrun/native/transport', () => ({
  mobileApps: { security: 'Security' },
  requestNativeCode: jest.fn(async () => {}),
  verifyNativeCode: jest.fn(async () => ({ state: 'VERIFIED' })),
  rememberLogin: jest.fn(async () => {}),
  retirePriorLogin: jest.fn(async () => {}),
  logoutNative: jest.fn(async () => {}),
  nativeContext: jest.fn(),
  nativeApiTransport: jest.fn(),
}));

const named = {
  principal: '11111111-2222-4333-8444-555555555555',
  grantId: 'staff-' + 'b'.repeat(64), shiftId: 'staff-shift-' + 'b'.repeat(64),
};
const legacy = { principal: 'pilot-guard', grantId: 'pilot-guard-gate-a', shiftId: 'shift-guard' };
const call = operations.createIncident.example.output;
const location = operations.acceptIncident.example.output.location;
const previousActivity = AppState.currentState;

beforeEach(() => {
  AppState.currentState = 'active';
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove() {} });
});
afterEach(() => {
  AppState.currentState = previousActivity;
  jest.restoreAllMocks();
});

function provision(allowed: OperationName[], serve: (request: ApiRequest) => unknown, override: Partial<Authority> = {}) {
  const guard: Authority = {
    ...named, sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', tenant: 'headrun', campus: 'headrun-pilot',
    role: 'guard', resource: 'gate-a', grantVersion: 1, permissions: allowed.map(key => operations[key].permission),
    ...override,
  };
  const context = {
    sessionId: guard.sessionId, portal: 'security', authorities: [guard], expiresAt: new Date(Date.now() + 600_000).toISOString(),
  };
  const calls: ApiRequest[] = [];
  const vault = syntheticShift('security', guard, {}).storage;
  jest.mocked(openNativeStorage).mockResolvedValue(vault);
  jest.mocked(transport.nativeContext).mockImplementation(async () => ({
    actor: parseContext('security', context), csrf: 'test-only',
  }));
  jest.mocked(transport.nativeApiTransport).mockReturnValue(async request => {
    calls.push(request);
    const headers = { 'x-correlation-id': request.headers['x-correlation-id'] };
    const body = await serve(request);
    return { status: body ? 200 : 403, headers, body };
  });
  return { guard, calls, vault };
}

async function press(name: string) {
  await fireEvent.press(await screen.findByRole('button', { name }));
}

async function signIn() {
  await render(<SecurityLayout />);
  await fireEvent.changeText(await screen.findByLabelText('Work email'), 'guard@example.invalid');
  await press('Send sign-in code');
  await fireEvent.changeText(await screen.findByLabelText('Email code'), '123456');
  await press('Verify and sign in');
}

test('standard web entry never mounts the native pilot login, even with the development flag', async () => {
  jest.replaceProperty(Platform, 'OS', 'web');
  await render(<SecurityLayout />);
  expect(screen.getByText('Shift locked')).toBeTruthy();
  expect(screen.queryByLabelText('Work email')).toBeNull();
  expect(openNativeStorage).not.toHaveBeenCalled();
});

test('a named guard with a different post cannot begin a shift or see an SOS', async () => {
  provision(['listIncidentAlerts'], () => ({ alerts: [call] }), { resource: 'other-gate' });
  await signIn();
  await screen.findByText(/No eligible duty/);
  expect(screen.queryByText('Sign in for shift')).toBeNull();
  expect(screen.queryByText('SOS response')).toBeNull();
  expect(transport.nativeApiTransport).not.toHaveBeenCalled();
});

test.each(['tenant', 'campus', 'role'])('the wrong %s cannot enter Security with a valid email code', async dimension => {
  provision(['listIncidentAlerts'], () => ({ alerts: [call] }), { [dimension]: 'elsewhere' });
  await signIn();
  await screen.findByText(/couldn’t confirm sign-in/);
  expect(screen.queryByText('Sign in for shift')).toBeNull();
  expect(transport.nativeApiTransport).not.toHaveBeenCalled();
});

test('a guard losing their assignment between login and duty verification returns to sign-in', async () => {
  provision(['listIncidentAlerts'], () => ({ alerts: [call] }));
  await signIn();
  jest.mocked(transport.nativeContext).mockRejectedValueOnce(new Error('Duty revoked'));
  await press('Sign in for shift');
  await screen.findByLabelText('Work email');
  expect(screen.queryByText('SOS response')).toBeNull();
  expect(transport.nativeApiTransport).not.toHaveBeenCalled();
});

test('an independent guard responds to a test SOS only after email and duty verification, then clears it at handover', async () => {
  let incident: Output<'createIncident'> = call;
  const { calls, guard, vault } = provision(['listIncidentAlerts', 'acceptIncident', 'getIncident',
    'recordIncidentResponse', 'validateCampusPass', 'confirmCampusPassage'], request => {
    if (request.path.endsWith('/accept')) {
      incident = { ...incident, state: 'ACKNOWLEDGED', version: 2 };
      return { ...incident, location };
    }
    if (request.path.endsWith('/responses')) {
      incident = { ...incident, state: 'ON_SCENE', version: 3 };
      return incident;
    }
    if (request.path.endsWith('/incidents/' + call.incidentId)) return { ...incident, location, history: [] };
    if (request.path.startsWith('/api/v1/incidents?')) return { alerts: [incident] };
  });
  await signIn();
  await screen.findByText('Sign in for shift');
  expect(calls).toHaveLength(0);
  expect(transport.verifyNativeCode).toHaveBeenCalledWith('security', 'email', '123456', expect.anything());
  expect(transport.nativeApiTransport).not.toHaveBeenCalled();
  await press('Sign in for shift');
  await screen.findByText('Accept SOS');
  expect(transport.nativeContext).toHaveBeenLastCalledWith('security', expect.anything(), guard.sessionId);
  expect(transport.nativeApiTransport).toHaveBeenCalledWith('security', guard, 'test-only', expect.any(Function));
  expect(screen.getByText(/Test SOS only/)).toBeTruthy();
  expect(screen.getByText(/Reader unavailable/)).toBeTruthy();
  expect(screen.queryByText(/Scan campus pass|Simulate entry|Test lift/)).toBeNull();
  expect(calls.every(request => request.path.startsWith('/api/v1/incidents?'))).toBe(true);
  await press('Accept SOS');
  await screen.findByText(/Test lift B/);
  await press('Mark arrival');
  await screen.findByText('Arrival recorded.');
  const posts = calls.filter(request => request.method === 'POST');
  expect(posts.map(request => JSON.parse(request.body!))).toEqual([
    { expectedVersion: 1 }, { expectedVersion: 2, response: { action: 'ARRIVE' } },
  ]);
  expect(new Set(posts.map(request => request.headers['idempotency-key'])).size).toBe(2);
  await press('Hand over');
  await screen.findByLabelText('Work email');
  expect(screen.queryByText(/Test lift|SOS response|Mark arrival/)).toBeNull();
  await waitFor(() => expect(transport.logoutNative).toHaveBeenCalledWith('security', guard.sessionId));
  expect(await vault.readSecret()).toBeNull();
});

test.each([named, legacy])('the pilot records only the assigned simulated patrol round for $principal', async operator => {
  const roundId = operator === legacy ? 'patrol-a' : 'patrol-' + operator.shiftId;
  const proofId = operator === legacy ? 'pilot-north-a' : roundId + '-north-a';
  const round = { roundId, dueAt: call.openedAt, version: 1, remainingCheckpointIds: ['north-a', 'lobby-a'] };
  const { calls } = provision(['getPatrolRound', 'recordPatrolCheckpoint'], request => {
    if (request.path.endsWith('/patrols/checkpoints')) {
      round.remainingCheckpointIds.shift();
      round.version++;
      return { ...round };
    }
    if (request.path.endsWith('/patrols/' + roundId)) return { ...round };
  }, operator);
  await signIn();
  await press('Sign in for shift');
  await screen.findByText(/Checkpoint verification is simulated/);
  expect(screen.queryByText('SOS response')).toBeNull();
  await press('Verify stop north-a');
  await screen.findByText('1 stop remaining');
  expect(calls.filter(request => request.method === 'POST').map(request => JSON.parse(request.body!))).toEqual([
    { roundId, checkpointId: 'north-a', proofId, expectedVersion: 1 },
  ]);
});
