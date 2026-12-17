import { expect, jest, test } from '@jest/globals';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { campusTheme } from '@rmz/mobile-design-system';
import { createApiClient, type ApiRequest } from '@rmz/api-clients';
import { operations, type Authority, type OperationName, type Output } from '@rmz/contracts';
import { syntheticShift } from '@rmz/mobile-auth-session/tests/synthetic';

import SecurityLayout from '../app/_layout';
import { SecurityProvider } from '../src/Equipment';
import type { SecurityDevice } from '../src/device';

jest.mock('expo-router', () => ({
  Slot: () => {
    const Home = jest.requireActual<typeof import('../app/index')>('../app/index').default;
    return <Home />;
  },
}));
const commands = {
  [operations.validateCampusPass.permission]: 'sensitive',
  [operations.confirmCampusPassage.permission]: 'sensitive',
  [operations.recordPatrolCheckpoint.permission]: 'routine',
  [operations.acceptIncident.permission]: 'sensitive',
  [operations.recordIncidentResponse.permission]: 'sensitive',
  [operations.admitPreapprovedVehicle.permission]: 'sensitive',
} as const;
const stamp = '2026-12-15T04:30:00Z';
const pass: Output<'validateCampusPass'> = {
  validationId: 'decision-a', kind: 'VISITOR', purpose: 'GATE', version: 1, expiresAt: '2098-12-31T12:00:00Z',
};

function fixture(allowed: OperationName[], serve: (request: ApiRequest) => unknown = () => undefined) {
  const auth: Authority = {
    tenant: 'tenant-a', campus: 'campus-a', principal: 'guard-a', role: 'guard', shiftId: 'shift-a',
    resource: 'gate-a', sessionId: 'session-a', grantId: 'grant-a', grantVersion: 2,
    permissions: allowed.map(key => operations[key].permission),
  };
  const calls: ApiRequest[] = [];
  const adapter = syntheticShift('security', auth, commands);
  const device: SecurityDevice = {
    assignment: () => ({ roundId: 'route-1', handovers: [{ dutyId: 'shift-b', label: 'West post' }] }),
    scanPass: async readerId => ({ readerId, scanId: 'scan-a', presentationRef: 'temporary-scan' }),
    checkpointProof: async () => 'opaque-proof',
  };
  function createClient(authority: Authority) {
    return createApiClient({
      authority, correlationId: () => 'trace-a',
      transport: async req => {
        calls.push(req);
        const body = await serve(req);
        const headers = { 'x-correlation-id': 'trace-a' };
        return typeof body === 'number' ? { status: body, headers } : { status: body ? 200 : 403, body, headers };
      },
    });
  }
  async function start() {
    await render(<SecurityProvider device={device} adapter={adapter} createClient={createClient}>
      <SecurityLayout />
    </SecurityProvider>);
    await press('Sign in for shift');
  }
  return { auth, adapter, calls, device, start };
}

async function press(name: string) {
  await fireEvent.press(await screen.findByRole('button', { name }));
}

test('a tablet without setup is covered, provides emergency guidance and offers no unlock credentials', async () => {
  await render(<SecurityLayout />);
  expect(screen.getByText('Shift locked')).toBeTruthy();
  expect(screen.queryByText('Sign in for shift')).toBeNull();
  expect(screen.getByText(/radio the control room/i)).toBeTruthy();
  expect(screen.queryByText('Campus pass')).toBeNull();
});

