import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { environmentManager, focusManager, onlineManager, QueryObserver } from '@tanstack/react-query';
import { operations, type Authority, type Scope } from '@rmz/contracts';
import {
  ApiError, createApiClient, type ApiRequest, type ApiResponse, type ApiTransport,
} from '@rmz/api-clients';
import {
  createBootstrapSession, createQuerySession, InactiveSessionError, scopedKey, type QuerySession,
  QuerySessionProvider, useQuerySession,
} from '../src/index.ts';
import { lifecycle } from '../src/session.ts';
import { pollDelay } from '../src/polling.ts';
import * as hooks from '../src/generated.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((success, failure) => {
    resolve = success;
    reject = failure;
  });
  return { promise, resolve, reject };
}

const duty: Authority = {
  principal: 'reception-a', tenant: 'tenant-a', campus: 'campus-a', role: 'reception',
  resource: 'desk-a', sessionId: 'private-session', grantId: 'private-grant', grantVersion: 1,
  shiftId: 'shift-a', permissions: ['visitors-and-parcels.checkInVisitor', 'visitors-and-parcels.getVisitorItinerary'],
};
const read = operations.getVisitorItinerary.example;
const arrival = operations.checkInVisitor.example;
const command = () => ({ input: arrival.input, idempotencyKey: randomUUID() });
function reply(request: ApiRequest, body: unknown, tag = '"current"'): ApiResponse {
  return { status: 200, headers: { 'x-correlation-id': request.headers['x-correlation-id'], etag: tag }, body };
}
function start(transport: ApiTransport, authority = duty) {
  return createQuerySession(authority, createApiClient({ authority, transport }));
}
function generation(session: QuerySession) {
  const current = session[lifecycle].snapshot();
  assert.ok(current);
  return current;
}

test('every declared operation has exactly one generated hook, with no aliases', () => {
  const names = Object.keys(operations).map(name => 'use' + name[0].toUpperCase() + name.slice(1));
  assert.deepEqual(Object.keys(hooks).sort(), names.sort());
  assert.ok(Object.values(hooks).every(hook => typeof hook === 'function'));
  assert.equal(new Set(Object.values(hooks)).size, names.length);
});

test('the inspectable six-part key excludes authority secrets and separates operations and pages', () => {
  const key = scopedKey(duty, 'listExpectedVisitors', { cursor: 'page-a' });
  assert.deepEqual(key, [
    duty.principal, duty.tenant, duty.campus, duty.role, duty.resource, 'listExpectedVisitors', { cursor: 'page-a' },
  ]);
  assert.notDeepEqual(key, scopedKey(duty, 'listParcels', { cursor: 'page-a' }));
  assert.notDeepEqual(key, scopedKey(duty, 'listExpectedVisitors', { cursor: 'page-b' }));
});

for (const field of ['principal', 'tenant', 'campus', 'role', 'resource'] as const satisfies (keyof Scope)[]) {
  test(`W-13 switching ${field} cancels reads and commands and fences queued and late work`, async () => {
    const next = { ...duty, [field]: field === 'role' ? 'lobby-manager' : field + '-b' };
    assert.notDeepEqual(scopedKey(duty, 'getVisitorItinerary'), scopedKey(next, 'getVisitorItinerary'));
    const calls: ApiRequest[] = [];
    const late = deferred<ApiResponse>();
    const dispatched = deferred<void>();
    const first = start(async request => {
      calls.push(request);
      if (calls.length === 2) dispatched.resolve();
      return late.promise;
    });
    const old = generation(first);
    const { read: staleRead, submit: staleSubmit, invalidate: staleHint } = first;
    let effects = 0;
    const onSuccess = first.guard(() => ++effects);
    const onFailure = first.guard(() => ++effects);
    const reading = staleRead('getVisitorItinerary', read.input);
    const sending = staleSubmit('checkInVisitor', command());
    const guarded = sending.then(onSuccess, onFailure);
    const rejected = Promise.all([assert.rejects(reading, InactiveSessionError), assert.rejects(sending, InactiveSessionError)]);
    await dispatched.promise;
    assert.equal(old.cache.getQueryCache().getAll().length, 1);
    const [mutation] = old.cache.getMutationCache().getAll();
    assert.deepEqual(mutation.options.mutationKey, scopedKey(duty, 'checkInVisitor'));
    assert.equal(JSON.stringify(mutation.state).includes(arrival.input.validationId), false);
    first.close();
    assert.ok(calls.every(request => request.signal.aborted));
    assert.equal(old.cache.getQueryCache().getAll().length, 0);
    assert.equal(old.cache.getMutationCache().getAll().length, 0);
    assert.throws(() => staleHint('getVisitorItinerary'), InactiveSessionError);
    await assert.rejects(staleRead('getVisitorItinerary', read.input), InactiveSessionError);
    await assert.rejects(staleSubmit('checkInVisitor', command()), InactiveSessionError);

    const second = start(async request => reply(request, { ...read.output, version: 4 }), next);
    const current = generation(second);
    assert.notEqual(current.cache, old.cache);
    assert.equal((await second.read('getVisitorItinerary', read.input)).version, 4);
    late.resolve(reply(calls[0], read.output));
    await Promise.all([rejected, guarded]);
    onSuccess();
    assert.equal(effects, 0);
    assert.equal(calls.length, 2);
    assert.equal(old.cache.getQueryCache().getAll().length, 0);
    assert.equal(old.cache.getMutationCache().getAll().length, 0);
    const [entry] = current.cache.getQueryCache().getAll();
    assert.deepEqual(entry.queryKey, scopedKey(next, 'getVisitorItinerary', read.input));
    assert.deepEqual(entry.state.data, { ...read.output, version: 4 });
    second.close();
  });
}

