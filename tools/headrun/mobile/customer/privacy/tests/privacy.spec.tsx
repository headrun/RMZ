import { afterEach, expect, test } from '@jest/globals';
import { createApiClient, type ApiRequest } from '@rmz/api-clients';
import { operations, type OperationName, type Output } from '@rmz/contracts';
import { openEmployee, type Employee, type Pending } from '@rmz/employee-journeys';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Privacy, PrivacySession, PrivacyWelcome } from '../index';
import type { Notice } from '../choices';

const employees: Employee[] = [];
const allowed: OperationName[] = [
  'getIdentitySession', 'getConsentChoices', 'setConsentChoice', 'requestIdentityPrivacy', 'getIdentityPrivacy',
  'getIdentityOperation', 'getNotificationPreferences', 'updateNotificationPreferences', 'getNotificationOperation',
];
const conflict = Symbol('conflict');
const forbidden = Symbol('forbidden');
const current: Notice = {
  purposeId: 'indoor-location', title: 'Indoor location', noticeVersion: 3, decision: 'UNANSWERED',
  version: 2, text: 'Guide you between buildings.',
};
const receipt = operations.requestIdentityPrivacy.example.output;
const recordedAt = '2026-12-16T09:00:00Z';
type Reply = (path: string, request: ApiRequest) => unknown;