test('W-14 shows the assigned gate and exceptions, never a routine feed, host alert or physical confirmation', async () => {
  const { start, calls } = fixture(['listGateExceptions', 'validateCampusPass'], req => {
    if (req.path.includes('/gates/gate-a/exceptions')) {
      return { entryCount: 16, exceptions: [{ scanId: 'hidden-a', at: stamp, reason: 'EXPIRED' }] };
    }
    if (req.path.endsWith('/passes/validate')) return { ...pass, expiresAt: new Date(Date.now() + 30_000).toISOString() };
  });
  await start();
  await screen.findByText('16 entries today');
  expect(screen.getByText(/tenant-a · campus-a · Shift shift-a/)).toBeTruthy();
  expect(screen.getByText('Pass expired')).toBeTruthy();
  expect(screen.queryByText(/hidden-a/)).toBeNull();
  await press('Scan campus pass');
  await screen.findByText('Visitor pass verified');
  expect(screen.getByText(/reception for check-in/)).toBeTruthy();
  expect(screen.getByText(/Only the reader/)).toBeTruthy();
  expect(screen.queryByText(/temporary-scan/)).toBeNull();
  const posts = calls.filter(c => c.method === 'POST');
  expect(posts).toHaveLength(1);
  expect(JSON.parse(posts[0].body!)).toEqual({ readerId: 'gate-a', scanId: 'scan-a', presentationRef: 'temporary-scan' });
  expect(posts[0].headers['idempotency-key']).toBeTruthy();
  expect(calls.every(c => c.headers['x-tenant-id'] === 'tenant-a' && c.headers['x-campus-id'] === 'campus-a')).toBe(true);
  await press('Hand over');
  await screen.findByText('Shift locked');
  expect(screen.queryByText('Visitor pass verified')).toBeNull();
  expect(screen.queryByText(/tenant-a/)).toBeNull();
});

test.each(['supervisor', 'employee', 'visitor'])('denies %s and keeps supervisor reporting outside this tablet', async role => {
  const { auth, start, calls } = fixture(['getSecurityOverview']);
  auth.role = role;
  await start();
  await screen.findByText(/Shift not verified/);
  expect(screen.getByText('Shift locked')).toBeTruthy();
  expect(screen.queryByText('Hand over')).toBeNull();
  expect(calls).toHaveLength(0);
});

test('W-14 rejects a different reader, expired proof and camera failure before any success display', async () => {
  const { device, start, calls } = fixture(['validateCampusPass'], () => ({ ...pass, expiresAt: stamp }));
  device.scanPass = async () => ({ readerId: 'gate-b', scanId: 'scan-a', presentationRef: 'secret' });
  await start();
  await press('Scan campus pass');
  await screen.findByText(/Use the staffed procedure/);
  expect(calls).toHaveLength(0);
  device.scanPass = async () => { throw new Error('private device error'); };
  await press('Scan campus pass');
  await screen.findByText(/Use the staffed procedure/);
  expect(screen.queryByText(/private device error/)).toBeNull();
  expect(calls).toHaveLength(0);
  device.scanPass = async readerId => ({ readerId, scanId: 'scan-b', presentationRef: 'new-scan' });
  await press('Scan campus pass');
  await screen.findByText(/Use the staffed procedure/);
  expect(calls).toHaveLength(1);
  expect(screen.queryByText('Visitor pass verified')).toBeNull();
});

test('a late scan is discarded at handover, including after a fresh tenant and campus sign-in', async () => {
  const { start, device, auth, calls } = fixture(['validateCampusPass']);
  let finish!: () => void;
  device.scanPass = readerId => new Promise(resolve => {
    finish = () => resolve({ readerId, scanId: 'scan-a', presentationRef: 'never-replay' });
  });
  await start();
  await press('Scan campus pass');
  await screen.findByText('Checking…');
  await press('Hand over');
  await screen.findByText('Sign in for shift');
  Object.assign(auth, { principal: 'guard-b', tenant: 'tenant-b', campus: 'campus-b', shiftId: 'shift-b',
    sessionId: 'session-b', grantId: 'grant-b', resource: 'gate-b' });
  await press('Sign in for shift');
  await screen.findByText(/tenant-b · campus-b · Shift shift-b/);
  await act(async () => { finish(); });
  expect(calls).toHaveLength(0);
  expect(screen.queryByText(/gate-a|shift-a|never-replay/)).toBeNull();
});

