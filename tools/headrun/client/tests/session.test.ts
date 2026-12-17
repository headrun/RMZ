import assert from 'node:assert/strict';
import test from 'node:test';
import { operations, type Authority } from '@rmz/contracts';
import { openPilotSession } from '../index.ts';
import { parseContext, visitorRevision } from '../context.ts';
import { grants } from '../../runtime/grants.ts';
import { tenantContext } from '../../portals/tenant/assignment.ts';
import { activeVisit, checkedOut } from './visits.ts';

const portal = 'customer';
const expiresAtMs = Date.now() + 3_600_000;
const session = { portal, sessionId: 'synthetic-session', expiresAtMs, mfaVerified: true };
const authorities = grants(session).map(record => record.authority);
const actor = authorities[0];
const envelope = { ...session, expiresAt: new Date(expiresAtMs).toISOString(), authorities };
const context = (value: unknown = envelope) => Response.json(value, { headers: { 'x-csrf-token': 'synthetic-csrf' } });

test('pilot accepts only grant-bearing host contexts under the intended session and portal', () => {
  for (const portal of ['customer', 'security', 'parking-valet', 'delivery-runner', 'facilities',
    'front-office', 'tenant', 'partner', 'admin']) {
    const authorities = grants({ ...session, portal }).map(record => record.authority);
    assert.deepEqual(parseContext(portal, { ...envelope, portal, authorities }).authorities, authorities);
    assert.throws(() => parseContext(portal, { ...envelope, portal, authorities: [] }));
    if (portal === 'admin' || portal === 'tenant') {
      assert.throws(() => parseContext(portal, { ...envelope, portal, authorities, mfaVerified: false }));
    }
  }
  for (const invalid of [
    { portal: 'admin' }, { expiresAt: new Date(0).toISOString() }, { sessionId: 'new-session' },
    { authorities: [actor, actor] }, { authorities: [{ ...actor, campus: 'elsewhere' }] },
    { authorities: [{ ...actor, tenant: 'other' }] }, { authorities: [{ ...actor, role: 'guard' }] },
  ]) assert.throws(() => parseContext(portal, { ...envelope, ...invalid }));
  assert.throws(() => parseContext('../customer', envelope));
});

test('tenant assignments, visitor membership and tower claims stay under their original grants', () => {
  const [admin] = grants({ ...session, portal: 'tenant' });
  const tenant = tenantContext(admin.authority, admin);
  assert.ok(tenant);
  const verified = { ...envelope, portal: 'tenant', tenant, authorities: [admin.authority] };
  assert.deepEqual(parseContext('tenant', verified).tenantAssignment, tenant);
  assert.throws(() => parseContext('tenant', {
    ...verified, tenant: { ...tenant, assignment: { ...tenant.assignment, campus: 'other' } },
  }));
  const offer = { ...operations.issueVoucher.example.input, label: 'Lunch', recurrence: 'Once' };
  const offers = { ...tenant, assignment: { ...tenant.assignment, vouchers: [offer] } };
  assert.deepEqual(parseContext('tenant', { ...verified, tenant: offers }).tenantAssignment, offers);
  const scoped = activeVisit();
  const { visitor, authorities: [member, desk, payer] } = scoped;
  assert.deepEqual(parseContext('visitor', scoped).visitor, visitor);
  for (const invalid of [{ parentGrantId: 'other' }, { towerId: 'other' }, { sessionActive: false },
    { grantEndsAtMs: 1 }, { grantActive: false }, { version: 2 }, { parkingId: 'other' },
    { parkingPayer: { ...visitor.parkingPayer, parentGrantId: desk.grantId } },
    { parkingPayer: { ...visitor.parkingPayer, parkingVersion: 8 } }]) {
    assert.throws(() => parseContext('visitor', { ...scoped, visitor: { ...visitor, ...invalid } }));
  }
  for (const invalid of [[member, desk], [member, desk, { ...payer, permissions: member.permissions }],
    [member, desk, payer, { ...member, grantId: 'unknown' }]]) {
    assert.throws(() => parseContext('visitor', { ...scoped, authorities: invalid }));
  }
});

