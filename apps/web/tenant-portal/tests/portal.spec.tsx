// @vitest-environment jsdom
import { act, StrictMode, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, createApiClient } from '@rmz/api-clients';
import { operations, type Output } from '@rmz/contracts';
import { bindTenant, TenantPortal } from '../src/connected';
import { collectIssues, command, matchesAssignment, sheet, type Additional, type Grant } from '../src/model';
import { exercise, Preview, sampleRoster } from '../src/preview';
import { Workspace } from '../src/workspace';

let root: Root;
let box: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { fn(0); return 0; });
  window.history.replaceState(null, '', '/preview');
  box = document.createElement('div');
  document.body.append(box);
  root = createRoot(box);
});
afterEach(() => {
  act(() => root.unmount());
  box.remove();
  vi.unstubAllGlobals();
});
const show = async (node: ReactNode) => { await act(async () => root.render(node)); };
function button(label: string) {
  const node = Array.from(box.querySelectorAll('button')).find(b => b.textContent === label || b.getAttribute('aria-label') === label);
  if (!node) throw new Error('Missing button ' + label + ' in ' + box.textContent);
  return node;
}
async function click(label: string) { await act(async () => button(label).click()); }
async function walk(view: string) {
  await act(async () => {
    window.history.replaceState(null, '', '/preview#' + view);
    window.dispatchEvent(new Event('hashchange'));
  });
}
async function value(selector: string, v: string) {
  const field = box.querySelector<HTMLInputElement | HTMLSelectElement>(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, v);
    field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}
const grant: Grant = { mfaVerified: true, level: 3, authority: {
  principal: 'admin', role: 'tenant-admin', resource: 'studio', campus: 'north', tenant: 'sample-works',
  sessionId: 'session-1', grantId: 'grant-1', grantVersion: 1,
  permissions: [operations.getIdentitySession.permission, operations.getEmployeeImport.permission, operations.importEmployees.permission],
} };

describe('A08 server curtain and isolation', () => {
  it('keeps protected content and all demo identities out of anonymous SSR', () => {
    const html = renderToStaticMarkup(<TenantPortal />);
    expect(html).toContain('Administrator sign-in required');
    expect(html).not.toMatch(/Sample Works|Design studio|Member 104|4,000/);
    expect(renderToStaticMarkup(<Preview />)).toContain('Synthetic preview');
  });
  it('checks MFA, level, principal binding, resource, tenant, campus, role and permission', () => {
    const a = exercise().assignment;
    expect(matchesAssignment(grant, a)).toBe(true);
    expect(matchesAssignment({ ...grant, mfaVerified: false }, a)).toBe(false);
    expect(matchesAssignment({ ...grant, level: 2 }, a)).toBe(false);
    for (const changed of [{ tenant: 'other' }, { campus: 'south' }, { resource: 'finance' }, { role: 'employee' }, { permissions: [] }]) {
      expect(matchesAssignment({ ...grant, authority: { ...grant.authority, ...changed } }, a)).toBe(false);
    }
    const api = createApiClient({ authority: grant.authority, transport: async () => { throw new Error(); } });
    expect(bindTenant(api, { ...grant, authority: { ...grant.authority, principal: 'other' } }, a, async () => {})).toBeUndefined();
    const binding = bindTenant(api, grant, a, async () => {})!;
    expect(renderToStaticMarkup(<TenantPortal binding={binding} />)).not.toContain('Sample Works');
    binding.session.close();
  });
  it('shows no employee counts or actions for a grant without import permission', async () => {
    await show(<Workspace {...exercise()} can={() => false} />);
    expect(box.textContent).toContain('does not include employee imports');
    expect(box.querySelector('input')).toBeNull();
  });
});

describe('W-08 onboarding', () => {
  it('reviews 4,000 rows, pages through 12 issues and queues exactly 3,988 once', async () => {
    const p = exercise();
    const confirm = vi.spyOn(p.actions, 'confirmEmployeeImport');
    await show(<Workspace {...p} />);
    await click('Review 4,000 sample rows');
    expect(box.textContent).toContain('3,988');
    await click('Next issues');
    expect(box.textContent).toContain('7–12 of 12');
    await click('Skip all 12 issues');
    const submit = button('Queue 3,988 invitations');
    await act(async () => { submit.click(); submit.click(); });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(box.textContent).toContain('3,988 invitations queued');
    expect(box.textContent).toContain('awaiting a notification report');
    expect(box.textContent).not.toContain('Queue 3,988 invitations');
  });
  it('accepts keyboard-editable corrections, then a single invitation', async () => {
    await show(<Preview />);
    await click('Review 4,000 sample rows');
    await click('Correct row 1');
    await value('[name=number]', 'SYN-01');
    await value('[name=person]', 'Synthetic employee');
    await value('[name=address]', 'corrected@example.invalid');
    await click('Save correction');
    expect(box.textContent).toContain('3,989 ready. 11 issues remaining.');
    await click('Choose another source');
    await click('One employee');
    await value('[name=number]', 'SYN-02');
    await value('[name=person]', 'Synthetic employee');
    await value('[name=address]', 'individual@example.invalid');
    await click('Review employee');
    expect(box.textContent).toContain('Queue 1 invitation');
  });
  it('keeps code-only submissions free of contact fields', async () => {
    const p = exercise();
    const start = vi.spyOn(p.actions, 'importEmployees');
    await show(<Workspace {...p} />);
    await click('Login codes');
    expect(box.querySelector('input[type=email]')).toBeNull();
    await click('Review codes');
    expect(start.mock.calls[0][0].input.source).toEqual({ kind: 'CODES', count: 4000 });
    await click('Confirm 4,000 code slots');
    expect(box.textContent).toContain('4,000 contact-free code slots available');
  });
  it('rejects stale snapshots, wrong batches, cross-instance reads and malformed CSV', async () => {
    const csv = 'employeeNumber,name,workEmail\r\n1,"Sample, A",one@example.invalid\r\n2,,';
    expect(sheet(csv)).toMatchObject({ kind: 'BULK', rows: [{ name: 'Sample, A' }, { name: '' }] });
    expect(() => sheet('name\nabc')).toThrow();
    expect(() => sheet(csv + '"')).toThrow();
    const { actions } = exercise();
    const batch = await actions.importEmployees(command<'importEmployees'>({ source: sampleRoster(), batchRef: 'a' }));
    await expect(collectIssues(batch, exercise().actions.getEmployeeImport)).rejects.toThrow();
    const changed = await actions.resolveImportRow(command<'resolveImportRow'>({
      id: 'a', expectedVersion: 1, rowId: 'row-0', resolution: { action: 'SKIP' },
    }));
    expect(changed.issues).toBe(11);
    await expect(collectIssues(batch, actions.getEmployeeImport)).rejects.toThrow();
    await expect(actions.confirmEmployeeImport(command<'confirmEmployeeImport'>({ id: 'a', expectedVersion: 1 }))).rejects.toThrow();
  });
  it('looks up lost acknowledgements without sending again', async () => {
    const p = exercise();
    const importOne = vi.spyOn(p.actions, 'importEmployees').mockRejectedValue(new ApiError('UNKNOWN_OUTCOME', 'safe'));
    const lookup = vi.spyOn(p.actions, 'getIdentityOperation');
    await show(<Workspace {...p} />);
    await click('Review 4,000 sample rows');
    await click('Check original status');
    expect(lookup).toHaveBeenCalledWith({ id: importOne.mock.calls[0][0].idempotencyKey });
    expect(box.textContent).not.toContain(importOne.mock.calls[0][0].idempotencyKey);
    expect(button('Review 4,000 sample rows').disabled).toBe(true);
    expect(importOne).toHaveBeenCalledTimes(1);
  });
});

