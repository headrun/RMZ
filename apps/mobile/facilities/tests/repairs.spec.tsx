import { expect, jest, test } from '@jest/globals';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { StyleSheet, Text } from 'react-native';
import { campusTheme } from '@rmz/mobile-design-system';
import { createApiClient, type ApiRequest } from '@rmz/api-clients';
import { operations, type Authority, type Output } from '@rmz/contracts';
import { syntheticShift } from '../../../../packages/mobile-auth-session/tests/synthetic';
import { privatePhotos } from '../../../../tools/headrun/mobile/facilitiesPhoto.tsx';
import { chooseRepairPhoto, readRepairPhoto } from '../../../../tools/headrun/media/client';
import RootLayout from '../app/_layout';
import Facilities from '../app/index';
import { FacilitiesProvider, type FacilitiesDevice } from '../src/device';

jest.mock('expo-router', () => ({ Slot: () => null }));
// Exercise the web adapter explicitly, with the picker and remote file store isolated.
jest.mock('../../../../tools/headrun/media/client', () => ({
  ...jest.requireActual<typeof import('../../../../tools/headrun/media/client')>('../../../../tools/headrun/media/client'),
  chooseRepairPhoto: jest.fn(), readRepairPhoto: jest.fn(),
}));
// Jest has no native list measurement. Keep the actual item renderer and controls.
jest.mock('@shopify/flash-list', () => ({
  FlashList: jest.requireActual<typeof import('react-native')>('react-native').FlatList,
}));

const commands = {
  [operations.updateRepairProgress.permission]: 'routine',
  [operations.closeRepair.permission]: 'routine',
} as const;
const technician = 'technician-A';
const jobTitle = 'Inspect the lobby lighting';
const now = '2026-12-15T12:00:00Z';
type Job = Output<'getServiceRequest'>;

function fixture() {
  const authority: Authority = {
    principal: technician, role: 'facilities', tenant: 'tenant-A', campus: 'campus-A', resource: 'tower-A',
    shiftId: 'duty-A', sessionId: 'session-A', grantId: 'grant-A', grantVersion: 2,
    permissions: [...Object.keys(commands), operations.listServiceRequests.permission,
      operations.getServiceRequest.permission, operations.getWorkplaceOperation.permission,
      operations.getRatingSummary.permission],
  };
  const adapter = syntheticShift('facilities', authority, commands);
  const job: Job = {
    id: 'repair-7', title: jobTitle, version: 2, state: 'ASSIGNED', overdue: true, dueAt: now,
    priority: 'URGENT', towerId: 'tower-A', locationId: 'floor-6', updatedAt: now,
    details: 'A light flickers by the lift.', progress: null, assigneeId: technician, resolution: null,
  };
  function summary(): Output<'closeRepair'> {
    return {
      id: job.id, title: job.title, version: job.version, state: job.state, overdue: job.overdue,
      dueAt: job.dueAt, priority: job.priority, towerId: job.towerId, locationId: job.locationId,
      updatedAt: job.updatedAt,
    };
  }
  const requests: ApiRequest[] = [];
  const initial = { ...job };
  const state = { empty: false, offline: false, loseReply: false, forbidden: false, pending: false,
    missing: false, paginate: false, staleDetail: false };
  const device: FacilitiesDevice = {
    adapter,
    proof: {
      async selectAndUpload({ requestId, expectedVersion }) {
        return { requestId, expectedVersion, proofRef: 'approved-proof' };
      },
    },
    createClient: auth => createApiClient({
      authority: auth, correlationId: () => 'test-trace',
      async transport(request) {
        requests.push(request);
        const path = request.path.split('?')[0];
        if (state.offline) throw new Error('Disconnected');
        const headers = { 'x-correlation-id': 'test-trace' };
        if (state.forbidden) return { status: 403, headers };
        const ok = (body: unknown) => ({ status: 200, headers, body });
        if (path === '/api/v1/requests') return ok({
          requests: state.empty || job.state === 'CLOSED' && request.path.includes('openOnly=true')
            ? [] : [summary()], nextCursor: state.paginate && !request.path.includes('cursor=') ? 'next' : null,
        });
        if (path === '/api/v1/requests/repair-7') return ok(state.staleDetail ? initial : job);
        if (path === '/api/v1/ratings/repair-7/summary') {
          return ok({ id: job.id, kind: 'SERVICE', count: 2, scoreSum: 9 });
        }
        if (path.startsWith('/api/v1/workplace-operations/')) {
          return ok({ result: state.pending ? { state: 'PENDING' } : state.missing ? { state: 'MISSING' } :
            { state: 'COMMITTED', recordId: job.id, version: job.version } });
        }
        const input = JSON.parse(request.body ?? '{}');
        if (input.expectedVersion !== job.version) return { status: 403, headers };
        if (path.endsWith('/progress')) {
          job.state = 'IN_PROGRESS';
          job.progress = input.progress;
          job.version++;
        } else if (path.endsWith('/close')) {
          job.state = 'CLOSED';
          job.resolution = input.resolution;
          job.repairPhotoRef = input.repairPhotoRef;
          job.version++;
        } else return { status: 403, headers };
        if (state.loseReply) throw new Error('Committed without reply');
        return ok(summary());
      },
    }),
  };
  return { job, state, authority, device, requests };
}

