import { expect, it, vi } from 'vitest';
import { operations, type Authority } from '@rmz/contracts';
import { createApiClient, type ApiResponse, type ApiTransport } from '../src/index.ts';
import { authority, bootstrap, command, correlationId, headers, idempotencyKey, listing, ok, same } from './fixtures.ts';

it('keeps bootstrap, protected calls and invalid bindings separate', async () => {
  const transport = vi.fn<ApiTransport>();
  const login = createApiClient({ bootstrap, transport });
  const scope = createApiClient({ authority, transport });
  expect(login.matchesBootstrap(bootstrap.tenant, bootstrap.campus)).toBe(true);
  expect(login.matchesBootstrap(bootstrap.tenant, 'elsewhere')).toBe(false);
  expect(scope.matchesBootstrap(bootstrap.tenant, bootstrap.campus)).toBe(false);
  expect(login.matches(authority)).toBe(false);
  const otp = operations.requestOtp.input.parse(operations.requestOtp.example.input);
  await expect(scope.call('requestOtp', otp, { idempotencyKey })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(login.call('listExpectedVisitors', listing.input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(() => createApiClient({ authority: { ...authority, tenant: 'a\nb' }, transport }))
    .toThrow('Sign in again.');
  login.close();
  expect(login.matchesBootstrap(bootstrap.tenant, bootstrap.campus)).toBe(false);
  expect(transport).not.toHaveBeenCalled();
});

it('captures all authority dimensions and revalidates ETags only within the exact client', async () => {
  const transport = vi.fn<ApiTransport>(async () => ok);
  const original = structuredClone(authority);
  const api = createApiClient({ authority: original, transport, correlationId });
  original.tenant = 'tenant-b';
  original.permissions.length = 0;
  expect(api.matches(original)).toBe(false);
  expect(api.matches(authority)).toBe(true);
  const previous = await api.call('listExpectedVisitors', listing.input);
  expect(transport.mock.calls[0][0].headers['x-tenant-id']).toBe(authority.tenant);
  const changes: Partial<Authority>[] = [
    { principal: 'operator-b' }, { tenant: 'tenant-b' }, { campus: 'campus-b' }, { role: 'employee' },
    { resource: 'desk-c' }, { shiftId: 'shift-b' }, { shiftId: undefined }, { sessionId: 'session-b' },
    { grantId: 'grant-b' }, { grantVersion: 2 }, { permissions: [] },
  ];
  for (const change of changes) {
    const next = { ...authority, ...change };
    expect(api.matches(next), JSON.stringify(change)).toBe(false);
    const other = createApiClient({ authority: next, transport, correlationId });
    await other.call('listExpectedVisitors', listing.input, { previous });
    other.close();
  }
  const requestLocal = createApiClient({ authority, transport, correlationId });
  await requestLocal.call('listExpectedVisitors', listing.input, { previous });
  for (const [request] of transport.mock.calls) expect(request.headers['if-none-match']).toBeUndefined();
});

it('binds an immutable live result to its exact request and rechecks the server even for a 304', async () => {
  const transport = vi.fn<ApiTransport>(async request => request.headers['if-none-match'] ? same : ok);
  const api = createApiClient({ authority, transport, correlationId });
  const previous = await api.call('listExpectedVisitors', listing.input);
  expect(Object.isFrozen(previous.visits[0].members[0])).toBe(true);
  expect(previous).not.toBe(listing.output);
  const unchanged = await api.call('listExpectedVisitors', listing.input, { previous });
  expect(unchanged).toBe(previous);
  await api.call('listExpectedVisitors', { ...listing.input, cursor: 'next' }, { previous });
  await api.call('listExpectedVisitors', listing.input, { previous: structuredClone(previous) });
  await api.call('listExpectedVisitors', listing.input, { previous, refresh: true });
  expect(transport.mock.calls.map(([r]) => r.headers['if-none-match']))
    .toEqual([undefined, headers.etag, undefined, undefined, undefined]);
});

it.each(['getFoodPickupCode', 'getValetPin', 'getParcelPickupCode'] as const)(
  '%s ignores a legacy ETag and refuses a 304 even for the same object and scope',
  async operation => {
    const { input, output } = operations[operation].example;
    const transport = vi.fn<ApiTransport>()
      .mockResolvedValueOnce({ status: 200, headers, body: output })
      .mockResolvedValueOnce({ status: 200, headers, body: output })
      .mockResolvedValueOnce(same);
    const api = createApiClient({ authority, transport, correlationId });
    const previous = await api.call(operation, input);
    const fresh = await api.call(operation, input, { previous });
    expect(fresh).toStrictEqual(output);
    expect(fresh).not.toBe(previous);
    await expect(api.call(operation, input, { previous: fresh })).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(transport.mock.calls).toHaveLength(3);
    for (const [request] of transport.mock.calls) expect(request.headers['if-none-match']).toBeUndefined();
    api.close();
  },
);

it('discards unsolicited, mismatched or malformed conditional responses and denied snapshots', async () => {
  const transport = vi.fn<ApiTransport>()
    .mockResolvedValueOnce(same).mockResolvedValueOnce(ok)
    .mockResolvedValueOnce({ ...same, headers: { ...headers, etag: '"other"' } })
    .mockResolvedValueOnce({ ...same, body: listing.output })
    .mockResolvedValueOnce({ status: 403, headers })
    .mockResolvedValueOnce(same);
  const api = createApiClient({ authority, transport, correlationId });
  const read = (previous?: unknown) => api.call('listExpectedVisitors', listing.input, { previous });
  await expect(read()).rejects.toMatchObject({ code: 'INTERNAL' });
  const previous = await read();
  await expect(read(previous)).rejects.toMatchObject({ code: 'INTERNAL' });
  await expect(read(previous)).rejects.toMatchObject({ code: 'INTERNAL' });
  await expect(read(previous)).rejects.toMatchObject({ code: 'FORBIDDEN', retry: 'NEVER' });
  expect(api.matches(authority)).toBe(true);
  await expect(read(previous)).rejects.toMatchObject({ code: 'INTERNAL' });
  expect(transport.mock.calls[5][0].headers['if-none-match']).toBeUndefined();
});

it('bounds stalled adapters, aborting once and never replaying a timed-out command', async () => {
  vi.useFakeTimers();
  try {
    const transport = vi.fn<ApiTransport>(() => new Promise(() => {}));
    expect(() => createApiClient({ authority, transport, timeoutMs: 0 })).toThrow('Invalid API deadline.');
    const api = createApiClient({ authority, transport, correlationId, timeoutMs: 250 });
    const read = api.call('listExpectedVisitors', listing.input);
    const mutation = api.call('checkInVisitor', command.input, { idempotencyKey });
    const checks = Promise.all([
      expect(read).rejects.toMatchObject({ code: 'UNAVAILABLE', retry: 'BACKOFF' }),
      expect(mutation).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', retry: 'LOOKUP' }),
    ]);
    await vi.advanceTimersByTimeAsync(250);
    await checks;
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls.every(([r]) => r.signal.aborted)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('closes on 401, cancels outstanding work and drops a late response despite an uncooperative adapter', async () => {
  let resolve!: (response: ApiResponse) => void;
  const transport = vi.fn<ApiTransport>()
    .mockReturnValueOnce(new Promise(done => { resolve = done; }))
    .mockResolvedValueOnce({ status: 401, headers, body: 'sensitive remote body' });
  const api = createApiClient({ authority, transport, correlationId });
  const read = () => api.call('listExpectedVisitors', listing.input);
  const late = read();
  const cancelled = expect(late).rejects.toMatchObject({ name: 'AbortError' });
  await expect(read()).rejects.toMatchObject({ code: 'UNAUTHENTICATED', retry: 'NEVER' });
  expect(transport.mock.calls[0][0].signal.aborted).toBe(true);
  await cancelled;
  resolve(ok);
  expect(api.matches(authority)).toBe(false);
  await expect(read()).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  expect(transport).toHaveBeenCalledTimes(2);
});

it('distinguishes cancellation before dispatch from an uncertain outcome after dispatch', async () => {
  const transport = vi.fn<ApiTransport>(() => new Promise(() => {}));
  const api = createApiClient({ authority, transport, correlationId });
  const cancelled = new AbortController();
  cancelled.abort('sensitive reason');
  await expect(api.call('checkInVisitor', command.input, { signal: cancelled.signal, idempotencyKey }))
    .rejects.toMatchObject({ name: 'AbortError', message: 'Request cancelled.' });
  expect(transport).not.toHaveBeenCalled();
  const single = new AbortController();
  const read = api.call('listExpectedVisitors', listing.input, { signal: single.signal });
  const submitted = api.call('checkInVisitor', command.input, { idempotencyKey });
  single.abort();
  await expect(read).rejects.toMatchObject({ name: 'AbortError' });
  expect(transport.mock.calls[1][0].signal.aborted).toBe(false);
  api.close();
  api.close();
  await expect(submitted).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', retry: 'LOOKUP' });
  expect(transport.mock.calls[1][0].signal.aborted).toBe(true);
  expect(transport).toHaveBeenCalledTimes(2);
});

it('fences handover both during request preparation and between settlement and delivery', async () => {
  const signal = new AbortController();
  const unused = vi.fn<ApiTransport>();
  const before = createApiClient({
    authority, transport: unused,
    correlationId: () => { signal.abort(); return correlationId(); },
  });
  await expect(before.call('listExpectedVisitors', listing.input, { signal: signal.signal }))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(unused).not.toHaveBeenCalled();

  let finish!: (value: ApiResponse) => void;
  const after = createApiClient({
    authority, correlationId, transport: () => new Promise(done => { finish = done; }),
  });
  const late = after.call('listExpectedVisitors', listing.input);
  finish(ok);
  queueMicrotask(() => after.close());
  await expect(late).rejects.toMatchObject({ name: 'AbortError' });
});