test('request-local deduplication and invalidation leave an identical concurrent SSR request untouched', async () => {
  let calls = 0;
  const a = start(async request => {
    calls++;
    return reply(request, request.method === 'GET' ? read.output : arrival.output);
  });
  const b = start(async request => reply(request, { ...read.output, version: 6 }));
  const [one, two] = await Promise.all([a.read('getVisitorItinerary', read.input), a.read('getVisitorItinerary', read.input)]);
  assert.equal(one, two);
  assert.equal(calls, 1);
  await b.read('getVisitorItinerary', read.input);
  const entry = (session: QuerySession) => generation(session).cache.getQueryCache().getAll()[0];
  assert.deepEqual(await a.submit('checkInVisitor', command()), arrival.output);
  assert.equal(entry(a).state.isInvalidated, true);
  assert.equal(entry(b).state.isInvalidated, false);
  assert.equal(generation(a).cache.getMutationCache().getAll().length, 0);
  a.close();
  assert.deepEqual(entry(b).state.data, { ...read.output, version: 6 });
  b.close();
});

test('foreground recovery requires fresh authority and rejects a stale reconnect, even with identical keys', async () => {
  const sent: ApiRequest[] = [];
  const session = start(async request => { sent.push(request); return reply(request, read.output); });
  const before = generation(session);
  const { read: staleRead, guard } = session;
  const event = guard(() => 'current');
  assert.equal(event(), 'current');
  await staleRead('getVisitorItinerary', read.input);
  session.suspend();
  assert.equal(session[lifecycle].snapshot(), undefined);
  assert.equal(before.cache.getQueryCache().getAll().length, 0);
  assert.throws(() => session.read, InactiveSessionError);
  const delayed = deferred<Authority>();
  const reconnect = session.resume(() => delayed.promise);
  session.suspend();
  delayed.resolve(duty);
  await assert.rejects(reconnect, InactiveSessionError);
  await assert.rejects(session.resume(async () => { throw new Error('offline'); }), /offline/);
  assert.equal(session[lifecycle].snapshot(), undefined);
  await session.resume(async () => duty);
  assert.notEqual(generation(session), before);
  assert.equal(event(), undefined);
  await assert.rejects(staleRead('getVisitorItinerary', read.input), InactiveSessionError);
  await session.read('getVisitorItinerary', read.input);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].headers['if-none-match'], undefined);
  session.close();
  await assert.rejects(session.resume(async () => duty), InactiveSessionError);
});

for (const diff of [{ sessionId: 'other' }, { grantId: 'other' }, { grantVersion: 2 },
  { shiftId: 'other' }, { permissions: [] }]) {
  test(`changed ${Object.keys(diff)[0]} requires a new session although the prefix matches`, async () => {
    const transport: ApiTransport = async () => assert.fail('no network');
    const other = { ...duty, ...diff };
    const api = createApiClient({ authority: duty, transport });
    assert.throws(() => createQuerySession(other, api), InactiveSessionError);
    const session = createQuerySession(duty, api);
    session.suspend();
    await assert.rejects(session.resume(async () => other), InactiveSessionError);
    assert.equal(session[lifecycle].snapshot(), undefined);
    assert.equal(api.matches(duty), false);
  });
}

