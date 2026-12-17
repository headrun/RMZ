// @vitest-environment jsdom
import { operations, type Authority, type Output } from '@rmz/contracts';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, createApiClient, type ApiTransport } from '../../../../packages/api-clients/src';
import { JournalError, type BrowserJournal, type PendingReference } from '../../../../packages/api-clients/src/browser-journal';
import { logoutPilot, openPilotSession, type PilotSession } from '../../client';
import { parseContext } from '../../client/context';
import TenantPage from '../tenant';
import { tenantContext } from './assignment';
import type { Person } from '../../../../apps/web/tenant-portal/src/model';

vi.mock('../../client', () => ({ openPilotSession: vi.fn(), logoutPilot: vi.fn() }));

const admin: Authority = {
  tenant: 'headrun', campus: 'headrun-pilot', resource: 'headrun', role: 'tenant-admin',
  principal: 'pilot-administrator', sessionId: 'session-1', grantId: 'tenant-grant', grantVersion: 1,
  permissions: [operations.getIdentitySession, operations.importEmployees, operations.confirmEmployeeImport,
    operations.getEmployeeImport, operations.offboardEmployee, operations.getEmployeeDeparture,
    operations.listExpectedVisitors].map(op => op.permission),
};
const verified = { mfaVerified: true, level: 3 };
const member = {
  id: 'ba981234-5fac-4c67-9c90-bc06ab109caa', principal: '9bd61cb7-e556-4765-b060-42b4dbcd9dc3',
  label: 'Employee BA981234', codeEligible: true, expectedVersion: 7,
};
function roster(people: Person[]) {
  return parseContext('tenant', { portal: 'tenant', sessionId: admin.sessionId, authorities: [admin], mfaVerified: true,
    expiresAt: new Date(Date.now() + 300_000).toISOString(), tenant: tenantContext(admin, verified, people, [], 'headrun.com'),
  }).tenantAssignment!;
}
let root: Root;
let element: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { fn(0); return 1; });
  window.history.replaceState(null, '', '/tenant');
  element = document.createElement('div');
  document.body.append(element);
  root = createRoot(element);
});
afterEach(async () => {
  await act(async () => root.unmount());
  element.remove();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const render = () => act(async () => root.render(<TenantPage />));
function button(label: string) {
  const item = [...element.querySelectorAll('button')].find(b => b.textContent === label || b.getAttribute('aria-label') === label);
  if (!item) throw new Error('Missing button ' + label);
  return item;
}
const click = (label: string) => act(async () => button(label).click());
async function visit(hash: string) {
  const link = element.querySelector<HTMLAnchorElement>('nav a[href="#' + hash + '"]')!;
  await act(async () => {
    window.history.replaceState(null, '', link.href);
    window.dispatchEvent(new Event('hashchange'));
  });
  expect(link.getAttribute('aria-current')).toBe('page');
  expect(document.activeElement).toBe(element.querySelector('h1'));
}
async function shown(text: string) {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1)); });
    expect(element.textContent).toContain(text);
  });
}

function pilot(override: Partial<PilotSession> = {}) {
  const stop = new AbortController();
  const events: string[] = [];
  const expiresAt = new Date(Date.now() + 300_000).toISOString();
  const identity = {
    uid: admin.principal, sessionId: admin.sessionId, version: 1, expiresAt,
    grants: [{ role: admin.role, grantId: admin.grantId, version: admin.grantVersion, resourceId: admin.resource,
      level: 3, startsAt: '2020-01-01T00:00:00Z' }],
  };
  const batch = { importId: 'batch-1', version: 1, state: 'REVIEW', ready: 1, skipped: 0, issues: 0 };
  const receipt = { ...batch, state: 'COMMITTED', version: 2 };
  const transport = vi.fn<ApiTransport>(async request => {
    const headers = { 'x-correlation-id': request.headers['x-correlation-id'] };
    const ok = (body: unknown) => ({ status: 200, headers, body });
    if (request.method === 'POST') events.push('send ' + request.headers['idempotency-key']);
    const path = request.path.split('?')[0];
    if (path === operations.getIdentitySession.path) return ok(identity);
    if (path === operations.importEmployees.path) return ok(batch);
    if (path === operations.confirmEmployeeImport.path.replace('{id}', batch.importId)) {
      return ok({ ...receipt, invitationsQueued: 1, codesAvailable: 0 });
    }
    if (path === operations.getEmployeeImport.path.replace('{id}', batch.importId)) {
      return ok({ ...receipt, rows: [
        { rowId: 'row-1', position: 1, skipped: false, employmentId: 'employment-a', version: 3 },
        { rowId: 'row-2', position: 2, skipped: true, employmentId: 'employment-b', version: 3 },
      ] });
    }
    if (path === operations.offboardEmployee.path.replace('{id}', 'employment-a')) return ok(operations.offboardEmployee.example.output);
    if (path === operations.getEmployeeDeparture.path.replace('{id}', 'employment-a')) return ok(operations.getEmployeeDeparture.example.output);
    throw new Error('Unexpected operation');
  });
  const api = createApiClient({ authority: admin, transport });
  const review = vi.fn<BrowserJournal['review']>(async () => 'RESOLVED');
  const reserve = vi.fn<BrowserJournal['reserve']>(async id => { events.push('reserve ' + id); });
  const journal: BrowserJournal = {
    review, reserve, pending: vi.fn(), acknowledge: vi.fn(), close: vi.fn(), partner: vi.fn(),
    portal: { reserve: vi.fn(), acknowledge: vi.fn(), review },
  };
  const tenant = vi.fn<PilotSession['tenant']>(async () => ({
    api: api.matches(admin) ? api : createApiClient({ authority: admin, transport }), journal, reserve,
  }));
  const session: PilotSession = {
    ...parseContext('tenant', { portal: 'tenant', sessionId: admin.sessionId, authorities: [admin], mfaVerified: true,
      expiresAt, tenant: tenantContext(admin, verified) }),
    signal: stop.signal, tenant, journal: vi.fn(), createClient: vi.fn(), logout: vi.fn(),
    revalidate: vi.fn(async () => true), close: () => stop.abort(), ...override,
  };
  vi.mocked(openPilotSession).mockResolvedValue(session);
  return { api, session, identity, receipt, transport, events, tenant, reserve, review, journal };
}