async function press(name: string | RegExp) {
  await fireEvent.press(await screen.findByRole('button', { name }));
}

async function signIn(device: FacilitiesDevice) {
  await render(<FacilitiesProvider device={device}>
    <RootLayout><Facilities /></RootLayout>
  </FacilitiesProvider>);
  await press('Sign in for duty');
}

async function open(device: FacilitiesDevice) {
  await signIn(device);
  await press(/Open Inspect the lobby lighting/);
  await screen.findByText('A light flickers by the lift.');
}

test('unconfigured device is covered without a fallback account or operator data', async () => {
  await render(<RootLayout><Facilities /></RootLayout>);
  expect(screen.getByText('Shift locked')).toBeTruthy();
  expect(screen.queryByText('Sign in for duty')).toBeNull();
  expect(screen.queryByText('My repairs')).toBeNull();
});

test('W-20 scoped progress, approved proof and one versioned closure, then authorized feedback', async () => {
  const { device, requests, job } = fixture();
  await open(device);
  expect(screen.getByText(/tower-A · floor-6/)).toBeTruthy();
  expect(screen.getAllByText('Job repair-7').length).toBeGreaterThan(0);
  expect(screen.getAllByText(/Urgent · Overdue/).length).toBeGreaterThan(0);
  expect(screen.queryByText('Close repair')).toBeNull();
  const save = screen.getByRole('button', { name: 'Save progress', disabled: true });
  expect(StyleSheet.flatten(save.props.style).backgroundColor).toBe(campusTheme.actions.disabled.face);
  expect(StyleSheet.flatten(screen.getByText('Save progress').props.style).color).toBe(campusTheme.actions.disabled.label);
  await fireEvent.changeText(screen.getByLabelText('Progress notes'), 'Inspected wiring');
  const enabled = screen.getByRole('button', { name: 'Save progress', disabled: false });
  expect(StyleSheet.flatten(enabled.props.style).backgroundColor).toBe(campusTheme.actions.primary.face);
  await press('Save progress');
  await screen.findByText('Inspected wiring');
  await screen.findByText('Progress saved.');
  await fireEvent.changeText(screen.getByLabelText('What did you fix?'), 'Replaced lamp and tested');
  await press('Close repair');
  expect(requests.filter(r => r.path.endsWith('/close'))).toHaveLength(0);
  await press('Attach repair proof');
  await screen.findByText('Proof attached. The repair is still open.');
  expect(job.state).toBe('IN_PROGRESS');
  await press('Close repair');
  await screen.findByText('Repair closed');
  expect(screen.queryByText('Progress saved.')).toBeNull();
  await screen.findByText('4.5 out of 5');
  const writes = requests.filter(r => r.method === 'POST');
  expect(writes).toHaveLength(2);
  expect(writes.map(r => JSON.parse(r.body!))).toEqual([
    { expectedVersion: 2, progress: 'Inspected wiring' },
    { expectedVersion: 3, resolution: 'Replaced lamp and tested', proofRef: 'approved-proof' },
  ]);
  expect(requests.every(r => r.headers['x-tenant-id'] === 'tenant-A' &&
    r.headers['x-campus-id'] === 'campus-A')).toBe(true);
  expect(new Set(writes.map(r => r.headers['idempotency-key'])).size).toBe(2);
  expect(requests.some(r => r.path.includes('/claims'))).toBe(false);
  await press('Hand over');
  expect(screen.queryByText('Replaced lamp and tested')).toBeNull();
  expect(screen.queryByText('My repairs')).toBeNull();
});

