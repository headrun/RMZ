// @vitest-environment jsdom
import { act, StrictMode, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { operations, type Authority, type OperationName } from '@rmz/contracts';
import { ApiError, createApiClient, type ApiTransport } from '../../../../packages/api-clients/src';
import type { BrowserJournal } from '../../../../packages/api-clients/src/browser-journal';
import type { PilotSession } from '../../client';
import Admin from '../admin';
import { assignments, campusDay } from './access';
import type { StaffAccess } from './staff-api';
import { staffSlots, type StaffRoster } from '../../staff/contracts';

let session: PilotSession;
vi.mock('../../client/boundary', () => ({
  PilotBoundary({ portal, children }: {
    portal: string; children: (actor: PilotSession, lock: () => Promise<void>) => ReactNode;
  }) {
    expect(portal).toBe('admin');
    return children(session, session.logout);
  },
}));

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function assignment(role: string, resource: string, ...permissions: OperationName[]): Authority {
  return {
    sessionId: 'admin-session', tenant: 'headrun', campus: 'headrun-pilot', role, resource,
    principal: role === 'site-admin' ? 'pilot-administrator' : 'pilot-' + role,
    grantId: 'grant-' + role, grantVersion: 1, shiftId: 'shift-' + role,
    permissions: permissions.map(key => operations[key].permission),
  };
}

const admin = assignment('site-admin', 'headrun', 'listVerificationCases', 'decideVerification', 'registerTenant', 'getIdentityOperation');
const content = assignment('content', 'headrun', 'previewPublication', 'createPublication');
const reception = assignment('reception', 'desk-a', 'listExpectedVisitors', 'listParcels', 'checkInVisitor', 'logParcel');
const lobby = assignment('lobby-manager', 'tower-a', 'listServiceRequests', 'listTowerBookings', 'assignServiceRequest');
const supervisor = assignment('supervisor', 'gate-a', 'getSecurityOverview');
const finance = assignment('finance', 'headrun-pilot', 'getDailyReconciliation', 'getReconciliationExceptions', 'getPartnerTerms');

function pilot(authorities: Authority[] = [admin], send?: ApiTransport) {
  const controller = new AbortController();
  const reserve = vi.fn(async () => crypto.randomUUID());
  const acknowledge = vi.fn(async () => undefined);
  const review = vi.fn<BrowserJournal['review']>(async () => 'RESOLVED');
  const pending = vi.fn<BrowserJournal['pending']>(async () => undefined);
  const close = vi.fn();
  const journal = vi.fn(async (): Promise<BrowserJournal> => ({
    portal: { reserve, acknowledge, review }, reserve: vi.fn(), pending, acknowledge, review,
    partner: async () => { throw new Error('No partner access'); }, close,
  }));
  const transport = vi.fn<ApiTransport>(send ?? (async ({ headers, path, method }) => {
    const [url] = path.split('?');
    const name = (Object.keys(operations) as OperationName[]).find(name => {
      const spec = operations[name];
      return method === spec.method && spec.path.replace('{id}', name === 'listTowerBookings' ? 'tower-a' : 'deal-1') === url;
    });
    if (!name) throw new Error('Unexpected operation');
    const example = operations[name].example.output;
    const body = name === 'getDailyReconciliation' ? { ...example, businessDay: campusDay(new Date()).businessDay } :
      name === 'getSecurityOverview' ? { ...example, day: campusDay(new Date()).businessDay } :
      name === 'listServiceRequests' ? { requests: [], nextCursor: null } : example;
    return { status: 200, headers, body };
  }));
  const createClient = vi.fn((authority: Authority) => createApiClient({ authority, transport }));
  const revalidate = vi.fn(async () => true);
  const logout = vi.fn(async () => { controller.abort(); });
  session = {
    authorities, sessionId: 'admin-session', mfaVerified: true, portal: 'admin', signal: controller.signal,
    expiresAt: new Date(Date.now() + 60_000).toISOString(), publicationId: 'deal-1',
    createClient, revalidate, journal, logout, close: () => controller.abort(),
    tenant: async () => { throw new Error('No tenant access'); },
  };
  return { createClient, transport, journal, pending, review, close, reserve, acknowledge, revalidate, logout };
}

async function mount() {
  await act(async () => root.render(<StrictMode><Admin /></StrictMode>));
}
async function visible(text: string) {
  await vi.waitFor(async () => {
    await act(async () => { await Promise.resolve(); });
    expect(host.textContent).toContain(text);
  });
}
async function choose(index: number) {
  const control = host.querySelector<HTMLSelectElement>('label select')!;
  control.focus();
  await act(async () => {
    control.value = String(index);
    control.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(document.activeElement).toBe(control);
}
async function click(text: string) {
  const control = Array.from(host.querySelectorAll('button')).find(item => item.textContent === text);
  expect(control).toBeDefined();
  await act(async () => control!.click());
}

describe('Admin pilot assignments', () => {
  it('uses the IST day and its half-open UTC visiting window, including year rollover', () => {
    expect(campusDay(new Date('2026-12-31T18:29:59.999Z')).businessDay).toBe('2026-12-31');
    expect(campusDay(new Date('2026-12-31T18:30:00.000Z'))).toEqual({
      businessDay: '2027-01-01',
      window: { from: '2026-12-31T18:30:00.000Z', until: '2027-01-01T18:30:00.000Z' },
    });
  });

  it('rejects missing MFA, other sessions, duplicate grants and foreign scopes before creating a client', async () => {
    const { createClient } = pilot();
    for (const change of [{ campus: 'elsewhere' }, { tenant: 'elsewhere' }, { resource: 'other-tenant' }, { sessionId: 'other' },
      { role: 'employee' }, { principal: 'other' }]) {
      expect(assignments({ ...session, authorities: [{ ...admin, ...change }] })).toEqual([]);
    }
    expect(assignments({ ...session, authorities: [admin, admin] })).toEqual([]);
    expect(assignments({ ...session, portal: 'tenant' })).toEqual([]);
    session = { ...session, mfaVerified: false };
    await mount();
    await visible('No verified administration assignment');
    expect(createClient).not.toHaveBeenCalled();
    expect(host.querySelector('select')).toBeNull();
  });

  it('checks all six approved workspaces, retires each query scope and clears unsaved fields', async () => {
    const { createClient, close, transport } = pilot([admin, content, reception, lobby, supervisor, finance]);
    await mount();
    await visible('review-a');
    expect(host.querySelectorAll('label select:first-of-type')[0].querySelectorAll('option')).toHaveLength(6);
    host.querySelector<HTMLInputElement>('[name=reference]')!.value = 'unsaved';
    const previous = createClient.mock.results[0].value;
    await choose(1);
    expect(previous.matches(admin)).toBe(false);
    expect(close).toHaveBeenCalledOnce();
    await visible('Morning special');
    expect(host.textContent).not.toContain('review-a');
    await choose(2);
    await visible('parcel-1');
    expect(host.textContent).toContain('pilot-employee');
    expect(host.textContent).not.toContain('Scan pass for');
    await choose(3);
    await visible('Badminton court 2');
    expect(host.textContent).toContain('pilot-facilities');
    expect(host.textContent).not.toContain('pilot-employee');
    await choose(4);
    await visible('Campus coverage');
    await choose(5);
    await visible('case-8');
    expect(host.textContent).toContain('organiser-a');
    await choose(0);
    await visible('review-a');
    expect(host.querySelector<HTMLInputElement>('[name=reference]')!.value).toBe('');
    expect(transport.mock.calls.every(([call]) => call.method === 'GET')).toBe(true);
    expect(host.textContent).not.toContain('Sample Park');
    await click('Lock workspace');
    expect(session.logout).toHaveBeenCalledOnce();
    expect(createClient.mock.results.at(-1)?.value.matches(admin)).toBe(false);
  });

  it('refuses a missing shift or stale authority without making a business request', async () => {
    const { transport, revalidate } = pilot([{ ...reception, shiftId: undefined }, content]);
    await mount();
    await visible('This workspace could not be verified');
    revalidate.mockResolvedValue(false);
    await choose(1);
    await visible('This workspace could not be verified');
    expect(transport).not.toHaveBeenCalled();
  });

  it('discards late journal initialisation when switching desks', async () => {
    const { journal, transport, close } = pilot([admin, reception]);
    const previous = await journal();
    let release!: (entry: BrowserJournal) => void;
    journal.mockReturnValueOnce(new Promise<BrowserJournal>(resolve => { release = resolve; }));
    await mount();
    await choose(1);
    await visible('parcel-1');
    await act(async () => release(previous));
    expect(close).toHaveBeenCalled();
    expect(host.textContent).not.toContain('review-a');
    expect(transport.mock.calls.some(([call]) => call.path === operations.listVerificationCases.path)).toBe(false);
  });

  it('reconciles the existing reference before enabling submissions and reserves exactly once', async () => {
    let committed = false;
    const { pending, review, reserve, acknowledge, transport } = pilot([admin], async ({ headers, method }) => {
      if (method === 'POST') {
        committed = true;
        return { status: 200, headers, body: operations.decideVerification.example.output };
      }
      return { status: 200, headers, body: committed ? { cases: [] } : operations.listVerificationCases.example.output };
    });
    pending.mockResolvedValue({ operation: 'decideVerification', id: crypto.randomUUID(), state: 'UNCONFIRMED',
      createdAt: Date.now(), expiresAt: Date.now() + 5000 });
    review.mockResolvedValueOnce('PENDING');
    await mount();
    await visible('review-a');
    expect(host.querySelector('[data-review]')).toBeNull();
    await click('Check submission status');
    await visible('Previous submission reconciled');
    await visible('review-a');
    expect(reserve).not.toHaveBeenCalled();
    expect(review).toHaveBeenCalledTimes(2);
    const approve = host.querySelector<HTMLButtonElement>('[data-review]')!;
    await act(async () => { approve.click(); approve.click(); });
    await visible('No sign-ups need review');
    expect(reserve).toHaveBeenCalledExactlyOnceWith('decideVerification');
    expect(transport.mock.calls.filter(([call]) => call.method === 'POST')).toHaveLength(1);
    expect(acknowledge).toHaveBeenCalledWith(await reserve.mock.results[0].value, 'CONFIRMED');
  });

  it('makes storage failure explicit and permits only reads until recovery', async () => {
    const { journal, reserve } = pilot();
    journal.mockRejectedValueOnce(new Error('Private mode'));
    await mount();
    await visible('review-a');
    expect(host.textContent).toContain('Secure submission storage is unavailable');
    expect(host.querySelector('[data-review]')).toBeNull();
    expect(reserve).not.toHaveBeenCalled();
    await click('Retry secure storage');
    await visible('review-a');
    expect(host.querySelector('[data-review]')).not.toBeNull();
  });

  it('revalidates the selected assignment after a lost reply and never resends the decision', async () => {
    let committed = false;
    const { createClient, review, transport } = pilot([content, admin], async ({ headers, method }) => {
      if (method === 'POST') {
        committed = true;
        throw new Error('Connection lost after commit');
      }
      return { status: 200, headers, body: committed ? { cases: [] } : operations.listVerificationCases.example.output };
    });
    session = { ...session, publicationId: undefined };
    await mount();
    await visible('Save draft');
    await choose(1);
    await visible('review-a');
    await click('Approve');
    await visible('Result unknown');
    await click('Check submission status');
    await visible('No sign-ups need review');
    expect(host.querySelector('select')?.value).toBe('1');
    expect(document.activeElement).toBe(host.querySelector('select'));
    expect(review).toHaveBeenCalledOnce();
    expect(createClient.mock.calls.map(([actor]) => actor.role)).toEqual(['content', 'site-admin', 'site-admin']);
    expect(transport.mock.calls.filter(([call]) => call.method === 'POST')).toHaveLength(1);
  });

  it('allows a fresh draft when the suggested publication has expired', async () => {
    pilot([content], async ({ headers }) => ({
      status: 410, headers, body: { code: 'EXPIRED', message: 'Expired',
        correlationId: headers['x-correlation-id'], retry: 'NEVER' },
    }));
    await mount();
    await visible('Save draft');
    expect(host.textContent).not.toContain('Morning special');
  });
});

describe('Employee access reviews', () => {
  const request = { caseId: 'review-employee-a', reason: 'LEVEL', version: 3,
    evidenceRef: 'employment-' + crypto.randomUUID(), requestedAt: '2026-12-16T03:00:00Z' };
  it.each(['APPROVE', 'REJECT'] as const)('keeps an unlisted employee application separate from a LEVEL review for %s', async choice => {
    const applicant = { ...request, caseId: crypto.randomUUID(), reason: 'DOMAIN', evidenceRef: crypto.randomUUID() };
    let waiting = true;
    const { reserve, transport, acknowledge } = pilot([admin], async ({ headers, method }) => {
      if (method === 'GET') return { status: 200, headers, body: { cases: waiting ? [request, applicant] : [request] } };
      waiting = false;
      return { status: 200, headers, body: { caseId: applicant.caseId, version: 4,
        state: choice === 'APPROVE' ? 'APPROVED' : 'REJECTED' } };
    });
    session = { ...session, exercisesDisabled: true };
    await mount();
    await visible(applicant.caseId);
    const group = host.querySelector('[aria-label="Case ' + applicant.caseId + '"]')!;
    expect(group.textContent).toContain('Unlisted employee · Pending');
    expect(group.textContent).toContain('Approval creates level 1 employee access');
    expect(group.textContent).not.toContain('pass and permissions unchanged');
    expect(host.querySelector('[aria-label="Case ' + request.caseId + '"]')!.textContent).toContain('pass and permissions unchanged');
    const action = (text: string) => group.querySelector<HTMLButtonElement>('[aria-label="' + text + ' ' + applicant.caseId + '"]')!;
    expect(document.getElementById(action('Approve').getAttribute('aria-describedby')!)?.textContent).toContain('Company domain');
    await act(async () => action('Reject').click());
    expect(document.activeElement?.textContent).toBe('Confirm rejection of ' + applicant.caseId);
    await click('Cancel');
    expect(document.activeElement).toBe(action('Reject'));
    expect(reserve).not.toHaveBeenCalled();
    if (choice === 'REJECT') {
      await act(async () => action('Reject').click());
      await click('Confirm rejection of ' + applicant.caseId);
    } else await act(async () => action('Approve').click());
    await visible(choice === 'APPROVE' ? 'sign in again with a new email code' : 'closed without creating employee access');
    expect(host.textContent).not.toContain(applicant.evidenceRef);
    expect(host.textContent).toContain(request.evidenceRef);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Approve ' + request.caseId);
    expect(reserve).toHaveBeenCalledExactlyOnceWith('decideVerification');
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith(await reserve.mock.results[0].value, 'CONFIRMED');
    const writes = transport.mock.calls.filter(([call]) => call.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(writes[0][0].path).toBe('/api/v1/verifications/' + applicant.caseId + '/decision');
    expect(JSON.parse(writes[0][0].body!)).toEqual({ decision: choice, expectedVersion: 3, evidenceRef: applicant.evidenceRef });
  });
  it.each(['APPROVE', 'REJECT'] as const)('loads an employee request, records %s and checks the refreshed queue', async choice => {
    let pending = false;
    const state = choice === 'APPROVE' ? 'APPROVED' : 'REJECTED';
    const { reserve, transport, acknowledge } = pilot([admin], async ({ headers, method }) => {
      if (method === 'GET') return { status: 200, headers, body: { cases: pending ? [request] : [] } };
      pending = false;
      return { status: 200, headers, body: { caseId: request.caseId, state, version: request.version + 1 } };
    });
    await mount();
    await visible('No pending access reviews');
    pending = true;
    await click('Refresh reviews');
    await visible('Employee access review · Pending');
    expect(host.textContent).toContain(request.evidenceRef);
    expect(host.textContent).toContain('pass and permissions unchanged');
    expect(reserve).not.toHaveBeenCalled();
    if (choice === 'APPROVE') await click('Approve');
    else {
      await click('Reject');
      expect(reserve).not.toHaveBeenCalled();
      await click('Confirm rejection of ' + request.caseId);
    }
    await visible(request.caseId + ' · ' + (choice === 'APPROVE' ? 'Approved' : 'Rejected'));
    await visible('No pending access reviews');
    expect(host.textContent).not.toContain(request.evidenceRef);
    expect(reserve).toHaveBeenCalledExactlyOnceWith('decideVerification');
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith(await reserve.mock.results[0].value, 'CONFIRMED');
    const writes = transport.mock.calls.filter(([call]) => call.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(writes[0][0].path).toBe('/api/v1/verifications/' + request.caseId + '/decision');
    expect(JSON.parse(writes[0][0].body!)).toEqual({
      decision: choice, expectedVersion: request.version, evidenceRef: request.evidenceRef,
    });
  });

  it('discards a pending rejection when a newer request version is read', async () => {
    let current = request;
    const { reserve } = pilot([admin], async ({ headers }) => ({ status: 200, headers, body: { cases: [current] } }));
    await mount();
    await visible(request.evidenceRef);
    await click('Reject');
    await visible('Confirm rejection');
    current = { ...request, version: request.version + 1, evidenceRef: 'employment-' + crypto.randomUUID() };
    await click('Refresh reviews');
    await visible(current.evidenceRef);
    expect(host.textContent).not.toContain('Confirm rejection');
    expect(host.textContent).not.toContain(request.evidenceRef);
    expect(reserve).not.toHaveBeenCalled();
  });

  it('withholds decisions on read-only assignments', async () => {
    const read = assignment('site-admin', 'headrun', 'listVerificationCases');
    const { reserve } = pilot([read], async ({ headers }) => ({ status: 200, headers, body: { cases: [request] } }));
    await mount();
    await visible(request.caseId);
    expect(host.querySelector('[data-review]')).toBeNull();
    expect(reserve).not.toHaveBeenCalled();
  });

  it('does not announce success if the decision receipt is for another case', async () => {
    pilot([admin], async ({ headers, method }) => ({ status: 200, headers, body: method === 'GET'
      ? { cases: [request] } : { caseId: 'other-case', state: 'APPROVED', version: 4 } }));
    await mount();
    await visible(request.caseId);
    await click('Approve');
    await visible('The result could not be verified');
    expect(host.textContent).not.toContain('other-case');
    expect(host.textContent).not.toContain(' · Approved');
  });
});

describe('Fixed site exercises', () => {
  it('submits only the displayed practice tenant, policy and duty and checks each receipt', async () => {
    const { sampleDuty, samplePolicy, sampleRegistration } = await import('../../identity/samples');
    const duty = sampleDuty();
    const site = assignment('site-admin', 'headrun', 'listVerificationCases', 'registerTenant', 'configureCampusAccess', 'assignOperatorDuty');
    const { transport, reserve } = pilot([site], async ({ headers, path, method }) => {
      const base = { tenantId: site.tenant, campusId: site.campus };
      const body = method === 'GET' ? { cases: [] }
        : path === '/api/v1/tenants' ? { ...base, version: 1, appointmentId: 'appointment-a' }
        : path === '/api/v1/tenants/headrun/access' ? { ...base, version: 2 }
        : { ...operations.assignOperatorDuty.example.output, resourceId: duty.resourceId, startsAt: duty.startsAt, endsAt: duty.endsAt };
      return { status: 200, headers, body };
    });
    await mount();
    await visible('Site setup exercise');
    expect(host.querySelector('input[name=guard],input[name=permission],input[name=tenant]')).toBeNull();
    await click('Register sample tenant');
    await visible('Practice appointment · appointment-a');
    await click('Apply sample rule');
    await visible('Practice rule · Version 2');
    await click('Assign sample guard');
    await visible('Practice shift · shift-g');
    expect(host.textContent).not.toContain('Revoke duty');
    const writes = transport.mock.calls.filter(([call]) => call.method === 'POST');
    expect(writes.map(([call]) => JSON.parse(call.body!))).toEqual([
      sampleRegistration, { rules: samplePolicy(1).rules, expectedVersion: 1 }, duty,
    ]);
    expect(reserve.mock.calls).toEqual([['registerTenant'], ['configureCampusAccess'], ['assignOperatorDuty']]);
  });
});

function deskFixture(options: {
  purpose?: string; kind?: string; expired?: boolean; version?: number; mismatch?: boolean;
  proofDenied?: boolean; loseArrival?: boolean; pickup?: boolean; handover?: boolean; otherCustodian?: boolean;
} = {}) {
  const desk = assignment('reception', 'desk-a', 'listExpectedVisitors', 'listParcels', 'validateCampusPass',
    'resolveVisitorScan', 'checkInVisitor', 'checkOutVisitor', 'logParcel', 'receiveParcelDraft', 'collectParcel');
  const presentationRef = 'pilot-' + crypto.randomUUID();
  const bitmapClosed = vi.fn();
  const detect = vi.fn(async () => [{ rawValue: presentationRef }]);
  vi.stubGlobal('BarcodeDetector', class { detect = detect; });
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 120, height: 120, close: bitmapClosed })));
  const choose = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function(this: HTMLInputElement) {
    Object.defineProperty(this, 'files', { value: [new File(['image'], 'pilot.png', { type: 'image/png' })] });
    this.dispatchEvent(new Event('change'));
  });
  const post = vi.fn();
  const closed = vi.fn();
  const channels: string[] = [];
  vi.stubGlobal('BroadcastChannel', class {
    constructor(name: string) { channels.push(name); }
    postMessage = post;
    close = closed;
  });
  let state = 'EXPECTED';
  let parcelState = options.pickup ? 'HELD' : 'NEW';
  const fixture = pilot([desk, admin], async ({ headers, path, body: raw }) => {
    const url = path.split('?')[0];
    const visit = operations.listExpectedVisitors.example.output.visits[0];
    const parcel = { ...operations.listParcels.example.output.parcels[0], locationId: 'desk-a', state: parcelState,
      release: options.pickup ? 'APPROVED' : 'PENDING', version: options.pickup ? 5 : 1,
      custody: options.handover ? { state: 'OFFERED', transferId: 'transfer-1' }
        : { state: parcelState === 'DRAFT' ? 'UNASSIGNED' : parcelState === 'COLLECTED' ? 'RELEASED' : 'ACCEPTED' } };
    function reply(body: unknown) { return { headers, status: 200, body }; }
    if (url === operations.listVerificationCases.path) return reply({ cases: [] });
    if (url === operations.listExpectedVisitors.path) return reply({ visits: [{ ...visit,
      arrivalCount: state === 'EXPECTED' ? 0 : 1, members: [{ ...visit.members[0], state,
        version: state === 'EXPECTED' ? 1 : state === 'ARRIVED' ? 2 : 3 }, visit.members[1]] }] });
    if (url === operations.listParcels.path && !raw) return reply({ parcels: parcelState === 'NEW' ? [] : [
      { ...parcel, mine: !options.otherCustodian, awaitingMe: false },
    ] });
    if (url === operations.validateCampusPass.path) {
      if (options.proofDenied) return { headers, status: 403 };
      return reply({ validationId: 'proof-1', purpose: options.purpose ?? 'RECEPTION',
        kind: options.kind ?? (options.pickup ? 'EMPLOYEE' : 'VISITOR'), version: 1,
        expiresAt: new Date(Date.now() + (options.expired ? -500 : 30_000)).toISOString() });
    }
    if (url === '/api/v1/visitor-scans/proof-1') return reply({ target: { kind: 'VISITOR', id: 'visit-1',
      memberId: options.mismatch ? 'member-b' : 'member-a', version: options.version ?? 1 } });
    if (url === '/api/v1/visits/visit-1/check-ins') {
      state = 'ARRIVED';
      if (options.loseArrival) throw new Error('Lost receipt');
      return reply(operations.checkInVisitor.example.output);
    }
    if (url === '/api/v1/visits/visit-1/checkout') {
      state = 'CHECKED_OUT';
      return reply(operations.checkOutVisitor.example.output);
    }
    if (url === '/api/v1/parcels/parcel-1/collections') {
      parcelState = 'COLLECTED';
      return reply(operations.collectParcel.example.output);
    }
    if (url === '/api/v1/parcels/parcel-1/receipt') {
      parcelState = 'HELD';
      return reply({ ...parcel, version: 2, state: parcelState, custody: { state: 'ACCEPTED' } });
    }
    if (url === operations.logParcel.path) {
      parcelState = JSON.parse(raw!).action === 'SAVE_DRAFT' ? 'DRAFT' : 'HELD';
      return reply({ ...parcel, state: parcelState, custody: { state: parcelState === 'DRAFT' ? 'UNASSIGNED' : 'ACCEPTED' } });
    }
    throw new Error('Unexpected operation');
  });
  const writes = () => fixture.transport.mock.calls.filter(([call]) => call.method === 'POST')
    .map(([call]) => ({ path: call.path, body: JSON.parse(call.body!) }));
  return { ...fixture, presentationRef, choose, detect, channels, post, closed, bitmapClosed, writes };
}