it('projects only the verified campus and permitted employment fields', () => {
  const people = [{ id: 'employment-a', label: 'Batch row 1', expectedVersion: 3, privateField: 'omit' }];
  const ctx = tenantContext(admin, verified, people);
  expect(ctx?.assignment.people).toEqual([{ id: 'employment-a', label: 'Batch row 1', expectedVersion: 3 }]);
  expect(ctx?.assignment.vouchers).toEqual([]);
  expect(tenantContext({ ...admin, permissions: [operations.getIdentitySession.permission] }, verified, people)
    ?.assignment.people).toEqual([]);
  for (const change of [{ tenant: 'other' }, { campus: 'south' }, { resource: 'other' }, { role: 'site-admin' },
    { grantVersion: 0 }, { permissions: [] }]) {
    expect(tenantContext({ ...admin, ...change }, verified, people)).toBeUndefined();
  }
  expect(tenantContext(admin, { ...verified, mfaVerified: false })).toBeUndefined();
  expect(tenantContext(admin, { ...verified, level: 2 })).toBeUndefined();
});

it('renders no protected content or preview on the server', () => {
  expect(renderToStaticMarkup(<TenantPage />)).not.toMatch(/employee|tenant-grant|onboarding|preview|Campus team/i);
  expect(openPilotSession).not.toHaveBeenCalled();
});

it.each([
  { mfaVerified: false }, { tenantAssignment: undefined }, { portal: 'admin' }, { sessionId: 'replacement' },
  { authorities: [{ ...admin, campus: 'other' }] }, { authorities: [admin, { ...admin, grantId: 'ambiguous' }] },
  { authorities: [admin, { ...admin, resource: 'tower-a' }] },
  { authorities: [admin, { ...admin, resource: 'tower-a', grantId: 'workplace', shiftId: 'different' }] },
])('rejects missing, foreign or ambiguous authority before opening the journal (%#)', async override => {
  const { tenant } = pilot(override);
  await render();
  expect(tenant).not.toHaveBeenCalled();
  expect(element.textContent).toContain('Administrator sign-in required');
});

it('holds every new submission when reconciliation or secure storage is unavailable', async () => {
  const { review, api, transport } = pilot();
  review.mockResolvedValueOnce('PENDING');
  await render();
  expect(element.textContent).toContain('Check pending submissions');
  expect(transport).not.toHaveBeenCalled();
  expect(api.matches(admin)).toBe(false);
  expect(button('Check original status')).toBeTruthy();
});

const original: PendingReference = {
  id: '52ab8d26-7a5e-4b35-9e7e-664224f94c05', operation: 'importEmployees',
  state: 'UNCONFIRMED', createdAt: 100, expiresAt: 1000,
};
const caseId = 'b7a49220-4972-4fd8-9004-ad45abdfccef';
const pendingImport = (entry = original) => ({
  resolved: false, entry, proof: { id: entry.id, operation: entry.operation, status: 'PENDING' as const },
});
const proofReview = () => vi.fn<NonNullable<BrowserJournal['reviewWithProof']>>();
function recovery(entry = original) {
  const request = vi.fn<NonNullable<PilotSession['requestImportReview']>>().mockResolvedValue({ caseId });
  const host = pilot({ requestImportReview: request, tenantAssignment: roster([member]) });
  const review = proofReview().mockResolvedValue(pendingImport(entry));
  host.journal.reviewWithProof = review;
  return { ...host, review, request };
}

it('keeps a refused import with no receipt locked after reload and checks without another submission', async () => {
  const first = pilot();
  await render();
  await shown('Welcome your team');
  await click('One employee');
  await fill('[name=number]', 'T-093');
  await fill('[name=person]', 'Mira Rao');
  await fill('[name=address]', 'mira.rao@example.invalid');
  first.transport.mockResolvedValueOnce({ status: 403, headers: {}, body: {} });
  await click('Review employee');
  await shown('Check original status');
  expect(first.reserve).toHaveBeenCalledTimes(1);
  expect(first.transport.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1);
  const [[id]] = first.reserve.mock.calls;
  expect(element.innerHTML).not.toContain(id);
  expect(element.querySelector('input')).toBeNull();
  first.journal.reviewWithProof = proofReview().mockResolvedValue(pendingImport({ ...original, id }));
  await click('Check original status');
  expect(element.textContent).toContain('Check pending submissions');
  expect(element.textContent).toContain('Reference ending in ' + id.slice(-8));
  expect(first.transport.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1);
  await act(async () => root.render(null));

  const fresh = recovery({ ...original, id });
  await render();
  expect(element.textContent).toContain('Check pending submissions');
  await click('Check original status');
  expect(fresh.review).toHaveBeenCalledTimes(2);
  expect(fresh.request).not.toHaveBeenCalled();
  expect(element.textContent).toContain('Reference ending in ' + id.slice(-8));
  expect(document.activeElement).toBe(button('Check original status'));
  expect(element.textContent).not.toMatch(/Mira Rao|Campus team|Review employee/);
  expect(element.innerHTML).not.toContain(id);
  expect(fresh.reserve).not.toHaveBeenCalled();
  expect(fresh.transport).not.toHaveBeenCalled();
});