test('W-01 bootstrap operations cannot use protected state and cannot cross a campus', async () => {
  const example = operations.requestOtp.example;
  const api = createApiClient({
    bootstrap: { tenant: duty.tenant, campus: duty.campus },
    transport: async request => reply(request, example.output),
  });
  assert.throws(() => createBootstrapSession(duty.tenant, 'campus-b', api), InactiveSessionError);
  const session = createBootstrapSession(duty.tenant, duty.campus, api);
  const request = { input: example.input, idempotencyKey: randomUUID() };
  assert.deepEqual(await session.submit('requestOtp', request), example.output);
  await assert.rejects(session.read('getVisitorItinerary', read.input), InactiveSessionError);
  await assert.rejects(session.submit('checkInVisitor', command()), InactiveSessionError);
  session.close();
  const signedIn = start(async () => assert.fail('no network'));
  await assert.rejects(signedIn.submit('requestOtp', request), InactiveSessionError);
  signedIn.close();
});

test('authorisation loss synchronously erases the last verified result and suppresses queued notifications', async () => {
  let allowed = true;
  const session = start(async request => allowed ? reply(request, read.output) : { status: 401, headers: {} });
  const prior = generation(session);
  const hint = session.guard(() => assert.fail('old notification'));
  await session.read('getVisitorItinerary', read.input);
  allowed = false;
  await assert.rejects(session.read('getVisitorItinerary', read.input), InactiveSessionError);
  assert.equal(prior.cache.getQueryCache().getAll().length, 0);
  assert.equal(session[lifecycle].snapshot(), undefined);
  hint();
});

test('conditional reads validate ETags and recover a sequence gap with an unconditional snapshot', async () => {
  const tags: (string | undefined)[] = [];
  const session = start(async request => {
    tags.push(request.headers['if-none-match']);
    if (tags.length === 2) return { ...reply(request, undefined, '"v1"'), status: 304 };
    const version = tags.length === 1 ? 1 : tags.length === 3 ? 4 : 5;
    return reply(request, { ...read.output, version }, '"v' + version + '"');
  });
  const first = await session.read('getVisitorItinerary', read.input);
  assert.equal(await session.read('getVisitorItinerary', read.input), first);
  assert.equal((await session.read('getVisitorItinerary', read.input)).version, 5);
  assert.deepEqual(tags, [undefined, '"v1"', '"v1"', undefined]);
  session.close();
});

for (const operation of ['getValetPin', 'getFoodPickupCode', 'getParcelPickupCode'] as const) {
  test(`${operation} bypasses all caches and never revalidates another display`, async () => {
    const { input, output } = operations[operation].example;
    const requests: ApiRequest[] = [];
    const session = start(async request => {
      requests.push(request);
      return reply(request, output);
    }, { ...duty, tenant: 'headrun', campus: 'headrun-pilot', role: 'employee',
      permissions: [operations[operation].permission] });
    const active = generation(session);
    const cached: string[] = [];
    active.cache.getQueryCache().subscribe(event => cached.push(event.type));
    active.cache.getMutationCache().subscribe(event => cached.push(event.type));
    assert.throws(() => active.query(operation, input), InactiveSessionError);
    const first = await session.read(operation, input);
    const second = await session.read(operation, input);
    assert.deepEqual(first, output);
    assert.notEqual(first, second);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].headers['if-none-match'], undefined);
    assert.deepEqual(cached, []);
    session.close();
  });
}

test('temporary reads stop at loss of focus, network, or authority, including ignored aborts', async () => {
  const { input, output } = operations.getValetPin.example;
  const requests: ApiRequest[] = [];
  const late = deferred<ApiResponse>();
  const session = start(async request => { requests.push(request); return late.promise; });
  const active = generation(session);
  const connected = onlineManager.isOnline();
  const read = session.read;
  try {
    for (const manager of [focusManager.setFocused.bind(focusManager), onlineManager.setOnline.bind(onlineManager)]) {
      const pending = read('getValetPin', input);
      manager(false);
      assert.equal(requests.at(-1)?.signal.aborted, true);
      await assert.rejects(pending, InactiveSessionError);
      await assert.rejects(read('getValetPin', input), InactiveSessionError);
      manager(true);
    }
    assert.equal(requests.length, 2);
    const pending = read('getValetPin', input);
    session.suspend();
    assert.equal(requests[2].signal.aborted, true);
    await assert.rejects(pending, InactiveSessionError);
    await session.resume(async () => duty);
    late.resolve(reply(requests[2], output));
    await assert.rejects(read('getValetPin', input), InactiveSessionError);
    assert.equal(requests.length, 3);
    assert.equal(active.cache.getQueryCache().getAll().length, 0);
    assert.equal(generation(session).cache.getQueryCache().getAll().length, 0);
  } finally {
    session.close();
    focusManager.setFocused(undefined);
    onlineManager.setOnline(connected);
  }
});