test('after checkout only the verified open services and claim tower remain usable', () => {
  const closed = checkedOut();
  const { outstandingVisitor, authorities } = closed;
  assert.deepEqual(parseContext('visitor', closed).outstandingVisitor, outstandingVisitor);
  const [order, claim, ...others] = outstandingVisitor;
  for (const invalid of [
    { visitor: activeVisit().visitor }, { outstandingVisitor: [] }, { outstandingVisitor: undefined },
    { authorities: [...authorities, activeVisit().authorities[0]] },
    { authorities: authorities.map(a => ({ ...a, permissions: [...a.permissions, operations.issueCampusCredential.permission] })) },
    { outstandingVisitor: [{ ...order, sessionActive: false }, claim, ...others] },
    { outstandingVisitor: [{ ...order, grantEndsAtMs: 1 }, claim, ...others] },
    { outstandingVisitor: [{ ...order, resourceId: 'different' }, claim, ...others] },
    { outstandingVisitor: [order, { ...claim, towerGrantId: undefined }, ...others] },
    { outstandingVisitor: [order, { ...claim, invitationId: 'other' }, ...others] },
    { outstandingVisitor: [order, { ...claim, grantId: order.grantId }, ...others] },
  ]) assert.throws(() => parseContext('visitor', { ...closed, ...invalid }));
});

test('active guest acknowledgements survive display changes, but checkout retires every old API', async t => {
  const login = activeVisit('test-guest', 2);
  let current: unknown = login;
  t.mock.method(globalThis, 'fetch', async () => context(current));
  const client = await openPilotSession('visitor');
  t.after(client.close);
  const apis = client.authorities.map(actor => client.createClient(actor));
  current = { ...login, visitor: { ...login.visitor, orderIds: ['new-order'], claimId: 'new-claim' } };
  assert.equal(await client.revalidate(), true);
  current = checkedOut();
  assert.equal(await client.revalidate(), false);
  assert.equal(client.signal.reason, visitorRevision);
  for (const [i, api] of apis.entries()) assert.ok(!api.matches(login.authorities[i]));
  const next = await openPilotSession('visitor', undefined, login.sessionId);
  t.after(next.close);
  assert.throws(() => next.createClient(login.authorities[0]));
  current = activeVisit('other-login');
  assert.equal(await next.revalidate(), false);
  assert.notEqual(next.signal.reason, visitorRevision);
  await assert.rejects(openPilotSession('visitor', undefined, login.sessionId), { code: 'UNAUTHENTICATED' });
});

test('the first expired outstanding service retires its session even without another read', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const closed = checkedOut();
  closed.outstandingVisitor[2].grantEndsAtMs = Date.now() + 500;
  t.mock.method(globalThis, 'fetch', async () => context(closed));
  const client = await openPilotSession('visitor');
  t.mock.timers.tick(500);
  assert.ok(client.signal.aborted);
  assert.equal(client.signal.reason, visitorRevision);
});

test('operational grants for different operators need a new session even after closing the first API', async t => {
  for (const [portal, role] of [
    ['parking-valet', 'valet'], ['delivery-runner', 'runner'], ['front-office', 'reception'],
  ] as const) {
    const active = grants({ ...session, portal }).find(grant => grant.authority.role === role)!.authority;
    const secondary = { ...active, grantId: active.grantId + '-b', principal: active.principal + '-b',
      shiftId: active.shiftId + '-b' };
    const login = { ...envelope, portal, authorities: [active, secondary] };
    const fetch = t.mock.method(globalThis, 'fetch', async () => context(login));
    const client = await openPilotSession(portal);
    client.createClient(active).close();
    assert.throws(() => client.createClient(secondary), { code: 'FORBIDDEN' });
    client.close();
    fetch.mock.restore();
    const renewed = { ...secondary, sessionId: 'new-session' };
    const nextFetch = t.mock.method(globalThis, 'fetch', async () =>
      context({ ...login, sessionId: renewed.sessionId, authorities: [renewed] }));
    const next = await openPilotSession(portal);
    assert.ok(next.createClient(renewed).matches(renewed));
    assert.throws(() => next.createClient(active), { code: 'FORBIDDEN' });
    next.close();
    nextFetch.mock.restore();
  }
});

