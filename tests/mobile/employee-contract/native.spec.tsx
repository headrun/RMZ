import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { createApiClient, type ApiRequest } from '@rmz/api-clients';
import { operations, type Authority } from '@rmz/contracts';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { AccessibilityInfo } from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import EmployeeLayout from '../../../apps/mobile/employee/app/_layout';
import { parseContext } from '../../../tools/headrun/client/context';
import type { NativePilotSession } from '../../../tools/headrun/native/session';
import { grants, memberGrants, projectEmployeeSession } from '../../../tools/headrun/runtime/grants';

let mockSession: NativePilotSession | undefined;
jest.mock('../../../tools/headrun/native/login', () => ({
  NativeLogin: ({ portal, children }: { portal: string; children: (session: NativePilotSession) => ReactNode }) => {
    if (portal !== 'customer') throw new Error('Unexpected portal');
    return mockSession ? children(mockSession) : null;
  },
}));
jest.mock('expo-router', () => ({
  Slot: jest.requireActual<typeof import('../../../apps/mobile/employee/app/index')>(
    '../../../apps/mobile/employee/app/index',
  ).default,
}));
jest.mock('react-native-gesture-handler', () => ({
  GestureHandlerRootView: jest.requireActual<typeof import('react-native')>('react-native').View,
}));
jest.mock('react-native-qrcode-svg', () => ({ __esModule: true, default: jest.fn(() => null) }));
jest.mock('../../../apps/mobile/employee/src/domain/fixtures', () => {
  throw new Error('Native Employee must never import preview fixtures');
});

const metrics = {
  insets: { top: 45, left: 0, right: 0, bottom: 34 },
  frame: { x: 0, y: 0, width: 390, height: 844 },
};
const entry = () => <SafeAreaProvider initialMetrics={metrics}><EmployeeLayout /></SafeAreaProvider>;
const press = async (name: string) => fireEvent.press(await screen.findByRole('button', { name }));
const tab = async (name: string) => fireEvent.press(await screen.findByRole('tab', { name }));

function delayedReply() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  jest.spyOn(AccessibilityInfo, 'isReduceTransparencyEnabled').mockResolvedValue(true);
});
afterEach(async () => {
  await act(async () => { mockSession?.close(); });
  mockSession = undefined;
  await cleanup();
  jest.restoreAllMocks();
});

function signedIn(options: { delay?: Promise<void>; missingGrant?: boolean; delayPass?: Promise<void> } = {}) {
  const base = { portal: 'customer', sessionId: randomUUID(), expiresAtMs: Date.now() + 600_000, mfaVerified: false };
  const sample = grants(base)[0];
  const { tenant, campus, role } = sample.authority;
  const source = { ...base, principal: randomUUID(), tenant, campus, role };
  const rows = memberGrants(source, {
    ...sample, authority: {
      ...sample.authority, principal: source.principal, grantId: randomUUID(), resource: randomUUID(), grantVersion: 3,
    },
  });
  const primary = rows[0].authority;
  const identity = projectEmployeeSession(source, primary, undefined, 50, rows)!;
  const displayName = 'Employee ' + primary.resource.slice(0, 8).toUpperCase();
  const context = parseContext('customer', {
    ...base, authorities: rows.map(row => row.authority), expiresAt: identity.expiresAt,
    member: { displayName },
  });
  const incident = { ...operations.createIncident.example.output, openedAt: new Date().toISOString() };
  const pending = new AbortController();
  const calls: (ApiRequest & { actor: Authority })[] = [];
  const clients: (() => boolean)[] = [];
  const newId = jest.fn(() => randomUUID());
  const close = () => pending.abort();
  const logout = jest.fn(async () => close());
  const reject = async () => { throw new Error('Unexpected credential or journal request'); };
  const session: NativePilotSession = {
    ...context, newId, signal: pending.signal, close, logout, journal: reject, tenant: reject,
    async revalidate() { return !pending.signal.aborted; },
    createClient(actor) {
      const api = createApiClient({
        authority: actor, correlationId: randomUUID,
        async transport(request) {
          calls.push({ ...request, actor });
          const path = request.path.split('?')[0];
          const reply = (body: unknown) => ({
            status: 200, headers: { 'x-correlation-id': request.headers['x-correlation-id'] }, body,
          });
          switch (path) {
            case operations.getIdentitySession.path:
              await options.delay;
              return reply(options.missingGrant ? { ...identity, grants: identity.grants.slice(1) } : identity);
            case operations.issueCampusCredential.path:
              await options.delayPass;
              return reply({
                ...operations.issueCampusCredential.example.output, medium: 'ROTATING_QR',
                presentationRef: 'synthetic-issued-credential', expiresAt: new Date(Date.now() + 30_000).toISOString(),
              });
            case operations.createIncident.path:
              return reply(request.method === 'GET' ? { alerts: [] } : incident);
            case operations.getIncident.path.replace('{id}', incident.incidentId):
              return reply({ ...incident, history: [] });
            case operations.listCampusAlerts.path: return reply({ alerts: [] });
            case operations.listExpectedVisitors.path: return reply({ visits: [] });
            case operations.listParkingSessions.path: return reply({ sessions: [] });
            case operations.getConsentChoices.path: return reply({ choices: [] });
            case operations.getHome.path:
              return reply({ snapshot: 'home', refreshAt: new Date(Date.now() + 90_000).toISOString(), actions: [], items: [] });
            case operations.listMyBookings.path:
            case operations.listMyFoodOrders.path:
            case operations.listMyEventRegistrations.path:
            case operations.listCampusEvents.path:
            case operations.listBookingSlots.path: return reply({ items: [] });
            default: throw new Error('Unexpected operation');
          }
        },
      });
      clients.push(() => api.matches(actor));
      return api;
    },
  };
  mockSession = session;
  return { calls, clients, primary, session, logout, newId, displayName };
}