test('a lagging snapshot after a version gap cannot replace the last verified version', async () => {
  const sequence = [3, 6, 2];
  const session = start(async request => reply(request, { ...read.output, version: sequence.shift() }));
  await session.read('getVisitorItinerary', read.input);
  await assert.rejects(session.read('getVisitorItinerary', read.input), /current server version/);
  const [entry] = generation(session).cache.getQueryCache().getAll();
  assert.deepEqual(entry.state.data, { ...read.output, version: 3 });
  assert.equal(entry.state.status, 'error');
  session.close();
});

test('an in-flight duplicate cannot send twice, and a lost reply is never replayed on resume or restart', async () => {
  const request = command();
  const dispatched = deferred<void>();
  const failed = deferred<ApiResponse>();
  const sent: string[] = [];
  const transport: ApiTransport = async wire => {
    sent.push(wire.headers['idempotency-key']);
    dispatched.resolve();
    return failed.promise;
  };
  const session = start(transport);
  const first = session.submit('checkInVisitor', request);
  await dispatched.promise;
  await assert.rejects(session.submit('checkInVisitor', request), /already in progress/);
  failed.reject(new Error('lost reply'));
  await assert.rejects(first, { code: 'UNKNOWN_OUTCOME', retry: 'LOOKUP' });
  session.suspend();
  await session.resume(async () => duty);
  session.close();
  const restarted = start(transport);
  assert.equal(generation(restarted).cache.getMutationCache().getAll().length, 0);
  assert.deepEqual(sent, [request.idempotencyKey]);
  restarted.close();
});

test('a shift cancellation signal aborts the command without invalidating independent reads', async () => {
  const dispatched = deferred<ApiRequest>();
  const session = start(async request => {
    if (request.method === 'GET') return reply(request, read.output);
    dispatched.resolve(request);
    return new Promise(() => {});
  });
  const controller = new AbortController();
  const pending = session.submit('checkInVisitor', { ...command(), signal: controller.signal });
  const request = await dispatched.promise;
  controller.abort();
  assert.equal(request.signal.aborted, true);
  await assert.rejects(pending, { code: 'UNKNOWN_OUTCOME' });
  assert.deepEqual(await session.read('getVisitorItinerary', read.input), read.output);
  session.close();
});

test('W-15, W-19 and W-20 refresh cadence stops when disabled, terminal, forbidden or out of scope', () => {
  const poll = { kind: 'sos', terminal: (value: { state: string }) => value.state === 'CLOSED' } as const;
  const active = { state: 'OPEN' };
  assert.equal(pollDelay(poll, active, null, 0), 2_000);
  assert.equal(pollDelay({ ...poll, kind: 'runner' }, active, null, 0), 5_000);
  assert.equal(pollDelay({ ...poll, kind: 'repair' }, active, null, 0), 5_000);
  assert.equal(pollDelay({ ...poll, kind: 'repair' }, { state: 'CLOSED' }, null, 0), false);
  assert.equal(pollDelay(poll, { state: 'CLOSED' }, null, 0), false);
  assert.equal(pollDelay(poll, active, new ApiError('FORBIDDEN', 'trace'), 1), false);
  assert.equal(pollDelay(poll, active, new ApiError('RATE_LIMITED', 'trace', 75_000), 3), 75_000);
  assert.equal(pollDelay(poll, active, new ApiError('UNAVAILABLE', 'trace'), 2, 0.5), 9_000);
  const session = start(async () => assert.fail('no network'));
  const current = generation(session);
  const observation = current.query('getIncident', { id: 'incident-a' }, { poll });
  const observer = new QueryObserver(current.cache, observation);
  const interval = observation.refetchInterval;
  assert.equal(typeof interval === 'function' && interval(observer.getCurrentQuery()), 2_000);
  const disabled = current.query('getIncident', { id: 'incident-a' }, { poll, enabled: false });
  const off = disabled.refetchInterval;
  assert.equal(typeof off === 'function' && off(observer.getCurrentQuery()), false);
  assert.equal(observation.refetchIntervalInBackground, false);
  session.close();
  assert.equal(typeof interval === 'function' && interval(observer.getCurrentQuery()), false);
  observer.destroy();
});