describe('Reception pass and collection authority', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('checks one guest with a verified desk scan, confirms checkout separately and broadcasts no identity', async () => {
    const desk = deskFixture();
    await mount();
    await visible('Scan pass');
    await click('Scan pass');
    await visible('Arrival arrival-a confirmed');
    expect(desk.writes()).toEqual([
      { path: operations.validateCampusPass.path, body: { readerId: 'desk-a', presentationRef: desk.presentationRef, scanId: expect.any(String) } },
      { path: '/api/v1/visits/visit-1/check-ins', body: { memberId: 'member-a', expectedVersion: 1, validationId: 'proof-1' } },
    ]);
    expect(desk.bitmapClosed).toHaveBeenCalledOnce();
    expect(host.textContent).toContain('1 of 2 arrived');
    await click('Check out');
    await click('Cancel');
    expect(desk.writes()).toHaveLength(2);
    await click('Check out');
    await click('Confirm checkout of guest-a');
    await visible('Entry access has ended');
    expect(desk.writes()[2]).toEqual({ path: '/api/v1/visits/visit-1/checkout', body: { memberId: 'member-a', expectedVersion: 2 } });
    expect(desk.reserve.mock.calls).toEqual([['validateCampusPass'], ['checkInVisitor'], ['checkOutVisitor']]);
    expect(desk.acknowledge).toHaveBeenCalledTimes(3);
    expect(desk.channels).toEqual(['rmz-visitor-access', 'rmz-visitor-access']);
    expect(desk.post.mock.calls).toEqual([['refresh'], ['refresh']]);
    expect(desk.closed).toHaveBeenCalledTimes(2);
    expect(host.textContent).not.toContain(desk.presentationRef);
    expect(host.textContent).toContain('Pending approval');
  });

  it.each([
    [{ kind: 'EMPLOYEE' }, 'Pass expired or unsuitable'],
    [{ purpose: 'GATE' }, 'Pass expired or unsuitable'],
    [{ expired: true }, 'Pass expired or unsuitable'],
    [{ mismatch: true }, 'another visit'],
    [{ version: 2 }, 'another visit'],
    [{ proofDenied: true }, 'Access changed'],
  ] as const)('rejects a wrong or stale proof before check-in %o', async (options, message) => {
    const desk = deskFixture(options);
    await mount();
    await visible('Scan pass');
    await click('Scan pass');
    await visible(message);
    expect(desk.reserve.mock.calls).toEqual([['validateCampusPass']]);
    expect(desk.acknowledge).toHaveBeenCalledOnce();
    expect(desk.writes()).toHaveLength(1);
    expect(desk.post).not.toHaveBeenCalled();
  });

  it('keeps an uncertain arrival blocked until lookup and never repeats either command', async () => {
    const desk = deskFixture({ loseArrival: true });
    desk.review.mockResolvedValueOnce('PENDING');
    await mount();
    await visible('Scan pass');
    await click('Scan pass');
    await visible('Result unknown');
    await click('Check submission status');
    await visible('Still unresolved');
    expect(desk.acknowledge).toHaveBeenCalledOnce();
    await click('Check submission status');
    await visible('1 of 2 arrived');
    expect(desk.writes()).toHaveLength(2);
    expect(desk.post).not.toHaveBeenCalled();
  });

  it('closes a late bitmap on a role switch and discards the old pass before dispatch', async () => {
    const desk = deskFixture();
    let release!: (value: { rawValue: string }[]) => void;
    desk.detect.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    await mount();
    await visible('Scan pass');
    await click('Scan pass');
    expect(desk.detect).toHaveBeenCalledOnce();
    await choose(1);
    await visible('Sign-up exceptions');
    await act(async () => release([{ rawValue: desk.presentationRef }]));
    expect(desk.bitmapClosed).toHaveBeenCalledOnce();
    expect(desk.reserve).not.toHaveBeenCalled();
    expect(desk.writes()).toEqual([]);
  });

  it('saves the draft before physical receipt and withholds collection while approval is pending', async () => {
    const desk = deskFixture();
    await mount();
    await visible('Save parcel draft');
    for (const [name, value] of Object.entries({ parcel: 'shipment-1', recipient: 'pilot-employee', location: 'desk-a' })) {
      host.querySelector<HTMLInputElement>('[name=' + name + ']')!.value = value;
    }
    await click('Save parcel draft');
    await visible('Draft parcel-1 saved');
    expect(desk.writes()[0].body.action).toBe('SAVE_DRAFT');
    await click('Confirm receipt of parcel-1');
    await visible('Approval Pending');
    expect(host.querySelector('[name=code]')).toBeNull();
    await click('Refresh parcels');
    await visible('Parcel approval and custody checked.');
    expect(desk.writes().map(row => row.path)).toEqual(['/api/v1/parcels', '/api/v1/parcels/parcel-1/receipt']);
  });

  it('requires accepted custody, employee presentation and pickup code for the specific parcel', async () => {
    const desk = deskFixture({ pickup: true });
    await mount();
    await visible('Verify recipient and collect');
    const input = host.querySelector<HTMLInputElement>('[name=code]')!;
    input.value = '001234';
    await click('Verify recipient and collect');
    await visible('Collection collection-1 confirmed');
    expect(input.value).toBe('');
    expect(desk.writes()).toEqual([
      { path: operations.validateCampusPass.path, body: { readerId: 'desk-a', presentationRef: desk.presentationRef,
        scanId: expect.stringMatching(/^parcel-parcel-1-[a-f0-9-]{36}$/) } },
      { path: '/api/v1/parcels/parcel-1/collections', body: { recipientProofId: 'proof-1', pickupCode: '001234',
        expectedVersion: 5, locationId: 'desk-a' } },
    ]);
    expect(host.textContent).not.toContain('001234');
    expect(host.querySelector('[name=code]')).toBeNull();
  });

  it('never offers collection while a handover is awaiting acceptance', async () => {
    const desk = deskFixture({ pickup: true, handover: true });
    await mount();
    await visible('Custody Offered');
    expect(host.querySelector('[name=code]')).toBeNull();
    expect(desk.writes()).toEqual([]);
  });

  it('keeps approved parcels held by another operator out of this desk’s collection flow', async () => {
    const desk = deskFixture({ pickup: true, otherCustodian: true });
    await mount();
    await visible('Collection and transfer require custody on your current duty.');
    expect(host.querySelector('[name=code]')).toBeNull();
    expect(desk.writes()).toEqual([]);
  });
});