test('W-14 binds a courier approval to the exact validation reference and server version', async () => {
  const { start, calls } = fixture(['validateCampusPass', 'resolveVisitorScan', 'admitPreapprovedVehicle'], req => {
    if (req.path.endsWith('/passes/validate')) return { ...pass, kind: 'COURIER', expiresAt: new Date(Date.now() + 30_000).toISOString() };
    if (req.path.endsWith('/visitor-scans/decision-a')) return { target: { kind: 'VEHICLE', id: 'permit-a', version: 3 } };
    if (req.path.endsWith('/vehicle-visits/permit-a/admissions')) return {
      id: 'permit-a', gateId: 'gate-a', kind: 'COURIER', startsAt: stamp, endsAt: pass.expiresAt, state: 'ADMITTED', version: 4,
    };
  });
  await start();
  await press('Scan campus pass');
  await press('Admit vehicle');
  await screen.findByText(/Vehicle admission confirmed/);
  const admission = calls.filter(c => c.path.endsWith('/admissions'));
  expect(admission).toHaveLength(1);
  expect(JSON.parse(admission[0].body!)).toEqual({ validationId: 'decision-a', expectedVersion: 3 });
  expect(screen.queryByText('Admit vehicle')).toBeNull();
});

test('W-14 records trusted checkpoint evidence and shows the authoritative completed round', async () => {
  const round = { roundId: 'route-1', dueAt: stamp, version: 4, remainingCheckpointIds: ['North'] };
  const completed = { ...round, completedAt: stamp, version: 5, remainingCheckpointIds: [] };
  let current: Output<'getPatrolRound'> = round;
  const { start, calls } = fixture(['getPatrolRound', 'recordPatrolCheckpoint'], req => {
    if (req.path.endsWith('/patrols/checkpoints')) current = completed;
    return current;
  });
  await start();
  await screen.findByText('1 stop remaining');
  await press('Verify stop North');
  await screen.findByText(/Patrol completed/);
  expect(screen.queryByText('Verify stop')).toBeNull();
  const [proof] = calls.filter(c => c.method === 'POST');
  expect(JSON.parse(proof.body!)).toEqual({ proofId: 'opaque-proof', roundId: 'route-1', checkpointId: 'North', expectedVersion: 4 });
});

test('a lost checkpoint reply uses the protected operation ID, blocks replay and recovers by status', async () => {
  let reference = '';
  const { start, calls } = fixture(['getPatrolRound', 'recordPatrolCheckpoint', 'getAccessOperationStatus'], req => {
    if (req.method === 'POST') { reference = req.headers['idempotency-key']; throw new Error('lost reply'); }
    if (req.path.includes('/access-operations/')) return { operationId: reference, status: 'COMMITTED', resultId: 'route-1', version: 2 };
    return { roundId: 'route-1', dueAt: stamp, version: 1, remainingCheckpointIds: ['East'] };
  });
  await start();
  await press('Verify stop East');
  await screen.findByText(/Confirmed by the server/);
  expect(calls.some(c => c.path.endsWith('/access-operations/' + reference))).toBe(true);
  await press('Verify stop East');
  expect(calls.filter(c => c.method === 'POST')).toHaveLength(1);
  await press('Acknowledge result');
  await waitFor(() => expect(screen.queryByText('Submission review')).toBeNull());
});