test('lost acknowledgement resolves through the original operation ID without replay', async () => {
  const { device, requests, state, job } = fixture();
  job.state = 'IN_PROGRESS';
  state.loseReply = true;
  await open(device);
  await fireEvent.changeText(screen.getByLabelText('What did you fix?'), 'Fixed fitting');
  await press('Attach repair proof');
  await screen.findByText('Proof attached. The repair is still open.');
  await press('Close repair');
  await screen.findByText('Your saved update was confirmed.');
  const posts = requests.filter(request => request.method === 'POST');
  expect(posts).toHaveLength(1);
  expect(requests.some(r => r.path === '/api/v1/workplace-operations/' + posts[0].headers['idempotency-key'])).toBe(true);
  await press('View confirmed job');
  await screen.findByText('Repair closed');
  await waitFor(() => expect(screen.queryByText('Saved work')).toBeNull());
  expect(requests.filter(request => request.method === 'POST')).toHaveLength(1);
});

test('handover aborts proof upload, suppresses late responses and drops unsaved notes', async () => {
  const { job, device, requests } = fixture();
  job.state = 'IN_PROGRESS';
  let signal!: AbortSignal;
  let resolve!: (result: { requestId: string; expectedVersion: number; proofRef: string }) => void;
  device.proof = {
    selectAndUpload(input) {
      signal = input.signal;
      return new Promise(done => { resolve = done; });
    },
  };
  await open(device);
  await fireEvent.changeText(screen.getByLabelText('What did you fix?'), 'Private notes');
  await press('Attach repair proof');
  await screen.findByText('Checking repair proof…');
  await press('Hand over');
  expect(signal.aborted).toBe(true);
  await act(async () => { resolve({ requestId: job.id, expectedVersion: job.version, proofRef: 'late' }); });
  await press('Sign in for duty');
  await press(/Open Inspect the lobby lighting/);
  await screen.findByLabelText('What did you fix?');
  expect(screen.queryByDisplayValue('Private notes')).toBeNull();
  expect(screen.queryByText('Replace proof')).toBeNull();
  expect(requests.some(r => r.method === 'POST')).toBe(false);
});

test('reassignment during upload removes details, ignores the proof and blocks closure', async () => {
  const { device, job, requests } = fixture();
  job.state = 'IN_PROGRESS';
  device.proof = { async selectAndUpload({ requestId, expectedVersion }) {
    job.assigneeId = 'another-tech';
    job.version++;
    return { requestId, expectedVersion, proofRef: 'old-proof' };
  } };
  await open(device);
  await press('Attach repair proof');
  await screen.findByText(/no longer assigned/);
  expect(screen.queryByText(job.details)).toBeNull();
  expect(screen.queryByText('Close repair')).toBeNull();
  expect(requests.some(r => r.method === 'POST')).toBe(false);
});

test('foreign tower, missing role and missing read grants cannot disclose job details', async () => {
  const { job, device, authority, requests } = fixture();
  job.towerId = 'other-tower';
  await signIn(device);
  await screen.findByText(/do not match your work area/);
  expect(screen.queryByText(job.title)).toBeNull();
  await press('Hand over');
  authority.permissions = [operations.updateRepairProgress.permission];
  await press('Sign in for duty');
  await screen.findByText(/does not include repair access/);
  await press('Hand over');
  authority.role = 'reception';
  await press('Sign in for duty');
  await screen.findByText(/Duty could not be verified/);
  expect(screen.queryByText('My repairs')).toBeNull();
  expect(requests).toHaveLength(1);
});

test('forbidden, offline and empty queues stay distinguishable', async () => {
  const { device, state } = fixture();
  state.offline = true;
  await signIn(device);
  await screen.findByText(/Unable to verify this work/);
  expect(screen.queryByText('No open repairs')).toBeNull();
  state.offline = false;
  state.empty = true;
  await press('Try again');
  await screen.findByText('No open repairs');
  state.forbidden = true;
  await press('Refresh');
  await screen.findByText(/unavailable on your duty/);
  expect(screen.queryByText('No open repairs')).toBeNull();
});