test('expiry aborts every remaining client even without a follow-up request', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.mock.method(globalThis, 'fetch', async () => context({ ...envelope, expiresAt: new Date(Date.now() + 500).toISOString() }));
  const session = await openPilotSession(portal);
  const client = session.createClient(actor);
  assert.ok(client.matches(actor));
  t.mock.timers.tick(500);
  assert.ok(session.signal.aborted);
  assert.ok(!client.matches(actor));
  assert.throws(() => session.createClient(actor));
});

test('the SDK binds each request to one immutable session and grant, fences sibling clients on 401', async t => {
  const calls: RequestInit[] = [];
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === '/_pilot/customer/context') return context();
    assert.equal(path, '/_pilot/customer/api/v1/auth/session');
    calls.push(init);
    return Response.json(operations.getIdentitySession.example.output, {
      headers: { 'x-correlation-id': new Headers(init.headers).get('x-correlation-id')! }, status,
    });
  });
  const client = await openPilotSession(portal);
  t.after(client.close);
  assert.ok(Object.isFrozen(client.authorities[0].permissions));
  const first = client.createClient(structuredClone(actor));
  const second = client.createClient(authorities[1]);
  const invalid: Partial<Authority>[] = [
    { principal: 'other' }, { tenant: 'other' }, { campus: 'other' }, { role: 'guard' }, { resource: 'other' },
    { shiftId: 'shift' }, { grantId: 'other' }, { grantVersion: 2 }, { sessionId: 'other' }, { permissions: [] },
  ];
  for (const change of invalid) assert.throws(() => client.createClient({ ...actor, ...change }));
  await first.call('getIdentitySession', {});
  const [request] = calls;
  assert.equal(request.mode, 'same-origin');
  assert.equal(request.credentials, 'same-origin');
  assert.equal(request.redirect, 'error');
  assert.equal(request.cache, 'no-store');
  const headers = new Headers(request.headers);
  assert.equal(headers.get('x-rmz-grant-id'), actor.grantId);
  assert.equal(headers.get('x-rmz-session-id'), session.sessionId);
  assert.equal(headers.get('authorization'), null);
  assert.equal(headers.get('x-csrf-token'), null);
  status = 401;
  await assert.rejects(first.call('getIdentitySession', {}), { code: 'UNAUTHENTICATED' });
  assert.ok(client.signal.aborted);
  assert.ok(!second.matches(authorities[1]));
  await assert.rejects(second.call('listServiceRequests', { openOnly: true }), { code: 'UNAUTHENTICATED' });
  assert.equal(calls.length, 2);
});

test('late command responses after retirement are unconfirmed, never replayed', async t => {
  let send!: (value: Response) => void;
  let started!: (value: Headers) => void;
  const reply = new Promise<Response>(resolve => { send = resolve; });
  const start = new Promise<Headers>(resolve => { started = resolve; });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === '/_pilot/customer/context') return context();
    calls++;
    started(new Headers(init.headers));
    return reply;
  });
  const client = await openPilotSession(portal);
  const api = client.createClient(authorities[1]);
  const key = crypto.randomUUID();
  const command = api.call('createServiceRequest', operations.createServiceRequest.example.input, { idempotencyKey: key });
  const headers = await start;
  assert.equal(headers.get('x-csrf-token'), 'synthetic-csrf');
  assert.equal(headers.get('idempotency-key'), key);
  client.close();
  send(Response.json(operations.createServiceRequest.example.output, {
    headers: { 'x-correlation-id': headers.get('x-correlation-id')! },
  }));
  await assert.rejects(command, { code: 'UNKNOWN_OUTCOME' });
  assert.equal(calls, 1);
});

test('revalidation rejects changed grants, ignores cancelled checks and fails closed offline', async t => {
  let offline = false;
  let current = envelope;
  t.mock.method(globalThis, 'fetch', async () => {
    if (offline) throw new Error('Disconnected');
    return context(current);
  });
  const client = await openPilotSession(portal);
  assert.equal(await client.revalidate(AbortSignal.abort()), false);
  assert.equal(await client.revalidate(), true);
  current = { ...envelope, authorities: [{ ...actor, grantVersion: 2 }] };
  assert.equal(await client.revalidate(), false);
  assert.ok(client.signal.aborted);
  const next = await openPilotSession(portal);
  offline = true;
  assert.equal(await next.revalidate(), false);
  assert.ok(next.signal.aborted);
});