test('W-15 shows no location before acceptance, then records versioned arrival, escalation, offer and closure', async () => {
  const alert: Output<'acceptIncident'> = { incidentId: 'sos-a', openedAt: stamp, escalationLevel: 0, version: 1, state: 'OPEN' };
  const responses: string[] = [];
  const { start, calls } = fixture(['listIncidentAlerts', 'acceptIncident', 'getIncident', 'recordIncidentResponse'], req => {
    if (req.path.startsWith('/api/v1/incidents?')) return { alerts: alert.state === 'CLOSED' ? [] : [{ ...alert }] };
    if (req.path.endsWith('/incidents/sos-a')) return {
      ...alert, history: [], location: { source: 'MANUAL', landmark: 'Test lift', floor: 'B2', observedAt: stamp },
    };
    if (req.path.endsWith('/accept')) { alert.state = 'ACKNOWLEDGED'; alert.version++; return { ...alert }; }
    if (req.path.endsWith('/responses')) {
      const { response, expectedVersion } = JSON.parse(req.body!);
      if (expectedVersion !== alert.version) return 409;
      responses.push(response.action);
      if (response.action === 'ARRIVE') alert.state = 'ON_SCENE';
      if (response.action === 'ESCALATE') alert.escalationLevel++;
      if (response.action === 'CLOSE') alert.state = 'CLOSED';
      alert.version++;
      return { ...alert };
    }
  });
  await start();
  await screen.findByText('Accept SOS');
  const accept = screen.getByRole('button', { name: 'Accept SOS' });
  expect(StyleSheet.flatten(accept.props.style)).toMatchObject({
    backgroundColor: campusTheme.actions.danger.face,
    minHeight: campusTheme.target.standard,
  });
  expect(StyleSheet.flatten(screen.getByText('Accept SOS').props.style).color).toBe(campusTheme.actions.danger.label);
  expect(StyleSheet.flatten(screen.getByText('SOS response').props.style).color).toBe(campusTheme.colors.danger);
  expect(screen.queryByText(/Test lift/)).toBeNull();
  expect(calls.some(c => c.path.endsWith('/incidents/sos-a'))).toBe(false);
  await press('Accept SOS');
  await screen.findByText('Test lift · B2');
  expect(screen.getByText(/Reported landmark/)).toBeTruthy();
  await press('Mark arrival');
  await screen.findByText(/Arrival recorded/);
  await press('Escalate SOS');
  await screen.findByText(/Escalation recorded/);
  await press('Offer handover to West post');
  await screen.findByText(/Stay responsible/);
  await press('Close incident');
  await press('Resolved');
  await screen.findByText(/No active calls/);
  expect(StyleSheet.flatten(screen.getByText('SOS response').props.style).color).toBe(campusTheme.colors.ink);
  expect(screen.queryByText(/Test lift/)).toBeNull();
  expect(responses).toEqual(['ARRIVE', 'ESCALATE', 'OFFER', 'CLOSE']);
  expect(new Set(calls.filter(c => c.method === 'POST').map(c => c.headers['idempotency-key'])).size).toBe(5);
});

test('W-15 a rejected acceptance never reveals location or response controls', async () => {
  const { start, calls } = fixture(['listIncidentAlerts', 'acceptIncident', 'getIncident'], req => {
    if (req.method === 'GET') return { alerts: [{ incidentId: 'sos-a', openedAt: stamp, escalationLevel: 0, version: 1, state: 'OPEN' }] };
    return 403;
  });
  await start();
  await press('Accept SOS');
  await screen.findByText(/Access denied/);
  expect(screen.queryByText('Mark arrival')).toBeNull();
  expect(calls.some(c => c.path.endsWith('/incidents/sos-a'))).toBe(false);
});

test('a rejected SDK session locks promptly and clears every protected result', async () => {
  const { start } = fixture(['listGateExceptions'], () => 401);
  await start();
  await screen.findByText('Shift locked');
  expect(screen.queryByText('gate-a')).toBeNull();
});