test('no approved proof adapter and no feedback grant expose neither an upload shortcut nor a rating', async () => {
  const { authority, device, job, requests } = fixture();
  job.state = 'IN_PROGRESS';
  delete device.proof;
  authority.permissions = authority.permissions.filter(p => p !== operations.getRatingSummary.permission);
  await open(device);
  await screen.findByText(/Proof upload is unavailable/);
  expect(screen.queryByText('Attach repair proof')).toBeNull();
  job.state = 'CLOSED';
  job.version++;
  await press('Refresh job');
  await screen.findByText('Repair closed');
  expect(requests.some(r => r.path.includes('/ratings/'))).toBe(false);
});

test('queue navigation returns to assignments and uses server cursors within this shift', async () => {
  const { device, requests, state } = fixture();
  state.paginate = true;
  await open(device);
  await press('Back to jobs');
  await press('All jobs');
  await press('Next page');
  await press('Previous page');
  await press('Open jobs');
  await screen.findByText(jobTitle);
  expect(requests.some(r => r.path.includes('cursor=next') && r.path.includes('openOnly=false'))).toBe(true);
});

test('storage unavailable prevents sending and keeps a visible staffed review path', async () => {
  const { device, requests } = fixture();
  device.adapter.storage.saveSlot = async () => { throw new Error('Secure storage unavailable'); };
  await open(device);
  await fireEvent.changeText(screen.getByLabelText('Progress notes'), 'Investigating');
  await press('Save progress');
  await screen.findByText(/Submission unconfirmed/);
  expect(requests.some(r => r.method === 'POST')).toBe(false);
});

test('unresolved work blocks edits, requests review on missing and never automatically resends', async () => {
  const { device, requests, state } = fixture();
  state.pending = true;
  state.loseReply = true;
  await open(device);
  await fireEvent.changeText(screen.getByLabelText('Progress notes'), 'Testing');
  await press('Save progress');
  await screen.findByText(/Still checking the submission/);
  expect(screen.queryByLabelText('Progress notes')).toBeNull();
  state.pending = false;
  state.missing = true;
  await press('Check saved work');
  await screen.findByText(/We couldn’t verify this update/);
  expect(screen.queryByText(/No update was recorded/)).toBeNull();
  expect(screen.queryByLabelText('Progress notes')).toBeNull();
  await press('Send for staffed review');
  await screen.findByLabelText('Progress notes');
  expect(requests.filter(r => r.method === 'POST')).toHaveLength(1);
});

test('cleanup failure blocks the next sign-in until retry succeeds', async () => {
  const { device } = fixture();
  await signIn(device);
  await screen.findByText('My repairs');
  const erase = device.adapter.storage.clearSecret;
  device.adapter.storage.clearSecret = async () => { throw new Error('Interrupted'); };
  await press('Hand over');
  await screen.findByText(/could not clear/);
  expect(screen.queryByText('Sign in for duty')).toBeNull();
  device.adapter.storage.clearSecret = erase;
  await press('Retry cleanup');
  await screen.findByText('Sign in for duty');
});

test('photo evidence stays attached to the approved work record and version', async () => {
  const { device, requests, job } = fixture();
  job.state = 'IN_PROGRESS';
  job.photoRef = 'location-sample';
  device.proof = {
    previewPhoto: ref => <Text>{ref}</Text>,
    async selectAndUpload({ requestId, expectedVersion }) {
      return { requestId, expectedVersion, proofRef: 'approved-proof', repairPhotoRef: 'completion-sample' };
    },
  };
  await open(device);
  await screen.findByText('location-sample');
  await fireEvent.changeText(screen.getByLabelText('What did you fix?'), 'Replaced lamp');
  await press('Attach repair proof');
  await screen.findByText('completion-sample');
  await press('Close repair');
  await screen.findByText('Repair closed');
  expect(JSON.parse(requests.find(r => r.path.endsWith('/close'))!.body!)).toEqual({
    expectedVersion: 2, resolution: 'Replaced lamp', proofRef: 'approved-proof', repairPhotoRef: 'completion-sample',
  });
});

test('a newer progress receipt blocks repeat edits while the job detail is still stale', async () => {
  const { device, requests, state } = fixture();
  await open(device);
  state.staleDetail = true;
  await fireEvent.changeText(screen.getByLabelText('Progress notes'), 'Verified the fault');
  await press('Save progress');
  await screen.findByText(/Progress saved. Refresh this job/);
  expect(screen.queryByText('Save progress')).toBeNull();
  expect(screen.queryByText('Close repair')).toBeNull();
  state.staleDetail = false;
  await press('Refresh job');
  await screen.findByText('Progress saved.');
  expect(screen.getByText('Verified the fault')).toBeTruthy();
  expect(requests.filter(request => request.method === 'POST')).toHaveLength(1);
});