test('named hooks read only the current server request and a closed provider renders no protected content', async () => {
  const a = start(async request => reply(request, request.method === 'GET' ? read.output : arrival.output));
  const b = start(async request => reply(request, { ...read.output, version: 8 }));
  let commandHook!: ReturnType<typeof hooks.useCheckInVisitor>;
  let queryHook!: ReturnType<typeof hooks.useGetVisitorItinerary>;
  let onEvent!: () => string | undefined;
  function Desk() {
    commandHook = hooks.useCheckInVisitor();
    queryHook = hooks.useGetVisitorItinerary(read.input);
    onEvent = useQuerySession().guard(() => 'accepted');
    return queryHook.data ? String(queryHook.data.version) : 'pending';
  }
  const render = (session: QuerySession) => renderToString(
    createElement(QuerySessionProvider, { session }, createElement(Desk)),
  );
  assert.throws(() => renderToString(createElement(Desk)), /QuerySessionProvider/);
  await a.read('getVisitorItinerary', read.input);
  assert.equal(render(a), String(read.output.version));
  assert.equal(queryHook.isFetchedAfterMount, false);
  assert.equal(onEvent(), 'accepted');
  assert.deepEqual(await commandHook.mutateAsync(command()), arrival.output);
  const previous = { commandHook, queryHook, onEvent };
  assert.equal(render(b), 'pending');
  assert.equal((await queryHook.refetch()).version, 8);
  assert.equal(render(b), '8');
  a.close();
  assert.equal(render(a), '');
  assert.equal(previous.onEvent(), undefined);
  await assert.rejects(previous.commandHook.mutateAsync(command()), InactiveSessionError);
  await assert.rejects(previous.queryHook.refetch(), InactiveSessionError);
  assert.equal(render(b), '8');
  b.close();
});

test('the current session rejects a command before dispatch when handover beats the mutation microtask', async () => {
  let calls = 0;
  const session = start(async request => { calls++; return reply(request, arrival.output); });
  const pending = session.submit('checkInVisitor', command());
  session.close();
  await assert.rejects(pending, InactiveSessionError);
  assert.equal(calls, 0);
});

test('scoped server invalidation refreshes an active read without crossing into another request', async () => {
  let calls = 0;
  const session = start(async request => {
    if (request.method === 'POST') return reply(request, arrival.output);
    return reply(request, { ...read.output, version: ++calls });
  });
  const current = generation(session);
  const observer = new QueryObserver(current.cache, current.query('getVisitorItinerary', read.input));
  const ready = deferred<void>();
  const updated = deferred<void>();
  const unsubscribe = observer.subscribe(result => {
    if (result.data?.version === 1) ready.resolve();
    if (result.data?.version === 2) updated.resolve();
  });
  await ready.promise;
  await session.submit('checkInVisitor', command());
  await updated.promise;
  assert.equal(calls, 2);
  unsubscribe();
  session.close();
});