// Only the HTTP transport and protected journal are synthetic. Run the same
// employee SDK, command validation and scoped TanStack client as the pilot.
async function account(reply: Reply, principal = 'test-employee') {
  const base = operations.getIdentitySession.example.output;
  const grant = { ...base.grants[0], resourceId: 'employment-headrun', startsAt: new Date(Date.now() - 1000).toISOString() };
  const session = { ...base, uid: principal, sessionId: 'session-' + principal, grants: [grant],
    expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
  const authority = {
    principal, tenant: 'headrun', campus: 'headrun-pilot', resource: grant.resourceId, role: 'employee',
    sessionId: session.sessionId, grantId: grant.grantId, grantVersion: grant.version,
    permissions: allowed.map(op => operations[op].permission),
  };
  const requests: ApiRequest[] = [];
  const journal = new Map<string, Pending>();
  let sequence = 0;
  const newId = () => 'pilot-privacy-reference-' + ++sequence;
  const api = createApiClient({
    authority, correlationId: newId,
    async transport(request) {
      const path = request.path.split('?')[0].slice('/api/v1'.length);
      requests.push(request);
      const body = path === '/auth/session' ? session : await reply(path, request);
      const correlationId = request.headers['x-correlation-id'];
      const headers = { 'x-correlation-id': correlationId };
      if (body === conflict) return { status: 409, headers, body: {
        code: 'VERSION_CONFLICT', message: 'Stale notice', retry: 'NEVER', correlationId,
      } };
      if (body === forbidden) return { status: 403, headers };
      return { status: 200, headers, body };
    },
  });
  const employee = await openEmployee({
    identity: { authority, api }, newId, onLock: async () => {}, staffedHelp: 'Pilot desk',
    journal: {
      ttlMs: 3_600_000,
      async reserve(ref) {
        if (journal.size) return false;
        journal.set(ref.operationId, ref);
        return true;
      },
      async settle(ref) { journal.delete(ref.operationId); },
    },
  });
  employees.push(employee);
  const posts = () => requests.filter(req => req.method === 'POST');
  return { employee, journal, requests, posts };
}

afterEach(async () => {
  await cleanup();
  await Promise.all(employees.splice(0).map(employee => employee.close()));
});

function panel(employee: Employee, recordId?: string) {
  return (
    <PrivacySession employee={employee}>
      <Privacy employee={employee} open={() => {}} recordId={recordId} />
    </PrivacySession>
  );
}

async function press(name: string | RegExp, role: 'button' | 'switch' = 'button') {
  await fireEvent.press(await screen.findByRole(role, { name }));
}

test('02 shows an optional first-login prompt for a revised unanswered notice on a later page', async () => {
  const { employee, posts } = await account((path, req) => req.path.includes('cursor=second') ? { choices: [current] } :
    { choices: [{ ...current, title: 'Another use', purposeId: 'other', decision: 'ACCEPTED' }], nextCursor: 'second' });
  const pages: string[] = [];
  await render(<PrivacyWelcome employee={employee} open={page => pages.push(page)} />);
  await press('Review privacy choices');
  expect(pages).toEqual(['privacy']);
  expect(posts()).toHaveLength(0);
});

test('02 leaves the choice unselected, posts both current versions and refreshes the saved decision', async () => {
  let notice = current;
  const { employee, posts, journal, requests } = await account((path, req) => {
    if (path === '/consents') return { choices: [notice] };
    const { decision, noticeVersion, expectedVersion } = JSON.parse(req.body!);
    const next = { decision, purposeId: current.purposeId, noticeVersion, recordedAt, version: expectedVersion + 1 };
    notice = { ...notice, ...next };
    return next;
  });
  await render(panel(employee));
  await press('Indoor location, No choice yet · Notice 3');
  expect(screen.getByText(current.text)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy();
  expect(posts()).toHaveLength(0);
  await press('Decline');
  await screen.findByText('Declined');
  await press('Back to choices');
  await press('Indoor location, Declined · Notice 3');
  await press('Accept');
  await screen.findByText('Accepted');
  expect(posts().map(req => JSON.parse(req.body!))).toEqual([
    { decision: 'DECLINED', noticeVersion: 3, expectedVersion: 2 },
    { decision: 'ACCEPTED', noticeVersion: 3, expectedVersion: 3 },
  ]);
  expect(posts().every(req => req.path.endsWith('/consents/indoor-location'))).toBe(true);
  expect(requests.every(req => req.headers['x-tenant-id'] === 'headrun' &&
    req.headers['x-campus-id'] === 'headrun-pilot')).toBe(true);
  expect(journal.size).toBe(0);
  await screen.rerender(<PrivacyWelcome employee={employee} open={() => {}} />);
  expect(screen.queryByText('Review privacy choices')).toBeNull();
});

test('25 keeps consent on cancel and submits one versioned withdrawal only after confirmation', async () => {
  const { employee, posts } = await account(path => path === '/consents' ?
    { choices: [{ ...current, decision: 'ACCEPTED', recordedAt }] } :
    { purposeId: current.purposeId, noticeVersion: 3, decision: 'WITHDRAWN', recordedAt, version: 3 });
  await render(panel(employee));
  await press(/Indoor location, Accepted/);
  await press('Withdraw consent');
  await press('Keep current choice');
  expect(posts()).toHaveLength(0);
  await press('Withdraw consent');
  await press('Confirm withdrawal');
  await screen.findByText('Withdrawn');
  expect(posts().map(req => JSON.parse(req.body!))).toEqual([
    { decision: 'WITHDRAWN', expectedVersion: 2, noticeVersion: 3 },
  ]);
  expect(screen.queryByRole('button', { name: 'Confirm withdrawal' })).toBeNull();
});

test('25 stale notice refuses a second command until the employee reads the new version', async () => {
  let latest = current;
  const { employee, posts, journal } = await account(path => {
    if (path === '/consents') return { choices: [latest] };
    latest = { ...current, noticeVersion: 4, text: 'Updated purpose' };
    return conflict;
  });
  await render(panel(employee));
  await press(/Indoor location/);
  await press('Accept');
  await screen.findByText(/This has changed/);
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
  await press('Back to choices');
  await press(/Indoor location, No choice yet · Notice 4/);
  expect(screen.getByText('Updated purpose')).toBeTruthy();
  expect(posts()).toHaveLength(1);
  expect(journal.size).toBe(0);
});

test('24 access and erasure require a deliberate submit, show receipts, and reload current status by scoped ID', async () => {
  const { employee, posts, requests } = await account((path, req) => {
    if (path === '/consents') return { choices: [] };
    if (req.method === 'POST') return JSON.parse(req.body!).request.kind === 'ACCESS' ? receipt :
      { ...receipt, requestId: 'privacy-b' };
    return operations.getIdentityPrivacy.example.output;
  });
  await render(panel(employee));
  await press('Request deletion');
  await press('Cancel');
  expect(posts()).toHaveLength(0);
  await press('Request my data');
  await press('Submit access request');
  await screen.findByText(receipt.requestId);
  expect(screen.getByText('Requested')).toBeTruthy();
  expect(screen.getByText(/2 service acknowledgements pending/)).toBeTruthy();
  await press('Refresh status');
  await screen.findByText('Completed');
  await press('Back to privacy');
  await press('Data access, Reference privacy-a');
  await screen.findByText('Completed');
  expect(requests.filter(req => req.path.endsWith('/privacy/requests/privacy-a'))).toHaveLength(2);
  await press('Back to privacy');
  await press('Request deletion');
  await press('Submit deletion request');
  await screen.findByText('privacy-b');
  expect(posts().map(req => JSON.parse(req.body!))).toEqual([
    { request: { kind: 'ACCESS' } }, { request: { kind: 'ERASURE' } },
  ]);
});

test('24 keyboard lookup validates before sending and rejects mismatched or denied receipts', async () => {
  const { employee, requests } = await account(path => {
    if (path === '/consents') return { choices: [] };
    if (path.endsWith('/denied')) return forbidden;
    return receipt;
  });
  await render(panel(employee));
  await press('Check a request');
  const field = () => screen.getByLabelText('Request reference');
  await fireEvent.changeText(field(), '../wrong');
  await fireEvent(field(), 'submitEditing');
  expect(screen.getByText('Enter a valid request reference.')).toBeTruthy();
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(requests.some(req => req.path.includes('/privacy/requests'))).toBe(false);
  for (const value of ['denied', 'mismatched']) {
    await fireEvent.changeText(field(), value);
    await fireEvent(field(), 'submitEditing');
    await screen.findByText(/unavailable for your campus access/);
    expect(screen.queryByText(receipt.requestId)).toBeNull();
    await press('Check another reference');
  }
  await fireEvent.changeText(field(), ' privacy-a ');
  await press('Check status');
  await screen.findByText('Requested');
});

test('24 recovers a dropped reply using the original operation and status GETs without submitting again', async () => {
  let committed = false;
  const { employee, posts, journal, requests } = await account((path, req) => {
    if (path === '/consents') return { choices: [] };
    if (req.method === 'POST') throw new Error('lost response');
    if (path.includes('/identity/operations/')) return {
      operationId: path.split('/').at(-1), state: committed ? 'COMMITTED' : 'MISSING',
      ...(committed && { resultRef: receipt.requestId }), version: 1,
    };
    return receipt;
  });
  await render(panel(employee));
  await press('Request my data');
  await press('Submit access request');
  await screen.findByText(/Confirmation is pending/);
  expect(screen.queryByText('Submit access request')).toBeNull();
  expect(journal.size).toBe(1);
  const id = posts()[0].headers['idempotency-key'];
  expect(journal.get(id)?.operation).toBe('requestIdentityPrivacy');
  await press('Check submission');
  await screen.findByText(/Still unconfirmed/);
  expect(journal.size).toBe(1);
  committed = true;
  await press('Check again');
  await screen.findByText(receipt.requestId);
  expect(requests.filter(req => req.path.endsWith('/identity/operations/' + id))).toHaveLength(2);
  expect(journal.size).toBe(0);
  expect(posts()).toHaveLength(1);
  await press('Back to privacy');
  await press('Data access, Reference privacy-a');
  await screen.findByText('Requested');
  expect(posts()).toHaveLength(1);
});

test('24 sign-out removes unsaved input and fences a late receipt across a different employee login', async () => {
  let resolve!: (receipt: unknown) => void;
  const delayed = new Promise(complete => { resolve = complete; });
  const original = await account(path => path === '/consents' ? { choices: [current] } : delayed);
  const next = await account(() => ({ choices: [] }), 'next-employee');
  await render(panel(original.employee));
  await press('Request my data');
  await press('Submit access request');
  await waitFor(() => expect(original.posts()).toHaveLength(1));
  expect(screen.queryByText('Submit access request')).toBeNull();
  await act(async () => { await original.employee.close(); });
  expect(screen.queryByText('Request my data')).toBeNull();
  await screen.rerender(panel(next.employee));
  await act(async () => { resolve(receipt); });
  expect(screen.queryByText(receipt.requestId)).toBeNull();
  expect(screen.queryByText('Requested this session')).toBeNull();
  expect(original.journal.size).toBe(1);
  await press('Check a request');
  await fireEvent.changeText(screen.getByLabelText('Request reference'), 'private-draft');
  await act(async () => { await next.employee.close(); });
  expect(screen.queryByDisplayValue('private-draft')).toBeNull();
});

const preferences: Output<'getNotificationPreferences'> = {
  version: 7,
  settings: [
    { topic: 'ORDERS', channel: 'IN_APP', enabled: true, locked: false },
    { topic: 'ORDERS', channel: 'EMAIL', enabled: false, locked: false },
    { topic: 'ORDERS', channel: 'PUSH', enabled: false, locked: false },
    { topic: 'VISITS', channel: 'SMS', enabled: false, locked: false },
    { topic: 'COMMUNITY', channel: 'WHATSAPP', enabled: true, locked: false },
    { topic: 'SECURITY', channel: 'IN_APP', enabled: true, locked: true },
    { topic: 'SAFETY', channel: 'IN_APP', enabled: true, locked: true },
  ],
};
const updated = { version: 8, settings: preferences.settings.map(setting =>
  setting.channel === 'EMAIL' ? { ...setting, enabled: true } : setting) };

test('24 deep-linked alert settings submit only dirty channels, with locked topics and current revision', async () => {
  let status = preferences;
  const { employee, posts, journal } = await account((path, req) => {
    if (req.method === 'POST') status = updated;
    return status;
  });
  await render(panel(employee, 'notifications'));
  await press('Safety, Required');
  const locked = await screen.findByRole('switch', { name: 'Safety, In app', checked: true, disabled: true });
  await fireEvent.press(locked);
  expect(screen.queryByText('Save changes')).toBeNull();
  await press('All topics');
  await press('Order updates, In app');
  await screen.findByRole('switch', { name: 'Order updates, Email', checked: false });
  expect(screen.getByRole('button', { name: 'Save changes', disabled: true })).toBeTruthy();
  await press('Order updates, Email', 'switch');
  await press('Order updates, Push notifications', 'switch');
  await press('Order updates, Push notifications', 'switch');
  expect(posts()).toHaveLength(0);
  await press('Save changes');
  await screen.findByText('Alert settings saved');
  expect(posts().map(req => JSON.parse(req.body!))).toEqual([{
    expectedVersion: 7, changes: [{ topic: 'ORDERS', channel: 'EMAIL', enabled: true }],
  }]);
  expect(journal.size).toBe(0);
  await press('All topics');
  await screen.findByRole('button', { name: 'Order updates, In app, Email' });
});

test('24 refreshed settings reject a stale revision and drop the unsaved selection', async () => {
  let status = preferences;
  const { employee, posts } = await account(path => path === '/consents' ? { choices: [] } : status);
  await render(panel(employee));
  await press('Alert settings');
  await press('Order updates, In app');
  await press('Order updates, Email', 'switch');
  status = { ...preferences, version: 9 };
  await press('Save changes');
  await screen.findByText(/This has changed/);
  expect(screen.queryByText('Alert settings saved')).toBeNull();
  expect(screen.queryByText('Save changes')).toBeNull();
  await press('Reload settings');
  await screen.findByRole('switch', { name: 'Order updates, Email', checked: false });
  expect(posts()).toHaveLength(0);
});

test('24 lost settings acknowledgement can be resolved by original ID and fresh preferences only', async () => {
  let status = preferences;
  const { employee, journal, posts, requests } = await account((path, req) => {
    if (req.method === 'POST') {
      status = updated;
      throw new Error('lost response');
    }
    if (path.includes('/notifications/operations/')) return {
      outcome: { id: path.split('/').at(-1), status: 'COMMITTED', version: 8 },
    };
    return status;
  });
  await render(panel(employee, 'notifications'));
  await press(/Order updates/);
  await press('Order updates, Email', 'switch');
  await press('Save changes');
  await screen.findByText(/Confirmation is pending/);
  expect(journal.size).toBe(1);
  await press('Check submission');
  await screen.findByText(/Change recorded/);
  expect(requests.some(req => req.path.includes('/notifications/operations/' + posts()[0].headers['idempotency-key']))).toBe(true);
  expect(journal.size).toBe(0);
  await press('Reload settings');
  await screen.findByRole('switch', { name: 'Order updates, Email', checked: true });
  expect(posts()).toHaveLength(1);
});

test('25 lookup re-reads consent after a lost withdrawal without writing a second choice', async () => {
  let accepted = true;
  const { employee, journal, posts } = await account((path, req) => {
    if (req.method === 'POST') {
      accepted = false;
      throw new Error('lost response');
    }
    if (path.includes('/identity/operations/')) return {
      operationId: path.split('/').at(-1), resultRef: current.purposeId, state: 'COMMITTED', version: 3,
    };
    return { choices: [{ ...current, recordedAt, decision: accepted ? 'ACCEPTED' : 'WITHDRAWN', version: accepted ? 2 : 3 }] };
  });
  await render(panel(employee));
  await press(/Indoor location, Accepted/);
  await press('Withdraw consent');
  await press('Confirm withdrawal');
  await press('Check submission');
  await screen.findByText(/Choice found/);
  await press('Back to choices');
  await screen.findByRole('button', { name: /Indoor location, Withdrawn/ });
  expect(posts()).toHaveLength(1);
  expect(journal.size).toBe(0);
});

test('24 scoped receipt history survives closing the panel but never follows a different employee', async () => {
  const first = await account(path => path === '/consents' ? { choices: [] } : receipt);
  const second = await account(() => ({ choices: [] }), 'second-employee');
  await render(panel(first.employee));
  await press('Request my data');
  await press('Submit access request');
  await screen.findByText(receipt.requestId);
  await screen.rerender(<PrivacySession employee={first.employee}>{null}</PrivacySession>);
  await screen.rerender(panel(first.employee));
  await screen.findByText('Requested this session');
  await screen.rerender(panel(second.employee));
  await screen.findByText('No optional uses are listed for this campus.');
  expect(screen.queryByText('Requested this session')).toBeNull();
  expect(screen.queryByText(/privacy-a/)).toBeNull();
});

test('25 refuses cyclic notice pages, allows refresh, and preserves the pilot privacy explanation', async () => {
  let loop = true;
  const { employee } = await account(() => loop ? { choices: [], nextCursor: 'loop' } : { choices: [current] });
  const open: string[] = [];
  await render(<Privacy employee={employee} open={page => open.push(page)} />);
  await screen.findByText(/service is temporarily unavailable/);
  loop = false;
  await press('Try again');
  await screen.findByText('Indoor location');
  await press('Your pilot data');
  expect(screen.getByText(/keeps encrypted references/)).toBeTruthy();
  await press('Access history');
  expect(open).toEqual(['history']);
});

test('25 shell back cancels withdrawal before exiting the review, with no mutation on either step', async () => {
  const { employee, posts } = await account(() => ({ choices: [{ ...current, decision: 'ACCEPTED', recordedAt }] }));
  let step: { title: string; back: () => void } | undefined;
  await render(<Privacy employee={employee} open={() => {}} onPage={(title, back) => {
    step = { title, back };
    return () => { step = undefined; };
  }} />);
  await press(/Indoor location, Accepted/);
  await press('Withdraw consent');
  expect(step?.title).toBe('Withdraw consent');
  await act(async () => { step?.back(); });
  expect(step?.title).toBe('Review consent');
  expect(screen.queryByRole('button', { name: 'Confirm withdrawal' })).toBeNull();
  await act(async () => { step?.back(); });
  await screen.findByRole('button', { name: /Indoor location, Accepted/ });
  expect(step).toBeUndefined();
  expect(posts()).toHaveLength(0);
});

test('02 a failed check keeps a path to privacy and ambiguous purposes never become actionable', async () => {
  let available = false;
  const { employee, posts } = await account(() => available ? { choices: [current, current] } : forbidden);
  await render(<PrivacyWelcome employee={employee} open={() => {}} />);
  await screen.findByRole('button', { name: 'Review privacy choices' });
  available = true;
  await screen.rerender(panel(employee));
  await screen.findByText(/service is temporarily unavailable/);
  expect(screen.queryByRole('button', { name: /Indoor location/ })).toBeNull();
  expect(posts()).toHaveLength(0);
});

test('24 the alert settings back action returns to the notification centre and discards unsaved changes', async () => {
  const { employee, posts } = await account(() => preferences);
  let back: (() => void) | undefined;
  let exited = false;
  await render(<Privacy employee={employee} open={() => {}} recordId="notifications"
    close={() => { exited = true; }} onPage={(_title, handler) => {
      back = handler;
      return () => { back = undefined; };
    }} />);
  await press('Order updates, In app');
  await press('Order updates, Email', 'switch');
  await act(async () => { back?.(); });
  expect(exited).toBe(false);
  await press('Order updates, In app');
  await screen.findByRole('switch', { name: 'Order updates, Email', checked: false });
  await act(async () => { back?.(); });
  await act(async () => { back?.(); });
  expect(exited).toBe(true);
  expect(posts()).toHaveLength(0);
});