test('a missing token or malformed envelope is never usable, even for reads', async t => {
  const values = [Response.json(envelope), context(undefined), context({}), Response.redirect('https://example.invalid')];
  t.mock.method(globalThis, 'fetch', async () => values.shift());
  await assert.rejects(openPilotSession(portal));
  const client = await openPilotSession(portal);
  assert.equal(await client.revalidate(), false);
  await assert.rejects(openPilotSession(portal));
});

function employer() {
  const scope = { ...session, portal: 'tenant' };
  const records = grants(scope);
  const admin = records.find(row => row.authority.resource === 'headrun')!;
  const tenant = tenantContext(admin.authority, admin);
  assert.ok(tenant);
  return { ...envelope, ...scope, authorities: records.map(row => row.authority), tenant };
}

const freshCode = () => ({ ...operations.issueLoginCode.example.output, expiresAt: new Date(Date.now() + 60_000).toISOString() });
const challenge = () => ({ operationId: crypto.randomUUID(), totp: '01234567' });

test('only a verified tenant employer can request one code, outside ordinary grants and credential caches', async t => {
  const login = employer();
  let surface: unknown = envelope;
  const code = freshCode();
  const input = challenge();
  const requests: RequestInit[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path.endsWith('/context')) return context(surface);
    assert.equal(path, '/_auth/tenant/employer-code');
    requests.push(init);
    return Response.json(code);
  });
  const employee = await openPilotSession('customer');
  assert.equal(employee.issueEmployerCode, undefined);
  employee.close();
  for (const scoped of [{ ...login, tenant: undefined },
    { ...login, authorities: login.authorities.map(a => ({ ...a, principal: 'other' })) },
    { ...login, authorities: login.authorities.map(a => ({ ...a, permissions: [] })) }]) {
    surface = scoped;
    const restricted = await openPilotSession('tenant');
    assert.equal(restricted.issueEmployerCode, undefined);
    restricted.close();
  }
  surface = login;
  const client = await openPilotSession('tenant');
  t.after(client.close);
  assert.ok(!client.authorities.some(a => a.permissions.includes(operations.issueLoginCode.permission)));
  await assert.rejects(client.createClient(client.authorities[0]).call('issueLoginCode',
    operations.issueLoginCode.example.input, { idempotencyKey: crypto.randomUUID() }), { code: 'FORBIDDEN' });
  const issue = client.issueEmployerCode!;
  const { signal } = new AbortController();
  for (const invalid of [{ ...input, totp: '0123' }, { ...input, operationId: 'untrusted' }, { ...input, employee: 'other' }]) {
    await assert.rejects(issue(invalid, signal), { code: 'INVALID_INPUT' });
  }
  await assert.rejects(issue(input, AbortSignal.abort()), { code: 'UNAUTHENTICATED' });
  assert.equal(requests.length, 0);
  assert.deepEqual(await issue(input, signal), code);
  await assert.rejects(issue(input, signal), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(requests.length, 1);
  const [sent] = requests;
  assert.equal(sent.method, 'POST');
  assert.equal(sent.body, JSON.stringify(input));
  assert.deepEqual(Object.fromEntries(new Headers(sent.headers)), {
    'content-type': 'application/json', 'x-rmz-session-id': login.sessionId, 'x-csrf-token': 'synthetic-csrf',
  });
  assert.equal(sent.mode, 'same-origin');
  assert.equal(sent.credentials, 'same-origin');
  assert.equal(sent.cache, 'no-store');
  assert.equal(sent.referrerPolicy, 'no-referrer');
  assert.equal(sent.redirect, 'error');
  for (const value of [input.totp, input.operationId, code.code, 'synthetic-csrf']) {
    assert.ok(!JSON.stringify(client).includes(value));
  }
});