describe('W-09 settings and W-10 departures', () => {
  it('checks quota and current usage, grants a voucher, approves a guest and reports gaps', async () => {
    const p = exercise();
    const issue = vi.spyOn(p.actions, 'issueVoucher');
    await show(<Workspace {...p} />);
    await walk('settings');
    await click('View bay availability');
    expect(box.textContent).toContain('Fixed200');
    await value('input[type=number]', '601');
    expect(button('Save allocation').disabled).toBe(true);
    await value('input[type=number]', '201');
    await click('Save allocation');
    expect(box.textContent).toContain('Flexible399');
    await value('select', 'member-104');
    await click('Issue voucher');
    expect(issue.mock.calls[0][0].input.benefit).toEqual({ kind: 'DISCOUNT', basisPoints: 2000 });
    await click('Review visitors');
    await click('Approve');
    expect(box.textContent).toContain('expected');
    await click('View usage');
    expect(box.querySelectorAll('tbody tr')).toHaveLength(7);
    expect(box.textContent).toContain('Missing snapshot');
    expect(box.textContent).toContain('Delayed');
  });
  it('keeps confirmed denial, unverified rows and legacy outcomes separate and never repeats the command', async () => {
    const p = exercise();
    const change = vi.spyOn(p.actions, 'offboardEmployee').mockRejectedValueOnce(new ApiError('FORBIDDEN', 'safe'));
    await show(<Workspace {...p} />);
    await walk('departures');
    const checks = box.querySelectorAll<HTMLInputElement>('input[type=checkbox]');
    await act(async () => { checks[0].click(); checks[1].click(); });
    await click('Review departures (2)');
    expect(change).not.toHaveBeenCalled();
    await click('Confirm 2 departures');
    expect(box.textContent).toContain('Unverified');
    expect(box.textContent).toContain('Local accessDenied');
    expect(box.textContent).toContain('Legacy denialPending');
    expect(box.textContent).toContain('RefundsCheck with Finance');
    await click('Check departure for member-168');
    expect(change).toHaveBeenCalledTimes(2);
    await walk('settings');
    expect(box.querySelector('option[value="member-168"]')).toBeNull();
    await expect(p.actions.offboardEmployee(command<'offboardEmployee'>({ id: 'unassigned', expectedVersion: 1 }))).rejects.toThrow();
  });
});

it('reserves an opaque reference before a connected hook sends and clears the session on disconnection', async () => {
  const seen: string[] = [];
  const api = createApiClient({
    authority: grant.authority,
    transport: async request => {
      const headers = { 'x-correlation-id': request.headers['x-correlation-id'] };
      if (request.path === operations.getIdentitySession.path) {
        return { status: 200, headers, body: {
          uid: 'admin', sessionId: 'session-1', version: 1, expiresAt: '2099-01-01T00:00:00Z',
          grants: [{ grantId: 'grant-1', role: 'tenant-admin', resourceId: 'studio',
            level: 3, version: 1, startsAt: '2020-01-01T00:00:00Z' }],
        } };
      }
      if (request.path === operations.importEmployees.path) {
        seen.push('send:' + request.headers['idempotency-key']);
        return { status: 200, headers, body: { importId: 'sample', state: 'REVIEW', version: 1, ready: 4000, issues: 0, skipped: 0 } };
      }
      throw new Error('Unexpected request');
    },
  });
  const bound = bindTenant(api, grant, exercise().assignment, async id => { seen.push('reserve:' + id); })!;
  await show(<TenantPortal binding={bound} />);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  expect(box.textContent).toContain('Design studio');
  expect(box.textContent).not.toMatch(/synthetic preview|sample rows/i);
  await click('Login codes');
  await click('Review codes');
  expect(seen).toHaveLength(2);
  expect(seen[0]).toBe(seen[1].replace('send:', 'reserve:'));
  expect(button('Confirm 4,000 code slots').disabled).toBe(true);
  await act(async () => window.dispatchEvent(new Event('offline')));
  expect(box.textContent).not.toContain('Design studio');
  expect(api.matches(grant.authority)).toBe(false);
});

