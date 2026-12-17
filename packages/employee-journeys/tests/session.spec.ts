import { createApiClient, type ApiRequest } from '@rmz/api-clients';
import { operations, type Authority } from '@rmz/contracts';
import { InactiveSessionError } from '@rmz/query-hooks';
import { afterEach, expect, it, vi } from 'vitest';
import { employeeSignIn, PendingAction, type Pending } from '../src/index.ts';
import { actor, binding, fixtureTransport, identity, instant, provision } from './fixture.ts';

afterEach(() => { vi.useRealTimers(); });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it('W-01 moves from OTP to a fresh employee grant, consent and an expiring first-party pass', async () => {
  vi.useFakeTimers();
  const requests: ApiRequest[] = [];
  const bootstrap = { tenant: actor.tenant, campus: actor.campus };
  const login = employeeSignIn(createApiClient({ bootstrap, transport: fixtureTransport(req =>
    req.path.endsWith('/otp/request') ? operations.requestOtp.example.output :
      operations.verifySignIn.example.output, requests) }), actor.tenant, actor.campus);
  const { challengeId } = await login.requestOtp({ kind: 'INVITATION', invitationId: 'opaque-invitation' });
  const result = await login.verify({ kind: 'OTP', otp: '123456', challengeId });
  expect(result).toMatchObject({ state: 'SIGNED_IN', uid: actor.principal, sessionId: actor.sessionId });
  if (result.state !== 'SIGNED_IN') throw new Error('Expected a completed session');
  const mismatch = provision(vi.fn(), { signIn: { ...result, campus: 'campus-b' } });
  await expect(mismatch.start()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(mismatch.requests).toHaveLength(0);
  expect(mismatch.options.identity.api.matches(actor)).toBe(false);
  expect(requests.every(req => req.bootstrap && req.method === 'POST')).toBe(true);
  expect(requests.every(req => !req.path.includes('123456'))).toBe(true);
  const pass = { clear: vi.fn(), display: vi.fn(async () => {}) };
  let now = instant;
  const f = provision(req => {
    if (req.path.endsWith('/consents')) return operations.getConsentChoices.example.output;
    if (req.path.endsWith('/optional-updates')) return operations.setConsentChoice.example.output;
    if (req.path.endsWith('/credentials')) return operations.issueCampusCredential.example.output;
    throw new Error();
  }, { pass, now: () => now, signIn: result });
  const e = await f.start();
  expect(e.verificationLevel).toBe(2);
  expect((await e.privacy.choices()).choices[1].decision).toBe('UNANSWERED');
  expect((await e.privacy.choose(operations.setConsentChoice.example.input)).decision).toBe('WITHDRAWN');
  const opened = await e.access.showPass();
  expect(opened).not.toHaveProperty('presentationRef');
  expect(pass.display).toHaveBeenCalledOnce();
  now += 30000;
  await vi.advanceTimersByTimeAsync(30000);
  expect(pass.clear).toHaveBeenCalledOnce();
  await expect(e.access.showPass()).rejects.toMatchObject({ code: 'EXPIRED' });
  expect(pass.display).toHaveBeenCalledOnce();
  await e.close();
});
it('uses contact-free codes, leaves review without a session, and cannot consume the bootstrap again', async () => {
  const requests: ApiRequest[] = [];
  const api = createApiClient({ bootstrap: { tenant: actor.tenant, campus: actor.campus },
    transport: fixtureTransport(() => ({ result: { state: 'REVIEW', caseId: 'review' } }), requests) });
  const login = employeeSignIn(api, actor.tenant, actor.campus);
  const code = { kind: 'CODE', code: 'a'.repeat(43) } as const;
  await expect(login.verify(code)).resolves.toEqual({ state: 'REVIEW', caseId: 'review' });
  expect(JSON.parse(requests[0].body!)).toEqual({ proof: code });
  await expect(login.verify(code)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(requests).toHaveLength(1);
});
it.each(['principal', 'tenant', 'campus', 'role', 'sessionId', 'resource', 'grantId', 'grantVersion'] as const)(
  'rejects an independently changed %s before using a protected resource', async key => {
    const substituted: Authority = { ...actor, [key]: key === 'grantVersion' ? 2 : 'other' };
    const secondary = vi.fn();
    const f = provision(vi.fn(), { domains: { bookings: binding(secondary, substituted) } });
    await expect(f.start()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(secondary).not.toHaveBeenCalled();
    expect(f.onLock).toHaveBeenCalledOnce();
  });
it('discards a late pass on external revocation and fences callbacks after reconnect', async () => {
  const controller = new AbortController();
  const gate = deferred<unknown>();
  const sent = deferred<AbortSignal>();
  const pass = { display: vi.fn(async () => {}), clear: vi.fn() };
  const f = provision(req => { sent.resolve(req.signal); return gate.promise; }, { signal: controller.signal, pass });
  const e = await f.start();
  const callback = e.guard(() => 'former scope');
  const issue = e.access.showPass();
  const signal = await sent.promise;
  controller.abort();
  expect(signal.aborted).toBe(true);
  expect(e.signal.aborted).toBe(true);
  expect(callback()).toBeUndefined();
  gate.resolve(operations.issueCampusCredential.example.output);
  await expect(issue).rejects.toBeInstanceOf(InactiveSessionError);
  expect(pass.display).not.toHaveBeenCalled();
  await e.close();
  const next = await provision(() => operations.getHome.example.output).start();
  expect((await next.home()).actions).toHaveLength(2);
  expect(callback()).toBeUndefined();
  await next.close();
});
it('locks locally before sign-out, aborts old reads and exposes pending remote unbinding', async () => {
  const work = deferred<unknown>();
  const loggedOut = deferred<unknown>();
  const f = provision(req => req.method === 'GET' ? work.promise : loggedOut.promise);
  const e = await f.start();
  const home = e.home();
  const result = e.signOut();
  expect(e.signal.aborted).toBe(true);
  expect(f.onLock).toHaveBeenCalledOnce();
  await expect(home).rejects.toBeInstanceOf(InactiveSessionError);
  await expect(e.home()).rejects.toBeInstanceOf(InactiveSessionError);
  work.resolve(operations.getHome.example.output);
  loggedOut.resolve(operations.revokeIdentitySession.example.output);
  expect((await result).bindings).toBe('PENDING');
  expect(f.onLock).toHaveBeenCalledOnce();
  expect(f.requests.filter(req => req.method === 'POST')).toHaveLength(1);
});
it('retires every grant on a 401 and immediately clears a displayed pass', async () => {
  const pass = { clear: vi.fn(), display: vi.fn(async () => {}) };
  const secondary = { api: createApiClient({ authority: actor, transport: async req => ({
    status: 401, headers: { 'x-correlation-id': req.headers['x-correlation-id'] }, body: {},
  }) }), authority: actor, parentGrantId: actor.grantId, employmentId: actor.resource };
  const f = provision(() => operations.issueCampusCredential.example.output, { pass, domains: { bookings: secondary } });
  const e = await f.start();
  await e.access.showPass();
  await expect(e.bookings.booking('booking')).rejects.toBeInstanceOf(InactiveSessionError);
  expect(pass.clear).toHaveBeenCalledOnce();
  expect(e.signal.aborted).toBe(true);
  expect(f.options.identity.api.matches(actor)).toBe(false);
  expect(f.onLock).toHaveBeenCalledOnce();
  await e.close();
});
it('still locks locally if a secure identifier cannot be created for remote revocation', async () => {
  const f = provision(vi.fn(), { newId: () => { throw new Error('Device unavailable'); } });
  const e = await f.start();
  await expect(e.signOut()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(e.signal.aborted).toBe(true);
  expect(f.requests).toHaveLength(1);
  expect(f.onLock).toHaveBeenCalledOnce();
});
it('fails closed for missing grants, unavailable device support and unavailable cleanup', async () => {
  const f = provision(vi.fn(), { identity: binding(() => ({ ...identity, grants: [] })) });
  await expect(f.start()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  const e = await provision(vi.fn(), { onLock: async () => { throw new Error('wipe failed'); } }).start();
  await expect(e.access.showPass()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  await expect(e.close()).rejects.toThrow('wipe failed');
  expect(e.signal.aborted).toBe(true);
});
it('PRD-30 sends without location or storage and reconciles a dropped reply by the original ID', async () => {
  const f = provision(req => {
    if (req.path.endsWith('/incidents')) throw new Error('Lost reply');
    if (req.path.endsWith('/location')) return operations.updateIncidentLocation.example.output;
    if (req.path.includes('/access-operations/')) return {
      operationId: req.path.split('/').at(-1), status: 'COMMITTED', resultId: 'sos1', version: 1,
    };
    if (req.path.includes('/incidents/')) return operations.getIncident.example.output;
    throw new Error();
  }, { journal: undefined });
  const e = await f.start();
  expect(e.access.staffedHelp).toContain('staffed');
  const sos = e.access.sos();
  expect(e.access.sos()).toBe(sos);
  const fail = await sos.catch(error => error);
  expect(fail).toBeInstanceOf(PendingAction);
  const ref: Pending = fail.reference;
  expect(JSON.parse(f.requests[1].body!)).toEqual({ signalId: ref.businessId });
  expect(f.requests[1].headers['idempotency-key']).toBe(ref.operationId);
  await expect(e.access.sos()).rejects.toMatchObject({ reference: ref });
  await expect(e.recover(ref)).resolves.toMatchObject({ record: { incidentId: 'sos1', state: 'OPEN' } });
  expect((await e.access.sos()).incidentId).toBe('sos1');
  expect(f.requests.filter(r => r.path.endsWith('/incidents'))).toHaveLength(1);
  await e.access.landmark('sos1', 1, 'West lift', 'B1');
  expect(JSON.parse(f.requests.at(-1)!.body!).location).toMatchObject({
    source: 'MANUAL', observedAt: new Date(instant).toISOString(), landmark: 'West lift', floor: 'B1',
  });
  await e.close();
});

it('recovers a lost privacy request without journalling the action or evidence', async () => {
  const f = provision(req => {
    if (req.method === 'POST') throw new Error('Unknown result');
    if (req.path.includes('/operations/')) return { operationId: req.path.split('/').at(-1), state: 'COMMITTED',
      resultRef: 'privacy-a', version: 1 };
    return operations.getIdentityPrivacy.example.output;
  });
  const e = await f.start();
  const failure = await e.privacy.request({ request: { kind: 'CORRECTION', evidenceRef: 'opaque-evidence' } })
    .catch(error => error);
  expect(failure).toBeInstanceOf(PendingAction);
  expect(JSON.stringify(failure.reference)).not.toMatch(/opaque-evidence|CORRECTION/);
  expect(await e.recover(failure.reference)).toMatchObject({ requestId: 'privacy-a', state: 'COMPLETED' });
  expect(f.requests.filter(req => req.method === 'POST')).toHaveLength(1);
  expect(f.pending.open.size).toBe(0);
  await e.close();
});

it('checks the current consent across pages after an interrupted withdrawal', async () => {
  const choice = operations.setConsentChoice.example.output;
  const f = provision(req => {
    if (req.method === 'POST') throw new Error('Unknown result');
    if (req.path.includes('/operations/')) return { operationId: req.path.split('/').at(-1), state: 'COMMITTED',
      resultRef: choice.purposeId, version: choice.version };
    if (req.path.includes('cursor=')) return { choices: [{ ...choice, title: 'Updates', text: 'Optional updates.' }] };
    return { choices: [], nextCursor: 'second' };
  });
  const e = await f.start();
  const failure = await e.privacy.choose(operations.setConsentChoice.example.input).catch(error => error);
  expect(failure).toBeInstanceOf(PendingAction);
  expect(await e.recover(failure.reference)).toMatchObject({ purposeId: choice.purposeId, decision: 'WITHDRAWN' });
  expect(f.pending.open.size).toBe(0);
  await e.close();
});

it('restores the current SOS and sends a new one after closure even with malformed optional device data', async () => {
  const current = operations.getIncident.example.output;
  let closed = false;
  const f = provision(req => {
    if (req.method === 'POST') return { ...operations.createIncident.example.output, incidentId: 'sos2' };
    if (req.path.endsWith('/incidents')) return operations.listIncidentAlerts.example.output;
    if (req.path.endsWith('/sos1')) return closed ? { ...current, state: 'CLOSED' } : current;
    throw new Error();
  });
  const e = await f.start();
  expect((await e.access.openIncidents()).alerts).toHaveLength(1);
  expect((await e.access.sos()).incidentId).toBe('sos1');
  expect(f.requests.every(r => r.method === 'GET')).toBe(true);
  closed = true;
  expect((await e.access.sos({ source: 'DEVICE', latitude: NaN, longitude: 12, accuracyMetres: 0,
    observedAt: new Date(instant).toISOString() })).incidentId).toBe('sos2');
  expect(JSON.parse(f.requests.at(-1)!.body!)).not.toHaveProperty('location');
  expect(f.requests.filter(r => r.method === 'POST')).toHaveLength(1);
  await e.close();
});

it('discards expired, future and unrelated broadcast hints', async () => {
  const [current] = operations.listCampusAlerts.example.output.alerts;
  const f = provision(() => ({ alerts: [current, { ...current, broadcastId: 'other' },
    { ...current, expiresAt: new Date(instant).toISOString() },
    { ...current, issuedAt: new Date(instant + 1).toISOString() }] }));
  const e = await f.start();
  expect((await e.access.alerts({ broadcastId: current.broadcastId })).alerts).toEqual([current]);
  await e.close();
});

it('loads grants across pages and retires the generation at the earliest grant deadline', async () => {
  vi.useFakeTimers();
  const other = { ...actor, resource: 'court-2', grantId: 'court-grant' };
  let now = instant;
  const primary = binding(req => req.path.includes('cursor=') ? { ...identity, grants: [{
    ...identity.grants[0], resourceId: other.resource, grantId: other.grantId, endsAt: new Date(instant + 5000).toISOString(),
  }] } : { ...identity, nextCursor: 'next' });
  const f = provision(vi.fn(), { now: () => now, identity: primary, domains: { bookings: binding(vi.fn(), other) } });
  const e = await f.start();
  expect(e.signal.aborted).toBe(false);
  now += 5000;
  await vi.advanceTimersByTimeAsync(5000);
  expect(e.signal.aborted).toBe(true);
  expect(f.onLock).toHaveBeenCalledOnce();
  await expect(e.home()).rejects.toBeInstanceOf(InactiveSessionError);
  await e.close();
});