test('one-time code issuance masks transport details, never retries and retires sibling clients on 401', async t => {
  const login = employer();
  let reply: Response | Error;
  let sent = 0;
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path.endsWith('/context')) return context(login);
    sent++;
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const client = await openPilotSession('tenant');
  t.after(client.close);
  const sibling = client.createClient(client.authorities[0]);
  const issue = client.issueEmployerCode!;
  const { signal } = new AbortController();
  const cases = [
    [new Error('private transport detail'), 'UNKNOWN_OUTCOME'],
    [Response.json({ ...freshCode(), extra: 'private' }), 'UNKNOWN_OUTCOME'],
    [Response.json({ ...freshCode(), expiresAt: new Date(1).toISOString() }), 'UNKNOWN_OUTCOME'],
    [Response.json({ message: 'private' }, { status: 503 }), 'UNKNOWN_OUTCOME'],
    [new Response(null, { status: 400 }), 'INVALID_INPUT'],
    [new Response(null, { status: 403 }), 'FORBIDDEN'],
    [new Response(null, { status: 429 }), 'RATE_LIMITED'],
    [new Response(null, { status: 401 }), 'UNAUTHENTICATED'],
  ] as const;
  for (const [response, code] of cases) {
    reply = response;
    const input = challenge();
    await assert.rejects(issue(input, signal), { code, correlationId: 'pilot' });
    if (code !== 'UNAUTHENTICATED') await assert.rejects(issue(input, signal), { code: 'IDEMPOTENCY_CONFLICT' });
  }
  assert.ok(client.signal.aborted);
  assert.ok(!sibling.matches(client.authorities[0]));
  await assert.rejects(issue(challenge(), signal), { code: 'UNAUTHENTICATED' });
  assert.equal(sent, cases.length);
});

test('concurrent and late employer-code replies cannot escape their original session or consumer', async t => {
  const login = employer();
  let reply!: (response: Response) => void;
  let inFlight!: AbortSignal;
  let sent = 0;
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path.endsWith('/context')) return context(login);
    sent++;
    inFlight = init.signal!;
    return new Promise<Response>(resolve => { reply = resolve; });
  });
  const client = await openPilotSession('tenant');
  t.after(client.close);
  const issue = client.issueEmployerCode!;
  for (const endSession of [false, true]) {
    const consumer = new AbortController();
    const input = challenge();
    const result = issue(input, consumer.signal);
    await assert.rejects(issue(challenge(), consumer.signal), { code: 'CONFLICT' });
    await assert.rejects(issue(input, consumer.signal), { code: 'IDEMPOTENCY_CONFLICT' });
    if (endSession) client.close();
    else consumer.abort();
    assert.ok(inFlight.aborted);
    reply(Response.json(freshCode()));
    await assert.rejects(result, { code: 'UNKNOWN_OUTCOME' });
  }
  assert.equal(sent, 2);
});

test('import review requests bind the full operation, session and grant and discard a changed case or session', async t => {
  const login = employer();
  const [tenant, parking] = login.authorities;
  const id = crypto.randomUUID();
  const caseId = crypto.randomUUID();
  const signal = new AbortController().signal;
  let owner: unknown = login;
  let response = { operation: 'importEmployees', id, caseId };
  let sent = 0;
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path.endsWith('/context')) return context(owner);
    assert.equal(path, '/_pilot/tenant/import-reviews');
    assert.equal(init.method, 'POST');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('x-rmz-session-id'), login.sessionId);
    assert.equal(headers.get('x-rmz-grant-id'), tenant.grantId);
    assert.equal(headers.get('x-csrf-token'), 'synthetic-csrf');
    assert.deepEqual(JSON.parse(String(init.body)), { operation: 'importEmployees', id });
    if (++sent === 4) owner = { ...login, sessionId: 'replacement' };
    return Response.json(response);
  });
  const client = await openPilotSession('tenant');
  t.after(client.close);
  assert(!client.listImportReviews && !client.acceptImportReview);
  const request = client.requestImportReview!;
  await assert.rejects(request(parking, id, signal), { code: 'FORBIDDEN' });
  await assert.rejects(request(tenant, id.slice(-8), signal));
  await assert.rejects(request({ ...tenant, principal: 'other' }, id, signal));
  assert.equal(sent, 0);
  assert.deepEqual(await request(tenant, id, signal), { caseId });
  response = { ...response, id: crypto.randomUUID() };
  await assert.rejects(request(tenant, id, signal), { code: 'UNAVAILABLE' });
  response = { ...response, id, caseId: crypto.randomUUID() };
  await assert.rejects(request(tenant, id, signal), { code: 'UNAVAILABLE' });
  response = { ...response, caseId };
  await assert.rejects(request(tenant, id, signal));
  assert.equal(sent, 4);
  assert(client.signal.aborted);
});