it('renders the actual anonymous Next entry and refuses the preview outside development', async () => {
  const { default: Page } = await import('../app/page');
  const { default: Layout, metadata } = await import('../app/layout');
  const { default: PreviewPage } = await import('../app/preview/page');
  const html = renderToStaticMarkup(<Layout><Page /></Layout>);
  expect(html).toContain('lang="en-IN"');
  expect(metadata.referrer).toBe('no-referrer');
  expect(html).toContain('Administrator sign-in required');
  expect(html).not.toContain('Sample Works');
  expect(() => PreviewPage()).toThrow();
});

it('tracks a repair and a withdrawn guest approval without crossing team scope', async () => {
  const p = exercise();
  const repair = vi.spyOn(p.actions, 'createServiceRequest');
  await show(<Workspace {...p} />);
  await walk('settings');
  await value('input[name=room]', 'room-9');
  await value('input[name=subject]', 'Synthetic light fault');
  await value('input[name=details]', 'Light flickering in room 9');
  await click('Send repair request');
  await click('Refresh repair');
  expect(box.textContent).toContain('Synthetic light fault');
  expect(repair).toHaveBeenCalledTimes(1);
  await click('Review visitors');
  await click('Approve');
  await click('Revoke');
  expect(box.textContent).toContain('revoked');
  await expect(p.actions.approveVisitMember(command<'approveVisitMember'>({
    id: 'visit-another-team', memberId: 'guest-studio', expectedVersion: 1,
  }))).rejects.toThrow();
});

it('reconciles an ambiguous allocation and benefit by reference instead of replaying either command', async () => {
  const p = exercise();
  const lost = new ApiError('UNKNOWN_OUTCOME', 'safe');
  const allocate = vi.spyOn(p.actions, 'setParkingAllocation').mockRejectedValue(lost);
  const issue = vi.spyOn(p.actions, 'issueVoucher').mockRejectedValue(lost);
  const checkPark = vi.spyOn(p.actions, 'getMobilityOperation');
  const checkBenefit = vi.spyOn(p.actions, 'getFinanceOperation');
  await show(<Workspace {...p} />);
  await walk('settings');
  await click('View bay availability');
  await value('input[type=number]', '210');
  await click('Save allocation');
  await click('Check original change');
  expect(box.textContent).toContain('allocation is unconfirmed');
  expect(checkPark).toHaveBeenCalledWith({ id: allocate.mock.calls[0][0].idempotencyKey });
  expect(allocate).toHaveBeenCalledTimes(1);
  await value('select', 'member-168');
  await value('select:not(:has(option[value="member-168"]))', '1');
  await click('Issue voucher');
  expect(issue.mock.calls[0][0].input.useFor).toEqual('PARKING');
  await click('Check voucher status');
  expect(checkBenefit).toHaveBeenCalledWith({ id: issue.mock.calls[0][0].idempotencyKey });
  expect(box.textContent).toContain('Finance review pending');
  checkBenefit.mockResolvedValue({ status: 'COMMITTED', resultId: 'voucher-a' });
  await click('Check voucher status');
  expect(box.textContent).toContain('confirmed the original voucher');
  await click('Choose another benefit');
  expect(button('Issue voucher').disabled).toBe(true);
  expect(issue).toHaveBeenCalledTimes(1);
});

it('does not infer acceptance on a stale row edit and allows a fresh review', async () => {
  const p = exercise();
  vi.spyOn(p.actions, 'resolveImportRow').mockRejectedValueOnce(new ApiError('VERSION_CONFLICT', 'safe'));
  await show(<Workspace {...p} />);
  await click('Review 4,000 sample rows');
  await click('Skip row 1');
  expect(box.textContent).toContain('This record changed');
  expect(button('Skip all 12 issues').disabled).toBe(true);
  await click('Reload batch');
  await click('Next issues');
  await click('Previous issues');
  await click('Skip row 1');
  expect(box.textContent).toContain('11 issues remaining');
});

function connectedFixture() {
  const portal = exercise();
  const additional = {
    listParkingBays: vi.fn<Additional['listParkingBays']>(), assignParkingBay: vi.fn<Additional['assignParkingBay']>(),
    listActiveOffers: vi.fn<Additional['listActiveOffers']>(), getPublication: vi.fn<Additional['getPublication']>(),
    getVisitorOperationStatus: vi.fn<Additional['getVisitorOperationStatus']>(),
    listServiceRequests: vi.fn<Additional['listServiceRequests']>(), getWorkplaceOperation: vi.fn<Additional['getWorkplaceOperation']>(),
    submitRating: vi.fn<Additional['submitRating']>(), getContentOperation: vi.fn<Additional['getContentOperation']>(),
    listHelpCases: vi.fn<Additional['listHelpCases']>(), openHelpCase: vi.fn<Additional['openHelpCase']>(),
    getHelpHistory: vi.fn<Additional['getHelpHistory']>(), replyToHelpCase: vi.fn<Additional['replyToHelpCase']>(),
    getReportExport: vi.fn<Additional['getReportExport']>(), requestReportExport: vi.fn<Additional['requestReportExport']>(),
    claimReportDownload: vi.fn<Additional['claimReportDownload']>(), downloadReportExport: vi.fn<Additional['downloadReportExport']>(),
  };
  portal.assignment.pilot = { locations: [{ id: 'room-a', label: 'Meeting room A' }], vehicles: ['vehicle-a', 'vehicle-b'] };
  return { ...portal, additional, sample: undefined };
}