it('opens one staffed case, preserves it across sign-in and requires verified transfer after expiry', async () => {
  const expired = { ...original, state: 'EXPIRED' as const };
  const { request, review, transport, reserve } = recovery(expired);
  await render();
  const status = element.querySelector('[role=status]')!;
  expect(status.textContent).toContain('expired');
  expect(status.textContent).toContain('Reference ending in 24f94c05');
  expect(button('Check original status').getAttribute('aria-describedby')).toBe(status.id);
  const support = button('Request support');
  await act(async () => { support.click(); support.click(); });
  expect(review).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith(admin, original.id, expect.any(AbortSignal));
  expect(element.textContent).toContain('Support case ' + caseId);
  expect(element.textContent).not.toMatch(/Campus team|Employee BA981234|Request support/);
  expect(element.innerHTML).not.toContain(original.id);
  expect(document.activeElement).toBe(button('Check original status'));
  expect(transport).not.toHaveBeenCalled();
  expect(reserve).not.toHaveBeenCalled();
  await act(async () => root.render(null));

  const fresh = recovery(expired);
  const scoped = { operation: original.operation, id: original.id, caseId };
  fresh.review.mockResolvedValueOnce({ resolved: false, entry: expired, proof: { ...scoped, status: 'PENDING' } })
    .mockResolvedValueOnce({ resolved: true, entry: expired, proof: { ...scoped, status: 'TRANSFERRED' } });
  await render();
  expect(element.textContent).toContain('Support case ' + caseId);
  expect(element.querySelector('input')).toBeNull();
  await click('Check original status');
  await shown('Welcome your team');
  expect(element.textContent).toContain('was transferred to campus support');
  expect(element.textContent).toContain('Support case ' + caseId);
  expect(document.activeElement?.textContent).toContain('Do not repeat the original request');
  expect(fresh.request).not.toHaveBeenCalled();
  expect(fresh.reserve).not.toHaveBeenCalled();
});

it('never opens a case for another tab’s replacement request', async () => {
  const { request, review } = recovery();
  await render();
  review.mockResolvedValueOnce(pendingImport({ ...original, id: 'b931334e-2114-4324-b9f6-81acd55aa722' }));
  await click('Request support');
  expect(request).not.toHaveBeenCalled();
  expect(element.textContent).toContain('Reference ending in d55aa722');
  expect(element.textContent).not.toContain(original.id.slice(-8));
  expect(element.querySelector('input')).toBeNull();
});

it('keeps support failures recoverable without exposing errors or replaying a write on recheck', async () => {
  const { request, reserve, transport } = recovery();
  request.mockRejectedValueOnce(new Error('Private ' + original.id));
  await render();
  await click('Request support');
  expect(element.textContent).toContain('couldn’t confirm a support case');
  expect(element.innerHTML).not.toMatch(/Private|52ab8d26|Employee BA981234/);
  expect(document.activeElement).toBe(button('Request support'));
  await click('Check original status');
  expect(request).toHaveBeenCalledTimes(1);
  expect(transport).not.toHaveBeenCalled();
  expect(reserve).not.toHaveBeenCalled();
});

it('cancels a support request on disconnect and ignores the late case after a different login', async () => {
  const { request } = recovery();
  let release!: () => void;
  request.mockReturnValueOnce(new Promise(resolve => { release = () => resolve({ caseId }); }));
  await render();
  await click('Request support');
  expect(button('Check original status').disabled).toBe(true);
  expect(element.querySelector('[aria-busy=true]')?.textContent).toContain('Request support');
  await act(async () => window.dispatchEvent(new Event('offline')));
  expect(request.mock.calls[0][2].aborted).toBe(true);
  const replacement = pilot({ authorities: [{ ...admin, tenant: 'other' }] });
  await act(async () => window.dispatchEvent(new Event('online')));
  await act(async () => release());
  expect(element.textContent).toContain('Administrator sign-in required');
  expect(element.textContent).not.toContain(caseId);
  expect(element.textContent).not.toMatch(/24f94c05|Campus team|Employee BA981234/);
  expect(replacement.tenant).not.toHaveBeenCalled();
});