test('private work photos reach closure only by reference and reopen on demand', async () => {
  const { device, requests, job, authority } = fixture();
  job.state = 'IN_PROGRESS';
  job.photoRef = 'photo-' + 'a'.repeat(64);
  const reference = 'photo-' + 'b'.repeat(64);
  const uri = 'data:image/png;base64,c3ludGhldGlj';
  device.proof = { ...device.proof!, ...privatePhotos };
  jest.mocked(chooseRepairPhoto).mockResolvedValueOnce(null).mockResolvedValueOnce({ reference, uri });
  jest.mocked(readRepairPhoto).mockResolvedValue(uri);
  await open(device);
  expect(readRepairPhoto).not.toHaveBeenCalled();
  await press('View report photo');
  await screen.findByText('Reported location · Private');
  expect(readRepairPhoto).toHaveBeenCalledWith(authority, job.id, job.photoRef, expect.anything());
  await press('Hide report photo');
  expect(screen.queryByText('Reported location · Private')).toBeNull();
  await fireEvent.changeText(screen.getByLabelText('What did you fix?'), 'Checked switch');
  await press('Upload a work photo');
  await screen.findByText(/No work photo selected/);
  expect(screen.getByRole('button', { name: 'Close repair', disabled: true })).toBeTruthy();
  await press('Upload a work photo');
  await screen.findByText('Repair evidence · Private');
  expect(chooseRepairPhoto).toHaveBeenCalledWith(authority, { requestId: job.id, expectedVersion: 2 }, expect.anything());
  expect(requests.some(request => request.method === 'POST')).toBe(false);
  await press('Close repair');
  await screen.findByText('Repair closed');
  expect(screen.queryByText('Repair evidence · Private')).toBeNull();
  expect(requests.filter(r => r.method === 'POST').map(r => JSON.parse(r.body!))).toEqual([{
    expectedVersion: 2, resolution: 'Checked switch', proofRef: 'pilot-repair-' + job.id, repairPhotoRef: reference,
  }]);
  expect(JSON.stringify(requests)).not.toContain(uri);
  await press('View work photo');
  await screen.findByText('Repair evidence · Private');
  expect(readRepairPhoto).toHaveBeenLastCalledWith(authority, job.id, reference, expect.anything());
  await press('Hand over');
  expect(screen.queryByText(/Private/)).toBeNull();
});

test('a late private preview cannot follow a technician through handover', async () => {
  const { job, device } = fixture();
  job.photoRef = 'photo-' + 'a'.repeat(64);
  device.proof = { ...device.proof!, ...privatePhotos };
  let finish!: (uri: string) => void;
  jest.mocked(readRepairPhoto).mockImplementationOnce(() => new Promise(done => { finish = done; }));
  await open(device);
  await press('View report photo');
  await screen.findByText('Checking photo access…');
  const signal = jest.mocked(readRepairPhoto).mock.calls[0][3];
  await press('Hand over');
  expect(signal.aborted).toBe(true);
  await act(async () => { finish('data:image/png;base64,bGF0ZQ=='); });
  await press('Sign in for duty');
  await press(/Open Inspect the lobby lighting/);
  await screen.findByText('View report photo');
  expect(screen.queryByText('Reported location · Private')).toBeNull();
});

test.each(['unapproved-file', 'https://example.invalid/file.png'])(
  'a private picker cannot bind an unapproved photo reference (%s)', async reference => {
    const { job, device, requests } = fixture();
    job.state = 'IN_PROGRESS';
    device.proof = { ...device.proof!, ...privatePhotos };
    jest.mocked(chooseRepairPhoto).mockResolvedValueOnce({ reference, uri: 'data:image/png;base64,aW1hZ2U=' });
    await open(device);
    await fireEvent.changeText(screen.getByLabelText('What did you fix?'), 'Fixed fitting');
    await press('Upload a work photo');
    await screen.findByText(/Unable to confirm this action/);
    expect(screen.getByRole('button', { name: 'Close repair', disabled: true })).toBeTruthy();
    expect(screen.queryByText('Repair evidence · Private')).toBeNull();
    expect(requests.some(r => r.method === 'POST')).toBe(false);
  },
);