test('W-15 hiding then reopening a transferred assignment cannot show a cached location', async () => {
  const alert = { incidentId: 'sos-b', openedAt: stamp, escalationLevel: 2, version: 3, state: 'ACKNOWLEDGED' };
  let assigned = true;
  const { start } = fixture(['listIncidentAlerts', 'getIncident'], req => {
    if (req.path.endsWith('/incidents/sos-b')) {
      return assigned ? { ...alert, history: [], location: { source: 'INDOOR', zoneId: 'East', floor: 'B1', observedAt: stamp } } : 403;
    }
    return { alerts: [alert] };
  });
  await start();
  await press('View assignment');
  await screen.findByText('East · B1');
  await press('Hide details');
  assigned = false;
  await press('View assignment');
  expect(screen.queryByText('East · B1')).toBeNull();
  await screen.findByText(/Access denied/);
  expect(screen.queryByText('East · B1')).toBeNull();
});

test('W-15 accepts an explicit handover and displays the staffed fallback when there is no reliable fix', async () => {
  const alert = { incidentId: 'sos-c', openedAt: stamp, escalationLevel: 1, version: 4, state: 'ON_SCENE' };
  const { start, calls } = fixture(['listIncidentAlerts', 'acceptIncident', 'getIncident'], req => {
    if (req.path.endsWith('/accept')) { alert.version++; return { ...alert }; }
    if (req.path.endsWith('/incidents/sos-c')) return { ...alert, history: [] };
    return { alerts: [{ ...alert }] };
  });
  await start();
  await press('Accept handover');
  await screen.findByText(/Location unavailable/);
  expect(screen.queryByText('Close incident')).toBeNull();
  const posted = calls.find(c => c.method === 'POST');
  expect(JSON.parse(posted!.body!)).toEqual({ expectedVersion: 4 });
});

test('W-14 missing vehicle admission goes to a staffed case and never replays the pass', async () => {
  const { start, calls } = fixture(['validateCampusPass', 'resolveVisitorScan', 'admitPreapprovedVehicle', 'getVisitorOperationStatus'], req => {
    if (req.path.endsWith('/passes/validate')) return { ...pass, kind: 'CAB', expiresAt: new Date(Date.now() + 60_000).toISOString() };
    if (req.path.endsWith('/visitor-scans/decision-a')) return { target: { kind: 'VEHICLE', id: 'permit-a', version: 2 } };
    if (req.path.endsWith('/admissions')) throw new Error('network unavailable');
    if (req.path.includes('/visitor-operations/')) return { outcome: { state: 'NOT_RECEIVED' } };
  });
  await start();
  await press('Scan campus pass');
  await press('Admit vehicle');
  await screen.findByText(/Submission not received/);
  await press('Refer to control room');
  await waitFor(() => expect(screen.queryByText('Submission review')).toBeNull());
  expect(screen.queryByText('Admit vehicle')).toBeNull();
  expect(screen.getByText(/fresh scan/)).toBeTruthy();
  expect(calls.filter(c => c.path.endsWith('/admissions'))).toHaveLength(1);
  expect(calls.filter(c => c.path.endsWith('/passes/validate'))).toHaveLength(1);
});

test('active drills are labelled and the guard has no broadcast or supervisor controls', async () => {
  const { start, calls } = fixture(['listCampusAlerts', 'getSecurityOverview', 'createEmergencyBroadcast'], () => ({
    alerts: [
      { broadcastId: 'drill', kind: 'DRILL', issuedAt: stamp, expiresAt: pass.expiresAt, version: 1, message: 'Exercise in progress' },
      { broadcastId: 'old', kind: 'EMERGENCY', issuedAt: stamp, expiresAt: stamp, version: 1, message: 'Expired message' },
    ],
  }));
  await start();
  await screen.findByText('Exercise in progress');
  expect(screen.getByText(/DRILL/)).toBeTruthy();
  expect(screen.queryByText('Expired message')).toBeNull();
  expect(calls.every(req => req.path.includes('/campus-alerts') && req.method === 'GET')).toBe(true);
});