describe('W-08 pilot import recovery', () => {
  const review = { importId: 'prior-batch', state: 'REVIEW' as const, version: 1, ready: 1, issues: 0, skipped: 0, rows: [] };

  it('opens the verified current review once without guessing its source or repeating a command', async () => {
    const p = connectedFixture();
    p.assignment.importRef = review.importId;
    const read = vi.spyOn(p.actions, 'getEmployeeImport').mockResolvedValue(review);
    const create = vi.spyOn(p.actions, 'importEmployees');
    const confirm = vi.spyOn(p.actions, 'confirmEmployeeImport');
    const acknowledge = vi.fn(async () => {});
    window.history.replaceState(null, '', '/tenant#settings');
    await show(<StrictMode><Workspace {...p} acknowledgeImport={acknowledge} /></StrictMode>);
    expect(read).toHaveBeenCalledExactlyOnceWith({ id: review.importId });
    expect(acknowledge).toHaveBeenCalledOnce();
    expect(document.activeElement?.textContent).toBe('Review batch');
    expect(box.textContent).toContain('Ready1Issues0');
    expect(box.textContent).not.toMatch(/Queue 1 invitation|Confirm 1 code slot/);
    expect(button('Confirm batch (1)').disabled).toBe(false);
    await click('Choose another source');
    await click('Reopen last batch');
    expect(read).toHaveBeenCalledTimes(2);
    expect(acknowledge).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('retains the reference through a failed read, reload and failed acknowledgement before revealing a committed batch', async () => {
    const p = connectedFixture();
    p.assignment.importRef = review.importId;
    const read = vi.spyOn(p.actions, 'getEmployeeImport').mockRejectedValueOnce(new ApiError('UNAVAILABLE', 'read'))
      .mockResolvedValue({ ...review, state: 'COMMITTED', version: 2 });
    const pending = Promise.withResolvers<void>();
    const acknowledge = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('journal unavailable'))
      .mockReturnValueOnce(pending.promise);
    const refresh = vi.fn();
    const view = <Workspace {...p} acknowledgeImport={acknowledge} roster={{ state: 'ready', refresh }} />;
    await show(view);
    expect(acknowledge).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button('Reload batch'));
    await show(null);
    await show(view);
    expect(acknowledge).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(button('Reload batch'));
    expect(box.querySelector('nav, input')).toBeNull();
    expect(box.textContent).not.toMatch(/active employees|Batch recorded|journal unavailable/);
    expect(refresh).not.toHaveBeenCalled();
    await click('Reload batch');
    expect(acknowledge).toHaveBeenCalledTimes(2);
    expect(box.querySelector('nav, form, input, button')).toBeNull();
    expect(box.textContent).not.toContain('Batch recorded');
    expect(refresh).not.toHaveBeenCalled();
    await act(async () => pending.resolve());
    expect(read).toHaveBeenCalledTimes(3);
    expect(refresh).toHaveBeenCalledOnce();
    expect(document.activeElement?.textContent).toBe('Batch recorded');
  });

  it('withholds the workspace on a mismatched batch and retries only the verified read', async () => {
    const p = connectedFixture();
    p.assignment.importRef = review.importId;
    const read = vi.spyOn(p.actions, 'getEmployeeImport')
      .mockResolvedValueOnce({ ...review, importId: 'different-batch' })
      .mockResolvedValueOnce({ ...review, state: 'COMMITTED', version: 3 });
    const refresh = vi.fn();
    const create = vi.spyOn(p.actions, 'importEmployees');
    const acknowledge = vi.fn(async () => {});
    await show(<Workspace {...p} acknowledgeImport={acknowledge} roster={{ state: 'ready', refresh }} />);
    expect(acknowledge).not.toHaveBeenCalled();
    expect(box.querySelector('nav, input')).toBeNull();
    expect(box.textContent).not.toMatch(/different-batch|active employees|One employee|Review batch/);
    expect(box.textContent).toContain('Batch reference · ' + review.importId);
    expect(document.activeElement).toBe(button('Reload batch'));
    expect(button('Reload batch').getAttribute('aria-describedby')).toBe(box.querySelector('[role=alert]')?.id);
    await click('Reload batch');
    expect(read.mock.calls).toEqual([[{ id: review.importId }], [{ id: review.importId }]]);
    expect(acknowledge).toHaveBeenCalledOnce();
    expect(document.activeElement?.textContent).toBe('Batch recorded');
    expect(box.textContent).toContain('already committed');
    expect(box.textContent).not.toMatch(/Queue 1 invitation|Confirm batch/);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps navigation, roster and writes unavailable until every flagged page belongs to the same review', async () => {
    const p = connectedFixture();
    p.assignment.importRef = review.importId;
    const current = { ...review, issues: 1 };
    const page = Promise.withResolvers<Output<'getEmployeeImport'>>();
    const read = vi.spyOn(p.actions, 'getEmployeeImport').mockResolvedValueOnce(current)
      .mockReturnValueOnce(page.promise);
    const issueCode = vi.fn(() => <button>Issue a code</button>);
    const acknowledge = vi.fn(async () => {});
    await show(<Workspace {...p} acknowledgeImport={acknowledge} employeeLogin={issueCode} roster={{ state: 'ready', refresh: vi.fn() }} />);
    expect(box.querySelector('nav, form, input, button')).toBeNull();
    expect(box.querySelector('[role=status]')?.textContent).toContain('Checking the original batch');
    expect(read).toHaveBeenCalledTimes(2);
    expect(acknowledge).not.toHaveBeenCalled();
    await act(async () => page.resolve({ ...current, version: 2,
      rows: [{ rowId: 'stale-row', position: 1, issue: 'INVALID', skipped: false }] }));
    expect(box.textContent).not.toMatch(/active employees|One employee|Review batch|Check required fields/);
    expect(issueCode).not.toHaveBeenCalled();
    expect(acknowledge).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button('Reload batch'));
  });

  it.each(['UNKNOWN_OUTCOME', 'UNAVAILABLE'] as const)('routes %s through secure review without exposing the form, roster or full ID', async code => {
    const p = connectedFixture();
    const create = vi.spyOn(p.actions, 'importEmployees').mockRejectedValue(new ApiError(code, 'journal'));
    const lookup = vi.spyOn(p.actions, 'getIdentityOperation');
    const recover = vi.fn();
    await show(<Workspace {...p} recoverSubmission={recover} can={op => op !== 'getIdentityOperation'}
      roster={{ state: 'ready', refresh: vi.fn() }} />);
    await click('One employee');
    await value('[name=number]', 'SYN-02');
    await value('[name=person]', 'Mira Rao');
    await value('[name=address]', 'mira@example.invalid');
    await click('Review employee');
    const key = create.mock.calls[0][0].idempotencyKey;
    expect(box.innerHTML).not.toContain(key);
    expect(box.textContent?.includes(key.slice(-8))).toBe(code === 'UNKNOWN_OUTCOME');
    expect(box.querySelector('nav, form, input')).toBeNull();
    expect(box.textContent).not.toMatch(/employee code|active employees|Mira Rao|mira@example.invalid/i);
    expect(document.activeElement).toBe(button('Check original status'));
    expect(button('Check original status').getAttribute('aria-describedby')).toBe(box.querySelector('[role=alert]')?.id);
    await click('Check original status');
    expect(recover).toHaveBeenCalledOnce();
    expect(lookup).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledOnce();
  });

  it.each(['resolveImportRow', 'confirmEmployeeImport'] as const)('keeps the current batch for a lost %s reply and checks it in place', async operation => {
    const p = connectedFixture();
    const editing = operation === 'resolveImportRow';
    const read = vi.spyOn(p.actions, 'getEmployeeImport').mockResolvedValue(editing ? { ...review, issues: 1,
      rows: [{ rowId: 'flagged', position: 2, issue: 'INVALID', skipped: false }] } : review);
    const write = vi.spyOn(p.actions, operation).mockRejectedValue(new ApiError('UNKNOWN_OUTCOME', 'journal'));
    const lookup = vi.spyOn(p.actions, 'getIdentityOperation').mockImplementation(async ({ id }) =>
      ({ operationId: id, state: 'COMMITTED', resultRef: review.importId, version: 2 }));
    const recover = vi.fn();
    await show(<Workspace {...p} recoverSubmission={recover} />);
    await value('input[name=batch]', review.importId);
    await click('Open batch');
    const action = editing ? 'Skip row 2' : 'Confirm batch (1)';
    await click(action);
    const key = write.mock.calls[0][0].idempotencyKey;
    expect(box.textContent).toContain('Batch reference · ' + review.importId);
    expect(box.innerHTML).not.toContain(key);
    expect(button(action).disabled).toBe(true);
    read.mockResolvedValue({ ...review, version: 2, skipped: editing ? 1 : 0, state: editing ? 'REVIEW' : 'COMMITTED' });
    await click('Check original status');
    expect(lookup).toHaveBeenCalledExactlyOnceWith({ id: key });
    expect(read).toHaveBeenLastCalledWith({ id: review.importId });
    expect(box.textContent).toContain(editing ? 'Issues0Skipped1' : 'Batch recorded');
    expect(recover).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledOnce();
  });

  it('leaves preview references manual and shows an authenticated recovery notice', async () => {
    const p = exercise();
    p.assignment.importRef = review.importId;
    const read = vi.spyOn(p.actions, 'getEmployeeImport').mockResolvedValue(review);
    await show(<Workspace {...p} recoveryNotice={<span role="status">Original submission rejected</span>} />);
    expect(box.textContent).toContain('Original submission rejected');
    expect(read).not.toHaveBeenCalled();
    await click('Reopen last batch');
    expect(read).toHaveBeenCalledExactlyOnceWith({ id: review.importId });
  });
});