test('W-15 a mounted observer stops its live interval at lock before the view has unmounted', async context => {
  const server = environmentManager.isServer();
  environmentManager.setIsServer(() => false);
  context.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const incident = operations.getIncident.example;
  let calls = 0;
  const session = start(async request => {
    calls++;
    return reply(request, incident.output);
  });
  const current = generation(session);
  const observer = new QueryObserver(current.cache, current.query('getIncident', incident.input, {
    poll: { kind: 'sos', terminal: value => value.state === 'CLOSED' },
  }));
  const stop = observer.subscribe(() => {});
  try {
    await observer.refetch();
    assert.equal(calls, 1);
    context.mock.timers.tick(2_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(calls, 2);
    session.suspend();
    context.mock.timers.tick(15_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(calls, 2);
    assert.equal(current.cache.getQueryCache().getAll().length, 0);
    assert.equal(observer.getCurrentResult().data, undefined);
  } finally {
    stop();
    session.close();
    environmentManager.setIsServer(() => server);
    context.mock.timers.reset();
  }
});

test('invalid GET fields cannot place credentials in the cache or send a request', async () => {
  const session = start(async () => assert.fail('no network'));
  const malformed = { ...read.input, accessToken: 'excluded-example' };
  await assert.rejects(session.read('getVisitorItinerary', malformed), { code: 'INVALID_INPUT' });
  assert.equal(generation(session).cache.getQueryCache().getAll().length, 0);
  session.close();
});

test('an offline read cannot resume into the next generation after reconnect', async () => {
  const connected = onlineManager.isOnline();
  onlineManager.setOnline(false);
  let dispatched = 0;
  const session = start(async request => {
    dispatched++;
    return reply(request, read.output);
  });
  const old = generation(session);
  old.cache.mount();
  try {
    const pending = session.read('getVisitorItinerary', read.input);
    const failed = assert.rejects(pending, InactiveSessionError);
    assert.equal(old.cache.getQueryCache().getAll()[0].state.fetchStatus, 'paused');
    session.suspend();
    onlineManager.setOnline(true);
    await failed;
    assert.equal(dispatched, 0);
    await session.resume(async () => duty);
    assert.deepEqual(await session.read('getVisitorItinerary', read.input), read.output);
    assert.equal(dispatched, 1);
    assert.equal(old.cache.getQueryCache().getAll().length, 0);
  } finally {
    old.cache.unmount();
    session.close();
    onlineManager.setOnline(connected);
  }
});

test('a 403 erases only the denied read and preserves the error without a remount or interval retry', async () => {
  const healthy = { ...read.input, id: 'visit-b' };
  const calls: ApiRequest[] = [];
  const session = start(async request => {
    calls.push(request);
    if (calls.length === 3) return { status: 403, headers: {} };
    return reply(request, read.output);
  });
  await session.read('getVisitorItinerary', read.input);
  await session.read('getVisitorItinerary', healthy);
  await assert.rejects(session.read('getVisitorItinerary', read.input), { code: 'FORBIDDEN' });
  const current = generation(session);
  const options = current.query('getVisitorItinerary', read.input, {
    poll: { kind: 'arrival', terminal: () => false },
  });
  const denied = new QueryObserver(current.cache, options);
  const stop = denied.subscribe(() => {});
  await new Promise<void>(resolve => setImmediate(resolve));
  const { state } = denied.getCurrentQuery();
  assert.equal(state.data, undefined);
  assert.equal(state.dataUpdatedAt, 0);
  assert.equal(state.status, 'error');
  assert.equal(denied.getCurrentResult().data, undefined);
  const interval = options.refetchInterval;
  assert.equal(typeof interval === 'function' && interval(denied.getCurrentQuery()), false);
  assert.equal(calls.length, 3);
  const scope = duty;
  assert.deepEqual(current.cache.getQueryData(scopedKey(scope, 'getVisitorItinerary', healthy)), read.output);
  assert.deepEqual(await session.read('getVisitorItinerary', read.input), read.output);
  assert.equal(calls[3].headers['if-none-match'], undefined);
  stop();
  session.close();
});

test('W-15 a cached location stays hidden until the mounted view receives a fresh authorised result', async () => {
  const incident = operations.getIncident.example;
  const snapshot = { ...operations.acceptIncident.example.output, history: incident.output.history };
  const refresh = deferred<ApiResponse>();
  let second!: ApiRequest;
  let calls = 0;
  const session = start(async request => {
    if (++calls === 1) return reply(request, snapshot);
    second = request;
    return refresh.promise;
  }, { ...duty, role: 'guard', principal: 'guard-a', resource: 'gate-a', permissions: ['access-and-safety.getIncident'] });
  await session.read('getIncident', incident.input);
  function Location() {
    const status = hooks.useGetIncident(incident.input);
    return status.isFetchedAfterMount && status.isSuccess && status.data?.location ? 'visible' : 'hidden';
  }
  assert.equal(renderToString(createElement(QuerySessionProvider, { session }, createElement(Location))), 'hidden');
  const active = generation(session);
  const observer = new QueryObserver(active.cache, active.query('getIncident', incident.input));
  const stop = observer.subscribe(() => {});
  try {
    const initial = observer.getCurrentResult();
    assert.equal(initial.isFetchedAfterMount, false);
    assert.equal(initial.isFetching, true);
    assert.equal(second.headers['if-none-match'], '"current"');
    refresh.resolve({ ...reply(second, undefined), status: 304 });
    await new Promise<void>(resolve => setImmediate(resolve));
    const current = observer.getCurrentResult();
    assert.equal(current.isFetchedAfterMount && current.isSuccess, true);
    assert.deepEqual(current.data?.location, snapshot.location);
    assert.equal(calls, 2);
  } finally {
    stop();
    session.close();
  }
});