describe('First administrator appointment', () => {
  const registration = { registrationRef: 'verified-tenant', firstAdminRef: 'verified-nominee' };
  it('does not fall back to a practice grant or editable references without a configured nominee', async () => {
    const { reserve } = pilot([assignment('site-admin', 'headrun', 'listVerificationCases', 'registerTenant',
      'configureCampusAccess', 'assignOperatorDuty')]);
    session = { ...session, exercisesDisabled: true };
    await mount();
    await visible('No first administrator is configured');
    expect(host.textContent).not.toMatch(/sample tenant|Assign sample|Apply sample|Review appointment|Assign guard/);
    expect(host.querySelector('input[name=admin],input[name=tenant],input[name=permission]')).toBeNull();
    expect(reserve).not.toHaveBeenCalled();
  });

  it('requires deliberate confirmation of the configured nominee and a matching receipt', async () => {
    const { reserve, transport } = pilot([admin], async ({ headers, method }) => ({
      status: 200, headers, body: method === 'GET' ? { cases: [] }
        : { tenantId: 'headrun', campusId: 'headrun-pilot', appointmentId: 'appointment-a', version: 1 },
    }));
    session = { ...session, registration, exercisesDisabled: true };
    await mount();
    await visible('verified-nominee');
    await click('Review appointment');
    await click('Cancel appointment');
    expect(reserve).not.toHaveBeenCalled();
    await click('Review appointment');
    await click('Confirm appointment');
    await visible('Appointment appointment-a');
    expect(host.textContent).toContain('sign in separately with MFA');
    expect(host.textContent).not.toMatch(/Review appointment|Register sample/);
    const writes = transport.mock.calls.filter(([call]) => call.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(writes[0][0].path).toBe('/api/v1/tenants');
    expect(JSON.parse(writes[0][0].body!)).toEqual(registration);
  });

  it('does not display a cross-campus appointment as successful', async () => {
    pilot([admin], async ({ headers, method }) => ({
      status: 200, headers, body: method === 'GET' ? { cases: [] }
        : { tenantId: 'headrun', campusId: 'elsewhere', appointmentId: 'wrong-appointment', version: 1 },
    }));
    session = { ...session, registration, exercisesDisabled: true };
    await mount();
    await visible('verified-nominee');
    await click('Review appointment');
    await click('Confirm appointment');
    await visible('The result could not be verified');
    expect(host.textContent).not.toContain('wrong-appointment');
  });
});

describe('Tenant import handovers', () => {
  const reviewer = { ...admin, shiftId: undefined, grantId: 'pilot-site-admin-headrun' };
  const first = { caseId: crypto.randomUUID(), suffix: 'aabbccdd', openedAt: '2026-12-16T03:00:00Z', receipt: 'PENDING' as const };
  const other = { ...first, caseId: crypto.randomUUID(), receipt: 'CONFIRMED' as const };
  const acceptedAt = '2026-12-17T04:00:00Z';
  function setup(actor: Authority = reviewer) {
    const fixture = pilot([actor, content]);
    const list = vi.fn<NonNullable<PilotSession['listImportReviews']>>(async () => ({ cases: [first, other] }));
    const accept = vi.fn<NonNullable<PilotSession['acceptImportReview']>>(async (_grant, caseId) => ({ caseId }));
    session = { ...session, exercisesDisabled: true, listImportReviews: list, acceptImportReview: accept };
    return { ...fixture, list, accept };
  }
  const group = (id: string) => host.querySelector<HTMLElement>('[aria-label="Import case ' + id + '"]')!;

  it('accepts only the selected full case ID even with a shared suffix and two clicks', async () => {
    const { list, accept, reserve, transport } = setup();
    await mount();
    await visible('Review import cases');
    expect(list).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain(first.caseId);
    await click('Review import cases');
    expect(list).toHaveBeenCalledWith(reviewer, expect.any(AbortSignal));
    expect(accept).not.toHaveBeenCalled();
    expect(group(first.caseId).textContent).toContain('Pending');
    expect(group(other.caseId).textContent).toContain('Confirmed');
    expect(group(other.caseId).textContent).toContain(first.suffix);
    const button = group(other.caseId).querySelector('button')!;
    expect(button.textContent).toBe('Accept handover');
    expect(document.getElementById(button.getAttribute('aria-describedby')!.split(' ')[0])?.textContent).toContain(other.caseId);
    await act(async () => { button.click(); button.click(); });
    await visible('Handover accepted.');
    expect(document.activeElement?.getAttribute('role')).toBe('status');
    expect(document.activeElement?.textContent).toContain(other.caseId);
    expect(accept).toHaveBeenCalledExactlyOnceWith(reviewer, other.caseId, expect.any(AbortSignal));
    expect(group(other.caseId)).toBeNull();
    expect(reserve).not.toHaveBeenCalled();
    expect(transport.mock.calls.every(([call]) => call.method === 'GET')).toBe(true);
  });

  it.each(['lost reply', 'wrong case'])('refreshes without replay or assumed acceptance after %s', async reason => {
    const { list, accept } = setup();
    list.mockResolvedValueOnce({ cases: [first] })
      .mockResolvedValueOnce({ cases: [], accepted: [{ ...other, acceptedAt }] });
    if (reason === 'lost reply') accept.mockRejectedValueOnce(new Error('private detail'));
    else accept.mockResolvedValueOnce({ caseId: other.caseId });
    await mount();
    await visible('Review import cases');
    await click('Review import cases');
    await click('Accept handover');
    expect(document.activeElement?.textContent).toContain('Handover unconfirmed');
    expect(host.textContent).not.toMatch(/Accept handover|private detail|Handover accepted/);
    await click('Check handover status');
    expect(list).toHaveBeenCalledTimes(2);
    expect(accept).toHaveBeenCalledOnce();
    expect(host.textContent).toContain('Check original status');
    expect(host.textContent).not.toMatch(/Accept handover|Handover accepted/);
  });

  it('confirms a lost reply only from an exact accepted case and keeps its history read-only', async () => {
    const { list, accept } = setup();
    list.mockResolvedValueOnce({ cases: [first] })
      .mockResolvedValueOnce({ cases: [other], accepted: [{ ...first, acceptedAt }] });
    accept.mockRejectedValueOnce(new Error('lost'));
    await mount();
    await visible('Review import cases');
    await click('Review import cases');
    await click('Accept handover');
    await click('Check handover status');
    expect(document.activeElement?.getAttribute('role')).toBe('status');
    expect(document.activeElement?.textContent).toContain('Handover accepted.');
    expect(document.activeElement?.textContent).toContain(first.caseId);
    const history = host.querySelector('[aria-label="Accepted import case ' + first.caseId + '"]')!;
    expect(history.textContent).toContain(first.caseId);
    expect(history.textContent).toContain(first.suffix);
    expect(history.textContent).toContain('Pending');
    expect(history.textContent).toContain('17 Dec 2026');
    expect(history.querySelector('button')).toBeNull();
    expect(group(first.caseId)).toBeNull();
    expect(group(other.caseId).querySelector('button')?.textContent).toBe('Accept handover');
    expect(accept).toHaveBeenCalledOnce();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('shows recent accepted cases without requiring an open case or offering a new action', async () => {
    const { list, accept } = setup();
    list.mockResolvedValueOnce({ cases: [], accepted: [{ ...other, receipt: 'REJECTED', acceptedAt }] });
    await mount();
    await visible('Review import cases');
    await click('Review import cases');
    expect(host.textContent).toContain('No import cases are awaiting handover');
    expect(host.textContent).toContain('Accepted handovers');
    expect(host.textContent).toContain(other.caseId);
    expect(host.textContent).toContain('Rejected');
    expect(host.textContent).not.toContain('Accept handover');
    expect(accept).not.toHaveBeenCalled();
    await choose(1);
    await visible('Morning special');
    expect(host.textContent).not.toContain(other.caseId);
  });

  it('drops old case data and cancels a late acceptance on workspace change', async () => {
    const { accept, list } = setup();
    let complete!: (receipt: { caseId: string }) => void;
    accept.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    await mount();
    await visible('Review import cases');
    await click('Review import cases');
    await act(async () => group(first.caseId).querySelector('button')!.click());
    const signal = accept.mock.calls[0][2];
    await choose(1);
    await visible('Morning special');
    expect(signal.aborted).toBe(true);
    expect(host.textContent).not.toContain('Review import cases');
    await choose(0);
    await visible('Review import cases');
    await act(async () => complete({ caseId: first.caseId }));
    expect(host.textContent).not.toContain(first.caseId);
    expect(host.textContent).not.toContain('Handover accepted');
    expect(list).toHaveBeenCalledOnce();
  });

  it('clears the previous queue on denial and handles an invalid list without exposing diagnostics', async () => {
    const { list, accept } = setup();
    await mount();
    await visible('Review import cases');
    await click('Review import cases');
    expect(group(first.caseId)).not.toBeNull();
    list.mockRejectedValueOnce(new ApiError('FORBIDDEN', 'private-details'));
    await click('Review import cases');
    expect(document.activeElement?.getAttribute('role')).toBe('alert');
    expect(document.activeElement?.textContent).toContain('Check your assignment');
    expect(host.textContent).not.toMatch(/Accept handover|private-details/);
    expect(host.textContent).not.toContain(first.caseId);
    list.mockRejectedValueOnce(new ApiError('UNAVAILABLE', 'private-details'));
    await click('Review import cases');
    expect(document.activeElement?.textContent).toContain('Could not check import cases');
    expect(group(first.caseId)).toBeNull();
    list.mockResolvedValueOnce({ cases: [] });
    await click('Review import cases');
    expect(document.activeElement?.textContent).toContain('No import cases are awaiting handover');
    expect(accept).not.toHaveBeenCalled();
  });

  it('aborts the open queue read at sign-out and discards late results', async () => {
    const { list, accept } = setup();
    let complete!: (reply: { cases: (typeof first)[] }) => void;
    list.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    await mount();
    await visible('Review import cases');
    await click('Review import cases');
    await act(async () => session.logout());
    expect(list.mock.calls[0][1].aborted).toBe(true);
    await act(async () => complete({ cases: [first] }));
    expect(host.textContent).not.toContain(first.caseId);
    expect(host.textContent).not.toContain('Review import cases');
    expect(accept).not.toHaveBeenCalled();
  });

  it('withholds handovers when the selected journal cannot be cleared or read', async () => {
    const { pending, review, journal, list } = setup();
    pending.mockResolvedValueOnce({ operation: 'decideVerification', id: crypto.randomUUID(), state: 'UNCONFIRMED',
      createdAt: Date.now(), expiresAt: Date.now() + 5000 });
    review.mockResolvedValueOnce('PENDING');
    await mount();
    await visible('A previous submission is unresolved');
    await visible('review-a');
    expect(host.textContent).not.toContain('Review import cases');
    journal.mockRejectedValueOnce(new Error('storage inaccessible'));
    await click('Check submission status');
    await visible('Secure submission storage is unavailable');
    await visible('review-a');
    expect(host.textContent).not.toContain('Review import cases');
    expect(list).not.toHaveBeenCalled();
  });

  it.each([
    { ...reviewer, permissions: [operations.listVerificationCases.permission] },
    { ...reviewer, shiftId: 'different-duty' },
  ])('withholds import handovers from read-only and shift-bound grants', async grant => {
    const { list } = setup(grant);
    await mount();
    await visible('review-a');
    expect(host.textContent).not.toContain('Review import cases');
    expect(list).not.toHaveBeenCalled();
  });
});

describe('Independent operator assignments', () => {
  const employmentId = crypto.randomUUID();
  const member = { employmentId, displayName: 'Employee ' + employmentId.slice(0, 8).toUpperCase() };
  const slot = staffSlots[0];
  const manager = { ...assignment('site-admin', 'headrun', 'listVerificationCases', 'getIdentitySession', 'assignOperatorDuty'),
    shiftId: undefined, grantId: 'pilot-site-admin-headrun' };
  function setup() {
    let row: StaffRoster['slots'][number] = { ...slot, revision: 4 };
    const open = vi.fn<StaffAccess['open']>(async () => ({
      roster: { members: [member], slots: [row] }, asOf: Date.now(),
    }));
    const change = vi.fn<StaffAccess['change']>(async input => {
      const { operationId, action, expectedRevision, slotId } = input;
      const revision = expectedRevision + 1;
      row = { ...slot, revision, lastOperationId: operationId, assignment: input.action === 'ASSIGN'
        ? { employmentId: input.employmentId, startsAt: input.startsAt, endsAt: input.endsAt } : undefined };
      return { ok: true, action, operationId, slotId, revision };
    });
    const fixture = pilot([manager, content]);
    session = { ...session, staff: { open, change }, staffEnabled: true };
    return { ...fixture, change, open };
  }
  async function prepare() {
    await mount();
    await visible('Open duty roster');
    await click('Open duty roster');
    await visible('Choose a duty');
    for (const [index, value] of [[1, slot.slotId], [2, member.employmentId]] as const) {
      const field = host.querySelectorAll<HTMLSelectElement>('select')[index];
      await act(async () => {
        field.value = value;
        field.dispatchEvent(new Event('change', { bubbles: true }));
      });
    }
    await click('Review assignment');
    const code = host.querySelector<HTMLInputElement>('input[type=password]')!;
    expect(document.activeElement).toBe(code);
    code.value = '01234567';
    return code;
  }

  it('reviews a server-owned duty and revokes the refreshed revision with separate MFA and no S01 practice write', async () => {
    const { open, change, reserve } = setup();
    const code = await prepare();
    expect(change).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain('Assign sample guard');
    const button = Array.from(host.querySelectorAll('button')).find(el => el.textContent === 'Confirm assignment')!;
    await act(async () => { button.click(); button.click(); });
    await visible('Duty assigned.');
    expect(code.value).toBe('');
    expect(change).toHaveBeenCalledTimes(1);
    const [input] = change.mock.calls[0];
    expect(input).toEqual({ action: 'ASSIGN', employmentId: member.employmentId, expectedRevision: 4,
      operationId: expect.any(String), slotId: slot.slotId, totp: '01234567', startsAt: expect.any(String), endsAt: expect.any(String) });
    expect(open).toHaveBeenCalledTimes(2);
    await click('Revoke duty');
    const fresh = host.querySelector<HTMLInputElement>('input[type=password]')!;
    expect(fresh.value).toBe('');
    await click('Confirm revocation');
    expect(change).toHaveBeenCalledTimes(1);
    fresh.value = '01234568';
    await click('Confirm revocation');
    await visible('Duty revoked.');
    expect(fresh.value).toBe('');
    expect(change).toHaveBeenCalledTimes(2);
    expect(change.mock.calls[1][0]).toEqual({ action: 'REVOKE', expectedRevision: 5,
      operationId: expect.any(String), slotId: slot.slotId, totp: '01234568' });
    expect(change.mock.calls[1][0].operationId).not.toBe(input.operationId);
    expect(reserve).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain('Revoke duty');
  });

  it('holds ambiguous changes for a status read, dropping the previous form and credential', async () => {
    const { open, change } = setup();
    const code = await prepare();
    const ref = crypto.randomUUID();
    change.mockRejectedValueOnce(new ApiError('UNKNOWN_OUTCOME', ref));
    await click('Confirm assignment');
    await visible(ref);
    expect(code.value).toBe('');
    expect(host.textContent).not.toContain('Confirm assignment');
    await click('Check duty status');
    await visible('Roster refreshed.');
    expect(change).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('discards the selected employee and code on workspace change and withholds duties without secure recovery', async () => {
    const { change, journal } = setup();
    const code = await prepare();
    await choose(1);
    await visible('Morning special');
    expect(code.value).toBe('');
    expect(host.textContent).not.toContain(member.displayName);
    expect(host.textContent).not.toContain('Staff duties');
    journal.mockRejectedValueOnce(new Error('storage unavailable'));
    await choose(0);
    await visible('Secure submission storage is unavailable');
    expect(host.textContent).not.toContain('Open duty roster');
    expect(change).not.toHaveBeenCalled();
  });
});