async function settings() {
  const portal = connectedFixture();
  await show(<Workspace {...portal} />);
  await walk('settings');
  return portal;
}

describe('W-09 verified campus actions', () => {
  it('assigns and returns a fixed bay with the exact displayed revision, excluding occupied bays', async () => {
    const { additional } = await settings();
    const fixed = { level: 'B1', id: 'fixed-one', pool: 'FIXED', occupied: false, version: 1 } as const;
    additional.listParkingBays.mockResolvedValueOnce({ bays: [fixed, { ...fixed, occupied: true, id: 'taken' }] })
      .mockResolvedValueOnce({ bays: [{ ...fixed, version: 2, fixedVehicleId: 'vehicle-a' }] })
      .mockResolvedValue({ bays: [{ ...fixed, version: 3 }] });
    additional.assignParkingBay.mockImplementation(async ({ input }) => ({
      id: input.id, fixedVehicleId: input.fixedVehicleId, version: input.expectedVersion + 1,
    }));
    await click('View bay availability');
    expect(box.querySelector('option[value=taken]')).toBeNull();
    await value('select:has(option[value=fixed-one])', 'fixed-one');
    await value('select[name=vehicle]', 'vehicle-a');
    await click('Assign fixed bay');
    expect(box.textContent).toContain('assigned to vehicle-a');
    await value('select:has(option[value=fixed-one])', 'fixed-one');
    await click('Release fixed assignment');
    expect(additional.assignParkingBay.mock.calls.map(([cmd]) => cmd.input)).toEqual([
      { id: fixed.id, fixedVehicleId: 'vehicle-a', expectedVersion: 1 },
      { id: fixed.id, fixedVehicleId: null, expectedVersion: 2 },
    ]);
    expect(box.textContent).toContain('back in the fixed pool');
  });

  it('rechecks offer visibility and reconciles an interrupted guest approval by key', async () => {
    const { actions, additional } = await settings();
    const offer = operations.listActiveOffers.output.parse(operations.listActiveOffers.example.output);
    additional.listActiveOffers.mockResolvedValue(offer);
    additional.getPublication.mockResolvedValueOnce(offer.items[0]).mockRejectedValueOnce(new ApiError('FORBIDDEN', 'pilot'));
    await click('View offers');
    await click('Check offer');
    expect(box.textContent).toContain('Ends ');
    await click('Check offer');
    expect(box.textContent).not.toContain('Ends ');
    expect(box.textContent).not.toContain(offer.items[0].title);
    const approve = vi.spyOn(actions, 'approveVisitMember').mockRejectedValueOnce(new ApiError('UNKNOWN_OUTCOME', 'pilot'));
    additional.getVisitorOperationStatus.mockResolvedValueOnce({ outcome: { state: 'NOT_RECEIVED' } })
      .mockResolvedValueOnce({ outcome: { state: 'COMMITTED', resultId: 'guest-studio', version: 2 } });
    await click('Review visitors');
    await click('Approve');
    await click('Check visitor decision');
    expect(box.textContent).toContain('Reception still needs to verify');
    await click('Check visitor decision');
    expect(additional.getVisitorOperationStatus).toHaveBeenCalledWith({ id: approve.mock.calls[0][0].idempotencyKey });
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it('tracks a repair through closure and recovers the original verified rating without resending', async () => {
    const { actions, additional } = await settings();
    const job = operations.getServiceRequest.output.parse(operations.getServiceRequest.example.output);
    const record = vi.spyOn(actions, 'getServiceRequest').mockResolvedValueOnce(job)
      .mockResolvedValueOnce({ ...job, state: 'CLOSED', version: 4, resolution: 'Replaced the lamp' });
    additional.listServiceRequests.mockResolvedValue(operations.listServiceRequests.output.parse(
      operations.listServiceRequests.example.output));
    await click('View my repairs');
    expect(additional.listServiceRequests).toHaveBeenCalledWith({ openOnly: false, cursor: undefined });
    await click('Open repair Light flickering');
    expect(box.textContent).toContain(job.progress);
    expect(box.querySelector('[name=score]')).toBeNull();
    await click('Refresh repair');
    expect(box.textContent).toContain('Replaced the lamp');
    await value('select[name=score]', '4');
    additional.submitRating.mockRejectedValueOnce(new ApiError('UNKNOWN_OUTCOME', 'pilot'));
    additional.getContentOperation.mockResolvedValue({ outcome: { status: 'COMMITTED', id: 'rating', version: 1 } });
    await click('Send rating');
    record.mockResolvedValueOnce({ ...job, state: 'CLOSED', version: 4, resolution: 'Replaced the lamp' });
    await click('Refresh repair');
    expect(box.querySelector('[name=score]')).toBeNull();
    await click('Check rating status');
    expect(additional.submitRating.mock.calls[0][0].input).toEqual({ kind: 'SERVICE', score: 4, evidenceId: job.id });
    expect(additional.getContentOperation).toHaveBeenCalledWith({
      id: additional.submitRating.mock.calls[0][0].idempotencyKey, operation: 'submitRating',
    });
    expect(box.textContent).toContain('Repair rating recorded.');
    expect(record).toHaveBeenCalledTimes(3);
    await click('New repair');
    await value('input[name=subject]', 'Test issue');
    await value('input[name=details]', 'Test lamp');
    vi.spyOn(actions, 'createServiceRequest').mockRejectedValueOnce(new ApiError('UNKNOWN_OUTCOME', 'pilot'));
    additional.getWorkplaceOperation.mockResolvedValueOnce({ result: { state: 'PENDING' } })
      .mockResolvedValueOnce({ result: { state: 'COMMITTED', recordId: job.id, version: 3 } });
    record.mockResolvedValueOnce(job);
    await click('Send repair request');
    await click('Check original request');
    expect(box.textContent).toContain('still needs review');
    await click('Check original request');
    expect(box.textContent).toContain(job.title);
  });

  it('files a help case, reads paginated history, replies to the current revision and stops at resolution', async () => {
    const { additional } = await settings();
    const thread = operations.getHelpHistory.output.parse(operations.getHelpHistory.example.output);
    const opened = thread.helpCase;
    const next = { ...opened, version: 2 };
    const closed = { ...opened, state: 'RESOLVED' as const, version: 3 };
    additional.openHelpCase.mockResolvedValue(opened);
    additional.replyToHelpCase.mockResolvedValue(next);
    additional.listHelpCases.mockResolvedValue({ cases: [closed], nextCursor: null });
    additional.getHelpHistory.mockResolvedValueOnce({ ...thread, nextCursor: 'next-page' })
      .mockResolvedValueOnce({ ...thread, messages: [] })
      .mockResolvedValueOnce({ ...thread, helpCase: next }).mockResolvedValue({ ...thread, helpCase: closed });
    await value('input[name=question]', opened.subject);
    await value('input[name=body]', 'Is the locker on this floor?');
    await click('Ask the lobby');
    expect(box.querySelector('[name=reply]')).toBeNull();
    await click('More messages');
    await value('[name=reply]', 'Thank you');
    await click('Send reply');
    expect(additional.replyToHelpCase.mock.calls[0][0].input).toMatchObject({ id: opened.id, expectedVersion: 1, body: 'Thank you' });
    await click('Refresh conversation');
    expect(box.querySelector('[name=reply]')).toBeNull();
    await click('New question');
    await click('View my questions');
    await click('Read conversation ' + opened.subject);
    expect(box.textContent).toContain('resolved');
    expect(additional.getHelpHistory.mock.calls[1][0]).toEqual({ id: opened.id, cursor: 'next-page' });
  });
});

function exportsFor(api: ReturnType<typeof connectedFixture>['additional'], tampered = false) {
  const expiresAt = '2099-01-01T00:00:00Z';
  const downloadId = 'claim-one';
  let job: Output<'getReportExport'>;
  api.requestReportExport.mockImplementation(async ({ input: { exportId, snapshotVersion } }) => {
    job = { exportId, version: 3, snapshotVersion, state: { status: 'READY', expiresAt } };
    return { exportId, version: 1, snapshotVersion, state: { status: 'QUEUED' } };
  });
  api.getReportExport.mockImplementation(async () => job);
  api.claimReportDownload.mockImplementation(async ({ input }) => {
    job = { ...job, version: 4, state: { status: 'CLAIMED', downloadId, expiresAt } };
    return { exportId: input.exportId, version: 4, downloadId, expiresAt };
  });
  api.downloadReportExport.mockImplementation(async ({ exportId }) => {
    job = { ...job, version: 5, state: { status: 'ACCESSED', accessedAt: expiresAt } };
    return { exportId, version: 5, contentType: 'text/csv',
      csv: 'day,fixedBaysUsed,flexibleBaysUsed,visitorArrivals,voucherRedemptions,confirmedBookings\r\n'
        + (tampered ? '2026-12-13' : '2026-12-15') + ',135,235,15,30,17\r\n' };
  });
}

it.each([false, true])('reconciles the selected current snapshot before releasing a one-use CSV, altered date = %s', async tampered => {
  const { additional } = await settings();
  exportsFor(additional, tampered);
  const clickDownload = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const create = vi.fn(() => 'blob:test');
  vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: vi.fn() });
  try {
    await click('View usage');
    await click('Request usage CSV');
    expect(additional.requestReportExport.mock.calls[0][0].input).toMatchObject({
      type: 'TENANT_USAGE', day: '2026-12-15', snapshotVersion: 1,
    });
    await click('Check export status');
    await click('Claim download');
    await click('Download CSV once');
    expect(create).toHaveBeenCalledTimes(tampered ? 0 : 1);
    expect(clickDownload).toHaveBeenCalledTimes(tampered ? 0 : 1);
    if (tampered) await click('Check export status');
    expect(box.textContent).toContain('Already accessed');
    expect(box.textContent).not.toContain('Download CSV once');
    await value('input[name=export]', additional.requestReportExport.mock.calls[0][0].input.exportId);
    await click('Resume export');
    expect(additional.requestReportExport).toHaveBeenCalledTimes(1);
    expect(additional.claimReportDownload).toHaveBeenCalledTimes(1);
    expect(additional.downloadReportExport).toHaveBeenCalledTimes(1);
  } finally {
    clickDownload.mockRestore();
  }
});