test('Native entry waits for verified membership, requests a pilot QR and sends a one-tap test SOS', async () => {
  const app = await render(entry());
  expect(screen.queryByTestId('employee-display')).toBeNull();
  const identity = delayedReply();
  const { calls, primary, newId } = signedIn({ delay: identity.promise });
  await app.rerender(entry());
  expect(screen.getByText('Checking your campus access…')).toBeTruthy();
  expect(calls.map(row => row.path)).toEqual([operations.getIdentitySession.path]);
  expect(screen.queryByTestId('employee-display')).toBeNull();
  await act(async () => identity.resolve());
  await press('Show pass');
  expect(await screen.findByRole('image', { name: /Temporary Headrun pilot QR/ })).toBeTruthy();
  expect(jest.mocked(QRCode).mock.lastCall?.[0].value).toEqual('synthetic-issued-credential');
  const issue = calls.find(row => row.method === 'POST')!;
  expect(issue.actor).toEqual(primary);
  expect(issue.path).toBe(operations.issueCampusCredential.path);
  expect(JSON.parse(issue.body!).issuanceId).toEqual(newId.mock.results[0].value);
  await press('Send test SOS');
  expect(await screen.findByText('Waiting for acknowledgement')).toBeTruthy();
  expect(screen.queryByTestId('campus-pass-qr', { includeHiddenElements: true })).toBeNull();
  const commands = calls.filter(row => row.method === 'POST');
  expect(commands.map(row => row.path)).toEqual([operations.issueCampusCredential.path, operations.createIncident.path]);
  expect(commands[1].actor).toEqual(primary);
  expect(JSON.parse(commands[1].body!)).not.toHaveProperty('location');
  await press('Test call to security');
  await press('Share a landmark');
  await press('End test call');
  expect(screen.getByText('Test call ended. Nobody was contacted.')).toBeTruthy();
  expect(calls.filter(row => row.method === 'POST')).toHaveLength(2);
});

test('Native profile shows the scoped employee, preserves device text settings and clears the tree on logout', async () => {
  const { logout, clients, displayName } = signedIn();
  await render(entry());
  await tab('Me');
  expect(screen.getByText(displayName)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'All portals' })).toBeNull();
  await press('Accessibility');
  expect(screen.getByText(/device’s accessibility settings to adjust text size/)).toBeTruthy();
  await fireEvent.press(screen.getByRole('switch', { name: 'Reduce motion' }));
  await press('Save changes');
  expect(screen.getByText('Saved for this session.')).toBeTruthy();
  await press('Back');
  await press('Sign out');
  expect(logout).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('employee-display', { includeHiddenElements: true })).toBeNull();
  expect(screen.queryByText(displayName, { includeHiddenElements: true })).toBeNull();
  expect(clients.length).toBeGreaterThan(0);
  expect(clients.some(live => live())).toBe(false);
});

test('A missing employment in the identity response closes every client before rendering campus data', async () => {
  const { session, clients, calls } = signedIn({ missingGrant: true });
  await render(entry());
  await waitFor(() => expect(session.signal.aborted).toBe(true));
  expect(calls.map(row => row.path)).toEqual([operations.getIdentitySession.path]);
  expect(screen.queryByTestId('employee-display', { includeHiddenElements: true })).toBeNull();
  expect(clients.some(live => live())).toBe(false);
  expect(QRCode).not.toHaveBeenCalled();
});

test('A foreign campus resource cannot open even the first identity client', async () => {
  const { session, clients } = signedIn();
  mockSession = { ...session, authorities: session.authorities.map((row, i) => i === 1 ? { ...row, campus: 'other' } : row) };
  await render(entry());
  await waitFor(() => expect(session.signal.aborted).toBe(true));
  expect(screen.queryByTestId('employee-display', { includeHiddenElements: true })).toBeNull();
  expect(clients).toHaveLength(0);
});

test('A late credential after lock cannot populate the next employee’s session', async () => {
  const credential = delayedReply();
  const first = signedIn({ delayPass: credential.promise });
  const app = await render(entry());
  await press('Show pass');
  const issue = first.calls.find(row => row.path === operations.issueCampusCredential.path)!;
  expect(issue.signal.aborted).toBe(false);
  await act(async () => first.session.close());
  expect(issue.signal.aborted).toBe(true);
  expect(screen.queryByTestId('employee-display', { includeHiddenElements: true })).toBeNull();
  signedIn();
  await app.rerender(entry());
  await screen.findByRole('tab', { name: 'Today', selected: true });
  await act(async () => credential.resolve());
  expect(screen.queryByTestId('campus-pass-qr', { includeHiddenElements: true })).toBeNull();
  expect(QRCode).not.toHaveBeenCalled();
  expect(first.clients.some(live => live())).toBe(false);
});