test('failed cleanup withholds sign-in and urgent assistance remains available during recovery', async () => {
  const { start, adapter, device } = fixture(['validateCampusPass']);
  const contact = jest.fn(async () => { throw new Error('contact offline'); });
  device.contactControl = contact;
  await start();
  await screen.findByText('Scan campus pass');
  const clear = adapter.storage.clearSecret;
  adapter.storage.clearSecret = async () => { throw new Error('local storage unavailable'); };
  await press('Hand over');
  await screen.findByText(/Cleanup failed/);
  expect(screen.queryByText('Sign in for shift')).toBeNull();
  expect(screen.queryByText('Scan campus pass')).toBeNull();
  await press('Contact control room');
  await screen.findByText(/radio the control room/i);
  expect(contact).toHaveBeenCalledTimes(1);
  adapter.storage.clearSecret = clear;
  await press('Retry cleanup');
  await screen.findByText('Sign in for shift');
});

test('an unavailable gate is never counted as empty and can be refreshed after recovery', async () => {
  let available = false;
  const { start } = fixture(['listGateExceptions'], () => {
    if (!available) throw new Error('offline');
    return { entryCount: 0, exceptions: [] };
  });
  await start();
  await screen.findByText(/Connection unavailable/);
  expect(screen.queryByText('No exceptions at this post.')).toBeNull();
  available = true;
  await press('Try again');
  await screen.findByText('No exceptions at this post.');
});

test('checkpoint submission without durable journal storage cannot send', async () => {
  const { start, adapter, calls } = fixture(['getPatrolRound', 'recordPatrolCheckpoint'], () => ({
    roundId: 'route-1', dueAt: stamp, version: 1, remainingCheckpointIds: ['East'],
  }));
  adapter.storage.saveSlot = async () => { throw new Error('Unavailable'); };
  await start();
  await press('Verify stop East');
  await screen.findByText(/Unable to confirm/);
  expect(calls.some(c => c.method === 'POST')).toBe(false);
});

test('assigned vehicle approvals stay separate from verified admission and filter other posts', async () => {
  const permit = {
    id: 'permit-1', gateId: 'gate-a', kind: 'COURIER', version: 1, state: 'APPROVED',
    startsAt: stamp, endsAt: '2098-12-31T12:00:00Z',
  };
  const { start, calls } = fixture(['listVehiclePreapprovals'], req =>
    req.path.includes('vehicle-visits') ? { permits: [permit,
      { ...permit, id: 'wrong-post', gateId: 'gate-b' }, { ...permit, id: 'expired', endsAt: '2023-01-01T12:00:00Z' },
    ] } : undefined);
  await start();
  await screen.findByText('Courier · gate-a');
  expect(screen.queryByText(/wrong-post|expired|Admit vehicle/)).toBeNull();
  await press('Refresh approvals');
  expect(calls.every(call => call.method === 'GET')).toBe(true);
});

test('testing a crossing needs a current employee gate scan, explicit direction, a scoped device and a separate receipt', async () => {
  const { start, calls, device } = fixture(['validateCampusPass', 'confirmCampusPassage'], request => {
    if (request.path.endsWith('/validate')) return { ...pass, kind: 'EMPLOYEE' };
    if (request.path.endsWith('/passages')) return {
      purpose: 'GATE', readerId: 'gate-a', passageId: 'test-IN-decision-a', direction: 'IN', version: 1, occurredAt: stamp,
    };
  });
  device.simulatePassage = (id, direction) => 'test-' + direction + '-' + id;
  await start();
  expect(screen.queryByText('Simulate entry')).toBeNull();
  await press('Scan campus pass');
  await screen.findByText('Employee pass verified');
  expect(calls.filter(call => call.method === 'POST')).toHaveLength(1);
  await press('Simulate entry');
  await screen.findByText(/Simulated entry recorded/);
  expect(screen.queryByText('Simulate exit')).toBeNull();
  expect(JSON.parse(calls.find(call => call.path.endsWith('/passages'))!.body!)).toEqual({
    expectedVersion: 1, passageId: 'test-IN-decision-a',
  });
});