it('reviews a retrieved code batch without guessing its kind or sending a second import', async () => {
  const portal = connectedFixture();
  const batch = await portal.actions.importEmployees(command<'importEmployees'>({
    batchRef: 'old-batch', source: { kind: 'CODES', count: 3 },
  }));
  const create = vi.spyOn(portal.actions, 'importEmployees');
  await show(<Workspace {...portal} />);
  await value('input[name=batch]', batch.importId);
  await click('Open batch');
  expect(box.textContent).not.toContain('Queue 3 invitations');
  await click('Confirm batch (3)');
  expect(box.textContent).toContain('3 contact-free code slots available.');
  expect(box.textContent).toContain('Batch code handout is disabled');
  expect(create).not.toHaveBeenCalled();
});

it('keeps a selection across verified roster pages, excludes protected employments and checks old departures read-only', async () => {
  const portal = connectedFixture();
  const receipt = { importId: 'confirmed', state: 'COMMITTED' as const, version: 2, ready: 102, skipped: 0, issues: 0 };
  const rows = Array.from({ length: 100 }, (_, index) => ({ rowId: 'r-' + index, position: index + 1,
    employmentId: 'employment-' + index, version: 1, skipped: false }));
  vi.spyOn(portal.actions, 'getEmployeeImport').mockImplementation(async ({ cursor }) => !cursor
    ? { ...receipt, rows, nextCursor: 'page-two' }
    : { ...receipt, rows: [
      { ...rows[0], employmentId: 'employment-headrun', position: 101 },
      { ...rows[1], employmentId: 'employment-final', position: 102 },
    ] });
  const send = vi.spyOn(portal.actions, 'offboardEmployee');
  const check = vi.spyOn(portal.actions, 'getEmployeeDeparture').mockResolvedValue({
    ...operations.getEmployeeDeparture.output.parse(operations.getEmployeeDeparture.example.output),
    employmentId: 'employment-final',
  });
  await show(<Workspace {...portal} />);
  await value('input[name=batch]', receipt.importId);
  await click('Open batch');
  await walk('departures');
  await click('Load employees from last batch');
  await act(async () => box.querySelector<HTMLInputElement>('[type=checkbox]')!.click());
  await click('Load more employees');
  expect(box.textContent).toContain('employment-final');
  expect(box.textContent).not.toContain('employment-headrun');
  await click('Previous employees');
  expect(box.querySelector<HTMLInputElement>('[type=checkbox]')?.checked).toBe(true);
  await click('Next employees');
  await value('input[type=search]', 'final');
  await act(async () => box.querySelector<HTMLInputElement>('[type=checkbox]')!.click());
  await click('Review departures (2)');
  expect(box.textContent).toContain('employment-final');
  await click('Back to selection');
  await value('input[name=employment]', 'employment-headrun');
  await click('Find departure');
  expect(check).not.toHaveBeenCalled();
  await value('input[name=employment]', 'employment-final');
  await click('Find departure');
  expect(check).toHaveBeenCalledTimes(1);
  expect(box.textContent).toContain('Review departures (1)');
  expect(send).not.toHaveBeenCalled();
});