it.each([
  { stage: 'key', message: 'unlock its submission key' },
  { stage: 'storage', message: 'Secure browser storage' },
  { stage: 'authorization', message: 'access could not be verified' },
  { stage: 'lookup', message: 'verify the original result' },
] as const)('identifies the $stage stage while keeping protected data hidden', async ({ stage, message }) => {
  const { tenant, review, request, transport } = recovery();
  const error = new JournalError('UNAVAILABLE', stage);
  if (stage === 'storage' || stage === 'key') tenant.mockRejectedValueOnce(error);
  else review.mockRejectedValueOnce(error);
  await render();
  expect(element.textContent).toContain(message);
  expect(element.textContent).not.toMatch(/24f94c05|Campus team|Employee BA981234|Request support/);
  expect(element.querySelector('input')).toBeNull();
  expect(request).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

it('distinguishes a failed assignment binding from an unresolved submission', async () => {
  const { tenant, transport, api, journal, reserve } = pilot();
  tenant.mockResolvedValueOnce({ api, journal, reserve });
  api.close();
  await render();
  expect(element.textContent).toContain('campus assignment could not be verified');
  expect(element.textContent).not.toContain('Request support');
  expect(transport).not.toHaveBeenCalled();
});

it.each([
  { status: 'CONFIRMED', importRef: undefined },
  { status: 'CONFIRMED', importRef: 'batch-1', id: '00db7068-9692-45f7-acc9-791873b19724' },
  { status: 'REJECTED', operation: 'offboardEmployee' },
  { status: 'TRANSFERRED', caseId: '' },
  { status: 'TRANSFERRED', caseId: original.id },
  { status: 'TRANSFERRED', caseId: 'fb9c39ad-f6e9-4ded-9b4a-f15aa069c19c' },
  { status: 'PENDING' },
] as const)('rejects unmatched or non-terminal $status evidence (%#)', async change => {
  const { review, request, transport } = recovery();
  const scoped = { operation: original.operation, id: original.id, caseId };
  review.mockResolvedValueOnce({ resolved: false, entry: original, proof: { ...scoped, status: 'PENDING' } })
    .mockResolvedValueOnce({ resolved: true, entry: original, proof: { ...scoped, ...change } });
  await render();
  await click('Check original status');
  expect(element.textContent).toContain('Check pending submissions');
  expect(element.textContent).not.toMatch(/Campus team|Employee BA981234|fb9c39ad/);
  expect(element.innerHTML).not.toContain(original.id);
  expect(request).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

it('reopens a confirmed batch without resending the import or confirming it', async () => {
  const { review, reserve, transport } = recovery();
  const acknowledgeImport = vi.fn(async () => {});
  await render();
  review.mockResolvedValueOnce({ resolved: true, entry: original, acknowledgeImport,
    proof: { operation: original.operation, id: original.id, status: 'CONFIRMED', importRef: 'batch-1' } });
  await click('Check original status');
  await shown('Batch recorded');
  expect(review).toHaveBeenLastCalledWith({ deferImport: true });
  expect(acknowledgeImport).toHaveBeenCalledTimes(1);
  expect(element.textContent).toContain('Employee import was confirmed');
  expect(element.textContent).toContain('Batch reference · batch-1');
  expect(element.innerHTML).not.toContain(original.id);
  expect(transport.mock.calls.filter(([req]) => req.path.startsWith(operations.getEmployeeImport.path.replace('{id}', 'batch-1')))).toHaveLength(1);
  expect(transport.mock.calls.every(([req]) => req.method === 'GET')).toBe(true);
  expect(reserve).not.toHaveBeenCalled();
});

it('preserves the deferred import across an interrupted batch read and acknowledges only after a matching retry', async () => {
  const { journal, review, reserve, transport } = recovery();
  const acknowledgeImport = vi.fn(async () => {});
  review.mockResolvedValue({ resolved: true, entry: original, acknowledgeImport,
    proof: { operation: original.operation, id: original.id, status: 'TRANSFERRED', importRef: 'batch-1', caseId } });
  const respond = transport.getMockImplementation()!;
  const batchPath = operations.getEmployeeImport.path.replace('{id}', 'batch-1');
  transport.mockImplementation(async request => {
    if (request.path.startsWith(batchPath)) return { status: 403, headers: {}, body: {} };
    return respond(request);
  });
  await render();
  await shown('Reload batch');
  expect(element.textContent).not.toMatch(/One employee|Batch recorded|Employee BA981234|Campus team/);
  expect(acknowledgeImport).not.toHaveBeenCalled();
  expect(journal.acknowledge).not.toHaveBeenCalled();
  expect(reserve).not.toHaveBeenCalled();

  await act(async () => root.render(null));
  const fresh = recovery();
  fresh.journal.reviewWithProof = review;
  await render();
  await shown('Batch recorded');
  expect(element.textContent).toContain('Support case ' + caseId);
  expect(acknowledgeImport).toHaveBeenCalledTimes(1);
  expect(fresh.transport.mock.calls.every(([req]) => req.method === 'GET')).toBe(true);
  expect(fresh.reserve).not.toHaveBeenCalled();
});

it('does not unlock when the recovered batch lacks an acknowledgement or another tab changes the reference', async () => {
  const { review, reserve } = recovery();
  const receipt = { resolved: true, entry: original,
    proof: { operation: original.operation, id: original.id, status: 'CONFIRMED' as const, importRef: 'batch-1' } };
  const acknowledgeImport = vi.fn(async () => { throw new Error('Private ' + original.id); });
  review.mockResolvedValueOnce(receipt).mockResolvedValueOnce({ ...receipt, acknowledgeImport });
  await render();
  expect(element.textContent).toContain('Check pending submissions');
  expect(acknowledgeImport).not.toHaveBeenCalled();
  await click('Check original status');
  await shown('Reload batch');
  expect(acknowledgeImport).toHaveBeenCalledTimes(1);
  expect(element.innerHTML).not.toMatch(/Private|52ab8d26|One employee|Campus team|Employee BA981234|Batch recorded/);
  expect(reserve).not.toHaveBeenCalled();
});

it('allows deliberate correction after a matched rejection and stops at one ready employee', async () => {
  const { review, request, reserve, transport } = recovery();
  await render();
  review.mockResolvedValueOnce({ resolved: true, entry: original,
    proof: { operation: original.operation, id: original.id, status: 'REJECTED' } });
  await click('Check original status');
  await shown('Employee import was rejected');
  expect(reserve).not.toHaveBeenCalled();
  await click('One employee');
  await fill('[name=number]', 'T-095');
  await fill('[name=person]', 'Mira Rao');
  await fill('[name=address]', 'mira.rao@example.invalid');
  await click('Review employee');
  await shown('Review batch');
  expect(element.textContent).toContain('Ready1Issues0');
  expect(button('Queue 1 invitation').disabled).toBe(false);
  expect(request).not.toHaveBeenCalled();
  expect(reserve).toHaveBeenCalledTimes(1);
  expect(reserve.mock.calls[0][0]).not.toBe(original.id);
  expect(transport.mock.calls.filter(([req]) => req.method === 'POST').map(([req]) => req.path))
    .toEqual([operations.importEmployees.path]);
});
it('retires a late browser binding after disconnection', async () => {
  const { tenant, api, review, session } = pilot();
  const binding = await tenant(admin);
  let release!: () => void;
  const delayed = new Promise<typeof binding>(resolve => { release = () => resolve(binding); });
  tenant.mockReturnValueOnce(delayed);
  await render();
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  await act(async () => release());
  expect(session.signal.aborted).toBe(true);
  expect(api.matches(admin)).toBe(false);
  expect(review).not.toHaveBeenCalled();
  expect(element.textContent).not.toMatch(/Onboarding|Campus team/);
});

it('keeps the workspace locked when Identity returns a different grant version', async () => {
  const { identity, reserve } = pilot();
  identity.grants[0].version++;
  await render();
  await shown('Administrator sign-in required');
  expect(element.querySelector('input')).toBeNull();
  expect(reserve).not.toHaveBeenCalled();
});

async function confirmOne(address = 'member@example.invalid') {
  await render();
  await shown('Welcome your team');
  expect(element.textContent).not.toMatch(/sample rows|synthetic preview/i);
  await click('One employee');
  for (const [name, value] of Object.entries({ number: 'S-1', person: 'Test member', address })) {
    element.querySelector<HTMLInputElement>('input[name="' + name + '"]')!.value = value;
  }
  await click('Review employee');
  const confirm = button('Queue 1 invitation');
  await act(async () => { confirm.click(); confirm.click(); });
  await shown('1 invitation queued');
}

it('refreshes the approved roster after one enrolment and a version-bound departure without exposing contact fields', async () => {
  const read = vi.fn<NonNullable<PilotSession['refreshTenantAssignment']>>()
    .mockResolvedValueOnce(roster([member])).mockResolvedValue(roster([]));
  const { transport, reserve } = pilot({ tenantAssignment: roster([]), refreshTenantAssignment: read });
  const respond = transport.getMockImplementation()!;
  transport.mockImplementation(async request => {
    if (request.path === operations.offboardEmployee.path.replace('{id}', member.id)) {
      return { status: 200, headers: { 'x-correlation-id': request.headers['x-correlation-id'] },
        body: { ...operations.offboardEmployee.example.output, employmentId: member.id, version: 8 } };
    }
    return respond(request);
  });
  await confirmOne('synthetic-enrolment@headrun.com');
  await shown(member.label);
  expect(element.textContent).toContain('1 active employee');
  expect(element.textContent).not.toMatch(/synthetic-enrolment|Test member/);
  expect(element.textContent).toContain('No email is sent');
  expect(read).toHaveBeenCalledTimes(1);
  await visit('departures');
  await act(async () => element.querySelector<HTMLInputElement>('[type=checkbox]')!.click());
  await click('Review departures (1)');
  await click('Confirm 1 departure');
  await shown('0 active employees');
  expect(read).toHaveBeenCalledTimes(2);
  expect(element.textContent).toContain('Local accessDenied');
  expect(transport.mock.calls.map(([request]) => request.body)).toContain('{"expectedVersion":7}');
  expect(reserve).toHaveBeenCalledTimes(3);
  await visit('onboarding');
  expect(element.textContent).toContain('No active employees on the roster.');
});

it('blocks a reviewed departure after a changed roster version and clears protected data on a scope mismatch', async () => {
  const changed = roster([{ ...member, expectedVersion: member.expectedVersion + 1 }]);
  const foreign = roster([member]);
  const read = vi.fn<NonNullable<PilotSession['refreshTenantAssignment']>>().mockResolvedValueOnce(changed)
    .mockResolvedValueOnce({ ...foreign, assignment: { ...foreign.assignment, campus: 'south' } });
  const { session, reserve } = pilot({ tenantAssignment: roster([member]), refreshTenantAssignment: read });
  await render();
  await shown(member.label);
  await visit('departures');
  await act(async () => element.querySelector<HTMLInputElement>('[type=checkbox]')!.click());
  await click('Review departures (1)');
  await click('Refresh roster');
  expect(button('Confirm 1 departure').disabled).toBe(true);
  expect(element.textContent).toContain('The roster changed');
  await click('Refresh roster');
  expect(session.signal.aborted).toBe(true);
  expect(element.textContent).not.toContain(member.label);
  expect(reserve).not.toHaveBeenCalled();
});

it('reserves once before each connected write, reviews only committed employees, and signs out locally first', async () => {
  const { events, reserve, api, transport } = pilot();
  await confirmOne();
  await visit('settings');
  expect(element.textContent).toContain('Visitor approvals');
  expect(element.textContent).toContain('Your role cannot issue benefits');
  await visit('departures');
  await click('Load employees from last batch');
  expect(element.textContent).toContain('employment-a');
  expect(element.textContent).not.toContain('employment-b');
  await act(async () => element.querySelector<HTMLInputElement>('[type=checkbox]')!.click());
  await click('Review departures (1)');
  await click('Confirm 1 departure');
  await shown('Legacy denialPending');
  await click('Check departure for employment-a');
  await shown('Legacy denialVerified');
  expect(reserve.mock.calls.map(([, op]) => op)).toEqual(['importEmployees', 'confirmEmployeeImport', 'offboardEmployee']);
  expect(events).toEqual(reserve.mock.calls.flatMap(([id]) => ['reserve ' + id, 'send ' + id]));
  expect(transport.mock.calls.map(([request]) => request.body)).toContain('{"expectedVersion":3}');
  vi.mocked(logoutPilot).mockRejectedValueOnce(new Error('Offline'));
  await click('Sign out');
  expect(logoutPilot).toHaveBeenCalledWith('tenant', admin.sessionId);
  expect(api.matches(admin)).toBe(false);
  expect(element.textContent).not.toMatch(/employment-a|Campus team/);
  expect(element.textContent).toContain('Retry sign-out');
});

it('refuses to join a stale import page to a confirmed batch', async () => {
  const { receipt } = pilot();
  await confirmOne();
  receipt.version++;
  await visit('departures');
  await click('Load employees from last batch');
  expect(element.textContent).toContain('Unable to verify this batch');
  expect(element.querySelector('[type=checkbox]')).toBeNull();
});

function multigrant() {
  const parking = { ...admin, grantId: 'parking-grant', resource: 'parking-a',
    permissions: [operations.getParkingAvailability, operations.setParkingAllocation,
      operations.listParkingBays, operations.assignParkingBay, operations.getMobilityOperation].map(op => op.permission) };
  const workplace = { ...admin, grantId: 'workplace-grant', resource: 'tower-a',
    permissions: [operations.createServiceRequest, operations.getServiceRequest].map(op => op.permission) };
  const finance = { ...admin, grantId: 'finance-grant', resource: admin.campus,
    permissions: [operations.issueVoucher, operations.getFinanceOperation].map(op => op.permission) };
  const authorities = [admin, parking, workplace, finance];
  const parsed = parseContext('tenant', { portal: 'tenant', sessionId: admin.sessionId, authorities,
    mfaVerified: true, expiresAt: new Date(Date.now() + 300_000).toISOString(),
    tenant: tenantContext(admin, verified, [], authorities) });
  const result = pilot(parsed);
  const evidence: string[] = [];
  const clients = new Map<string, ReturnType<typeof createApiClient>>();
  const sessions = vi.fn<PilotSession['tenant']>(async actor => {
    const host = await result.tenant(admin);
    if (actor.resource === admin.resource) return host;
    const api = createApiClient({ authority: actor, transport: async request => {
      const headers = { 'x-correlation-id': request.headers['x-correlation-id'] };
      const ok = (body: unknown) => ({ status: 200, body, headers });
      const path = request.path.split('?')[0];
      if (request.method === 'POST') evidence.push('send ' + actor.resource + ' ' + request.headers['idempotency-key']);
      if (actor.resource === 'parking-a' && path === operations.getParkingAvailability.path) {
        return ok({ ...operations.getParkingAvailability.example.output, id: actor.resource, version: 1,
          fixedQuota: 0, flexibleQuota: 8, fixedUsed: 0, flexibleUsed: 0 });
      }
      if (actor.resource === 'parking-a' && path === operations.setParkingAllocation.path.replace('{id}', actor.resource)) {
        return ok({ ...operations.getParkingAvailability.example.output, id: actor.resource, version: 2,
          fixedQuota: 2, flexibleQuota: 6, fixedUsed: 0, flexibleUsed: 0 });
      }
      if (actor.resource === 'parking-a' && path === operations.listParkingBays.path) return ok({ bays: [] });
      if (actor.resource === 'tower-a' && path === operations.createServiceRequest.path) {
        return ok({ ...operations.createServiceRequest.example.output, towerId: actor.resource, locationId: 'room-a' });
      }
      if (actor.resource === admin.campus && path === operations.issueVoucher.path) {
        const { issuanceId, ...voucher } = operations.issueVoucher.input.parse(JSON.parse(request.body!));
        const expected = parsed.tenantAssignment!.assignment.vouchers[0];
        if (issuanceId !== expected.issuanceId || voucher.beneficiaryId !== 'pilot-employee') throw new Error('Invalid offer');
        return ok({ ...voucher, voucherId: 'voucher-a', version: 1 });
      }
      throw new Error('Operation sent under the wrong grant');
    } });
    clients.set(actor.grantId, api);
    return { api, journal: host.journal, reserve: async (id, op) => {
      if (!actor.permissions.includes(operations[op].permission)) throw new Error('Wrong journal');
      evidence.push('reserve ' + actor.resource + ' ' + id);
    } };
  });
  vi.mocked(openPilotSession).mockResolvedValue({ ...result.session, tenant: sessions });
  return { ...result, clients, sessions, evidence, finance, authorities };
}

async function fill(selector: string, value: string) {
  const field = element.querySelector<HTMLInputElement | HTMLSelectElement>(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}

it('binds primary MFA, parking, workplace and campaign journals independently and retires all on offline', async () => {
  const { evidence, api, clients, authorities, review, reserve } = multigrant();
  await render();
  await shown('Welcome your team');
  expect(review).toHaveBeenCalledTimes(4);
  await visit('settings');
  await click('View bay availability');
  await fill('input[type=number]', '2');
  await click('Save allocation');
  expect(element.textContent).toContain('Allocation saved');
  await fill('select:has(option[value=pilot-employee])', 'pilot-employee');
  await click('Issue voucher');
  expect(element.textContent).toContain('Reference voucher-a');
  await fill('input[name=subject]', 'Light flickering');
  await fill('input[name=details]', 'Test ceiling lamp');
  await click('Send repair request');
  await shown('Light flickering');
  expect(evidence.map(entry => entry.split(' ').slice(0, 2).join(' '))).toEqual([
    'reserve parking-a', 'send parking-a', 'reserve headrun-pilot', 'send headrun-pilot', 'reserve tower-a', 'send tower-a',
  ]);
  expect(reserve).not.toHaveBeenCalled();
  await visit('departures');
  expect(element.querySelector('[type=checkbox]')).toBeNull();
  await act(async () => window.dispatchEvent(new Event('offline')));
  expect(api.matches(admin)).toBe(false);
  for (const actor of authorities.slice(1)) expect(clients.get(actor.grantId)?.matches(actor)).toBe(false);
  expect(element.textContent).not.toContain('Pilot employee');
});

it('ignores a foreign voucher grant and refuses a pending secondary journal before displaying protected tools', async () => {
  const { finance, review, api } = multigrant();
  expect(tenantContext(admin, verified, [], [{ ...finance, principal: 'other' }])?.assignment.vouchers).toEqual([]);
  expect(tenantContext(admin, verified, [{ id: 'employment-headrun', expectedVersion: 1, label: 'Protected' }])
    ?.assignment.people).toEqual([]);
  review.mockResolvedValueOnce('RESOLVED').mockResolvedValueOnce('PENDING');
  await render();
  expect(element.textContent).toContain('Check pending submissions');
  expect(api.matches(admin)).toBe(false);
  expect(element.textContent).not.toContain('Campus team');
  expect(element.textContent).toContain('Workplace');
});

it('keeps a workplace reference separate from an import and reviews it before recovering the identity grant', async () => {
  const { journal, reserve, sessions, session } = multigrant();
  const request = vi.fn<NonNullable<PilotSession['requestImportReview']>>();
  vi.mocked(openPilotSession).mockResolvedValue({ ...session, tenant: sessions, requestImportReview: request });
  const review = proofReview().mockResolvedValueOnce({ resolved: true })
    .mockResolvedValueOnce(pendingImport({ ...original, operation: 'createServiceRequest' }));
  journal.reviewWithProof = review;
  await render();
  expect(element.textContent).toContain('Workplace');
  expect(element.textContent).toContain('Reference ending in 24f94c05');
  expect(element.textContent).not.toMatch(/Request support|Employee import|Campus team/);
  expect(review).toHaveBeenCalledTimes(2);
  expect(reserve).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it('rejects a non-pilot email before creating any reference or sending an employee command', async () => {
  const { reserve } = pilot();
  await render();
  await shown('Welcome your team');
  await click('One employee');
  await fill('[name=number]', 'T-01');
  await fill('[name=person]', 'Synthetic person');
  await fill('[name=address]', 'sample@other.invalid');
  await click('Review employee');
  expect(element.textContent).toContain('Use only fictional work email addresses');
  expect(reserve).not.toHaveBeenCalled();
});

it('resumes a recorded batch and a prior departure by reference without dispatching any write', async () => {
  const { reserve } = pilot();
  await render();
  await shown('Welcome your team');
  await fill('input[name=batch]', 'batch-1');
  await click('Open batch');
  await shown('Batch recorded');
  await visit('departures');
  await click('Load employees from last batch');
  await fill('input[name=employment]', 'employment-a');
  await click('Find departure');
  expect(element.textContent).toContain('Legacy denialVerified');
  expect(element.querySelector('[type=checkbox]')).toBeNull();
  expect(reserve).not.toHaveBeenCalled();
});

describe('tenant MFA employee sign-in handout', () => {
  const issued = (milliseconds = 600_000): Output<'issueLoginCode'> => ({
    ...operations.issueLoginCode.output.parse(operations.issueLoginCode.example.output),
    version: member.expectedVersion + 1,
    expiresAt: new Date(Date.now() + milliseconds).toISOString(),
  });
  const dialog = HTMLDialogElement.prototype;
  const originalShow = Object.getOwnPropertyDescriptor(dialog, 'showModal');
  const originalClose = Object.getOwnPropertyDescriptor(dialog, 'close');
  beforeEach(() => {
    Object.defineProperty(dialog, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
    Object.defineProperty(dialog, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false; } });
  });
  afterEach(async () => {
    await act(async () => root.render(null));
    vi.useRealTimers();
    if (originalShow) Object.defineProperty(dialog, 'showModal', originalShow);
    else Reflect.deleteProperty(dialog, 'showModal');
    if (originalClose) Object.defineProperty(dialog, 'close', originalClose);
    else Reflect.deleteProperty(dialog, 'close');
  });

  async function begin() {
    const issue = vi.fn<NonNullable<PilotSession['issueEmployerCode']>>().mockResolvedValue(issued());
    const result = pilot({ issueEmployerCode: issue });
    await render();
    await shown('Welcome your team');
    await click('Issue employee code');
    const input = element.querySelector<HTMLInputElement>('dialog input')!;
    expect(input.type).toBe('password');
    expect(input.name).toBe('');
    expect(input.autocomplete).toBe('off');
    input.value = '0'.repeat(8);
    return { ...result, issue, input };
  }

  it('hands a code to the selected eligible employment only and refuses revelation after departure', async () => {
    const blocked = { ...member, id: '00005678-7c51-416f-994a-1eca80ac9dd2',
      principal: '7b2ad270-5254-4946-9dcc-626b9e6ed738', label: 'Employee 00005678', codeEligible: false };
    const read = vi.fn<NonNullable<PilotSession['refreshTenantAssignment']>>().mockResolvedValue(roster([blocked]));
    const issue = vi.fn<NonNullable<PilotSession['issueEmployerCode']>>().mockResolvedValue(issued());
    const { reserve } = pilot({ tenantAssignment: roster([member, blocked]), refreshTenantAssignment: read, issueEmployerCode: issue });
    await render();
    await shown(member.label);
    expect(button('Issue employee code').disabled).toBe(true);
    expect(element.querySelector('option[value="' + blocked.id + '"]')).toBeNull();
    await fill('select:has(option[value="' + member.id + '"])', member.id);
    await click('Issue employee code');
    expect(element.querySelector('dialog')?.textContent).toContain(member.label);
    await fill('dialog input', '0'.repeat(8));
    await click('Generate one-use code');
    expect(issue.mock.calls[0][0].employmentId).toBe(member.id);
    expect(Object.keys(issue.mock.calls[0][0]).sort()).toEqual(['employmentId', 'operationId', 'totp']);
    await click('Reveal once');
    expect(element.querySelector('dialog')).toBeNull();
    expect(element.innerHTML.includes(issued().code)).toBe(false);
    expect(element.textContent).toContain('The recipient could not be verified');
    expect(issue).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(reserve).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'same recipient and issued version', version: 8, receipt: 8, visible: true },
    { name: 'stale roster', version: 7, receipt: 8, visible: false },
    { name: 'newer code', version: 9, receipt: 8, visible: false },
    { name: 'intervening employment change', version: 9, receipt: 9, visible: false },
    { name: 'replacement principal', version: 8, receipt: 8, visible: false },
    { name: 'eligibility withdrawn', version: 8, receipt: 8, visible: false },
  ])('revalidates a selected employee before revealing the code — $name', async ({ name, version, receipt, visible }) => {
    const current = { ...member, expectedVersion: version, codeEligible: name !== 'eligibility withdrawn',
      ...(name === 'replacement principal' && { principal: '7b2ad270-5254-4946-9dcc-626b9e6ed738' }) };
    const read = vi.fn<NonNullable<PilotSession['refreshTenantAssignment']>>().mockResolvedValue(roster([current]));
    const issue = vi.fn<NonNullable<PilotSession['issueEmployerCode']>>().mockResolvedValue({ ...issued(), version: receipt });
    pilot({ tenantAssignment: roster([member]), refreshTenantAssignment: read, issueEmployerCode: issue });
    await render();
    await shown(member.label);
    await fill('select:has(option[value="' + member.id + '"])', member.id);
    await click('Issue employee code');
    await fill('dialog input', '0'.repeat(8));
    await click('Generate one-use code');
    expect(element.innerHTML.includes(issued().code)).toBe(false);
    await click('Reveal once');
    expect(read).toHaveBeenCalledTimes(1);
    if (visible) {
      expect(element.querySelector('dialog code')?.textContent === issued().code).toBe(true);
      await click('Hide and finish');
    } else {
      expect(element.textContent).toContain('The recipient could not be verified');
    }
    expect(element.querySelector('dialog')).toBeNull();
    expect(element.innerHTML.includes(issued().code)).toBe(false);
  });

  it('keeps the fixed pilot target out of form fields, reserves no reusable credential and requires a fresh view check', async () => {
    const { issue, input, session, reserve } = await begin();
    const generate = button('Generate one-use code');
    await act(async () => { generate.click(); generate.click(); });
    expect(issue).toHaveBeenCalledTimes(1);
    const [request] = issue.mock.calls[0];
    expect(Object.keys(request).sort()).toEqual(['operationId', 'totp']);
    expect(request.operationId).toMatch(/^[a-f0-9-]{36}$/);
    expect(input.value.length).toBe(0);
    expect(reserve).not.toHaveBeenCalled();
    expect(element.innerHTML.includes(issued().code)).toBe(false);
    expect(element.textContent).toContain('Use an employer code');
    const reveal = button('Reveal once');
    await act(async () => { reveal.click(); reveal.click(); });
    expect(session.revalidate).toHaveBeenCalledTimes(1);
    const block = element.querySelector('dialog code')!;
    expect(block.textContent === issued().code).toBe(true);
    expect(document.activeElement === block).toBe(true);
    expect(block.dispatchEvent(new Event('copy', { bubbles: true, cancelable: true }))).toBe(false);
    await click('Hide and finish');
    expect(block.textContent?.length).toBe(0);
    expect(element.querySelector('dialog')).toBeNull();
    expect(location.href.includes(issued().code)).toBe(false);
    expect(issue).toHaveBeenCalledTimes(1);
  });

  it.each(['blur', 'hashchange', 'offline', 'pagehide', 'beforeprint', 'session', 'cancel', 'visibilitychange'])(
    'erases a revealed value synchronously on %s', async event => {
      const { session } = await begin();
      await click('Generate one-use code');
      await click('Reveal once');
      const block = element.querySelector('dialog code')!;
      expect(block.textContent?.length).toBe(43);
      await act(async () => {
        if (event === 'session') session.close();
        else if (event === 'cancel') element.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true }));
        else if (event === 'visibilitychange') {
          const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
          try { document.dispatchEvent(new Event('visibilitychange')); }
          finally { hidden.mockRestore(); }
        } else window.dispatchEvent(new Event(event));
        expect(block.textContent?.length).toBe(0);
      });
      expect(element.innerHTML.includes(issued().code)).toBe(false);
    },
  );

  it('never exposes an expired code and removes a revealed value at expiry', async () => {
    const { issue } = await begin();
    vi.useFakeTimers();
    issue.mockResolvedValueOnce(issued(-1)).mockResolvedValueOnce(issued(10_000));
    await click('Generate one-use code');
    expect(element.textContent).toContain('The code has expired');
    expect(element.querySelector('dialog code')).toBeNull();
    await click('Close');
    await click('Issue employee code');
    element.querySelector<HTMLInputElement>('dialog input')!.value = '0'.repeat(8);
    await click('Generate one-use code');
    await click('Reveal once');
    const block = element.querySelector('dialog code')!;
    expect(block.textContent?.length).toBe(43);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(block.textContent?.length).toBe(0);
    expect(element.textContent).toContain('The code has expired');
    expect(issue).toHaveBeenCalledTimes(2);
  });

  it('discards an interrupted response and requires explicit replacement with a different operation ID', async () => {
    const { issue } = await begin();
    let release!: (result: Output<'issueLoginCode'>) => void;
    issue.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    await click('Generate one-use code');
    const [first, signal] = issue.mock.calls[0];
    await click('Close');
    expect(signal.aborted).toBe(true);
    await act(async () => release(issued()));
    expect(element.textContent).toContain('Issuance is unconfirmed');
    expect(element.innerHTML.includes(issued().code)).toBe(false);
    expect(issue).toHaveBeenCalledTimes(1);
    await click('Replace unavailable code');
    const input = element.querySelector<HTMLInputElement>('dialog input')!;
    expect(input.value.length).toBe(0);
    await click('Generate replacement');
    expect(issue).toHaveBeenCalledTimes(1);
    input.value = '1'.repeat(8);
    await click('Generate replacement');
    expect(issue.mock.calls[1][0].operationId).not.toBe(first.operationId);
    expect(element.textContent).toContain('Reveal once');
  });

  it('does not reveal a code if the assignment has changed or the view is retired during revalidation', async () => {
    const { session } = await begin();
    vi.mocked(session.revalidate).mockResolvedValueOnce(false);
    await click('Generate one-use code');
    await click('Reveal once');
    expect(element.querySelector('dialog')).toBeNull();
    expect(element.innerHTML.includes(issued().code)).toBe(false);
  });

  it.each(['FORBIDDEN', 'RATE_LIMITED', 'UNKNOWN_OUTCOME'] as const)(
    'withholds the code after %s and never automatically retries', async code => {
      const { issue, input } = await begin();
      issue.mockRejectedValueOnce(new ApiError(code, 'pilot'));
      await click('Generate one-use code');
      expect(input.value.length).toBe(0);
      expect(element.textContent).toContain(code === 'FORBIDDEN' ? 'Verification failed'
        : code === 'RATE_LIMITED' ? 'Please wait' : 'Issuance is unconfirmed');
      expect(element.querySelector('dialog code')).toBeNull();
      expect(issue).toHaveBeenCalledTimes(1);
    },
  );
});