describe('Approved company roster', () => {
  function configured() {
    const p = connectedFixture();
    p.assignment.approvedDomain = 'headrun.com';
    const people = Array.from({ length: 12 }, (_, i) => ({
      id: 'employment-' + i, expectedVersion: 3, label: 'Employee ' + i, principal: 'person-' + i,
      codeEligible: i > 0, vehicleId: 'car-' + i,
    }));
    p.assignment.people = people;
    p.assignment.vouchers = people.flatMap(person => p.assignment.vouchers.slice(0, 2).map(voucher => ({
      ...voucher, beneficiaryId: person.principal, issuanceId: person.principal + '-' + voucher.scheduleId,
    })));
    return { ...p, roster: { state: 'ready' as const, refresh: vi.fn() } };
  }

  it('shows masked active rows across pages and joins a confirmed batch by employment and revision only', async () => {
    const p = configured();
    const batch = { importId: 'prior', version: 5, state: 'COMMITTED' as const, issues: 0, skipped: 1, ready: 3 };
    const read = vi.spyOn(p.actions, 'getEmployeeImport').mockResolvedValue({ ...batch, rows: [] });
    await show(<Workspace {...p} />);
    await click('Next roster page');
    expect(box.textContent).toContain('Employee 11');
    await click('Previous roster page');
    await value('input[type=search]', 'employment-10');
    expect(box.textContent).toContain('Employee 10');
    expect(box.textContent).not.toContain('Employee 11');
    await value('input[name=batch]', batch.importId);
    await click('Open batch');
    expect(p.roster.refresh).toHaveBeenCalledTimes(1);
    read.mockResolvedValueOnce({ ...batch, version: 6, rows: [] });
    await click('Match batch rows');
    expect(box.textContent).toContain('This record changed');
    read.mockResolvedValueOnce({ ...batch, rows: [
      { rowId: 'row-1', position: 1, employmentId: 'employment-10', version: 3, skipped: false },
      { rowId: 'row-2', position: 2, employmentId: 'employment-11', version: 4, skipped: false },
      { rowId: 'row-3', position: 3, employmentId: 'employment-9', version: 3, skipped: true },
    ], nextCursor: 'next' });
    await click('Match batch rows');
    expect(box.textContent).toContain('Row 1 · Employee 10');
    expect(box.textContent).toContain('Row 2 · No current roster match');
    expect(box.textContent).toContain('Row 3 · Skipped');
    expect(box.textContent).not.toContain('Employee 11');
    await click('Next batch rows');
    expect(read).toHaveBeenLastCalledWith({ id: batch.importId, cursor: 'next', limit: 10 });
    await click('Show active roster');
    expect(box.textContent).toContain('Active roster');
  });

  it('refuses an unrelated CSV domain before dispatch and enables mixed practice and approved rows with correction', async () => {
    const p = configured();
    const review = { importId: 'batch', state: 'REVIEW' as const, version: 1, issues: 2, ready: 1, skipped: 0 };
    const imported = vi.spyOn(p.actions, 'importEmployees').mockResolvedValue(review);
    const corrected = vi.spyOn(p.actions, 'resolveImportRow').mockResolvedValue({ ...review, version: 2, issues: 1, ready: 2 });
    const duplicate = { rowId: 'r2', position: 2, skipped: false, issue: 'DUPLICATE' as const };
    vi.spyOn(p.actions, 'getEmployeeImport').mockResolvedValueOnce({ ...review, rows: [
      duplicate, { rowId: 'r3', position: 3, skipped: false, issue: 'INVALID' },
    ] }).mockResolvedValue({ ...review, version: 2, issues: 1, ready: 2, rows: [duplicate] });
    await show(<Workspace {...p} />);
    const file = new File(['synthetic'], 'roster.csv', { type: 'text/csv' });
    const csv = 'employeeNumber,name,workEmail\n1,Test,one@headrun.com\n1,Test,two@example.invalid\n3,,';
    const text = vi.fn().mockResolvedValueOnce(csv.replace('headrun.com', 'headrun.com.other')).mockResolvedValue(csv);
    Object.defineProperty(file, 'text', { value: text });
    const get = FormData.prototype.get;
    const upload = vi.spyOn(FormData.prototype, 'get').mockImplementation(function(this: FormData, name) {
      return name === 'file' ? file : get.call(this, name);
    });
    try {
      const form = box.querySelector('input[type=file]')!.closest('form')!;
      const submit = () => act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
      await submit();
      expect(box.textContent).toContain('Check row 1.');
      expect(imported).not.toHaveBeenCalled();
      await submit();
      expect(imported).toHaveBeenCalledTimes(1);
      expect(imported.mock.calls[0][0].input.source).toEqual(sheet(csv));
    } finally {
      upload.mockRestore();
    }
    expect(box.textContent).toContain('Duplicate details');
    expect(box.textContent).toContain('Check required fields');
    expect(box.textContent).not.toContain('one@headrun.com');
    await click('Correct row 3');
    await value('input[name=person]', 'Sample');
    await value('input[name=number]', 'S-3');
    await value('input[name=address]', 'sample@sub.headrun.com');
    await click('Save correction');
    expect(corrected).not.toHaveBeenCalled();
    await value('input[name=address]', 'sample@headrun.com');
    await click('Save correction');
    expect(corrected).toHaveBeenCalledTimes(1);
    expect(box.textContent).toContain('2 ready. 1 issue remaining.');
  });

  it('selects the approved beneficiary and vehicle while preserving distinct employment IDs', async () => {
    const p = configured();
    const issue = vi.spyOn(p.actions, 'issueVoucher').mockImplementation(async ({ input: { issuanceId, ...offer } }) =>
      ({ ...offer, voucherId: issuanceId, version: 1 }));
    const fixed = { level: 'B1', id: 'fixed-one', pool: 'FIXED', occupied: false, version: 1 } as const;
    p.additional.listParkingBays.mockResolvedValue({ bays: [fixed] });
    p.additional.assignParkingBay.mockImplementation(async ({ input }) => ({
      id: input.id, fixedVehicleId: input.fixedVehicleId, version: input.expectedVersion + 1,
    }));
    await show(<Workspace {...p} />);
    await walk('settings');
    await value('select:has(option[value=person-3])', 'person-3');
    await click('Issue voucher');
    expect(issue.mock.calls[0][0].input).toMatchObject({ issuanceId: 'person-3-lunch', beneficiaryId: 'person-3' });
    await click('View bay availability');
    await value('select:has(option[value=fixed-one])', 'fixed-one');
    await value('select[name=vehicle]', 'car-3');
    await click('Assign fixed bay');
    expect(p.additional.assignParkingBay.mock.calls[0][0].input.fixedVehicleId).toBe('car-3');
    await walk('departures');
    const third = box.querySelectorAll<HTMLInputElement>('input[type=checkbox]')[3];
    vi.spyOn(p.actions, 'offboardEmployee').mockResolvedValue({
      ...operations.offboardEmployee.output.parse(operations.offboardEmployee.example.output), employmentId: 'employment-3',
    });
    await act(async () => third.click());
    await click('Review departures (1)');
    await click('Confirm 1 departure');
    expect(p.roster.refresh).toHaveBeenCalledTimes(1);
    await walk('settings');
    await value('select:has(option[value=fixed-one])', 'fixed-one');
    expect(box.querySelector('option[value=person-3]')).toBeNull();
    expect(box.querySelector('option[value=car-3]')).toBeNull();
    expect(box.querySelector('option[value=car-4]')).not.toBeNull();
  });
});
