import { expect, expectTypeOf, it, vi } from 'vitest';
import { failure, operations, type Input, type OperationName, type Output } from '@rmz/contracts';
import { createApiClient, type ApiRequest, type ApiTransport } from '../src/index.ts';
import { prepare } from '../src/wire.ts';
import { authority, bootstrap, command, correlationId, headers, idempotencyKey, listing } from './fixtures.ts';

it('serialises every generated operation and validates its example response', async () => {
  const names = Object.keys(operations) as OperationName[];
  expect(names.length).toBeGreaterThan(0);
  for (const name of names) {
    const op = operations[name];
    const preSession = name === 'verifySignIn' || name === 'requestOtp';
    const requests: ApiRequest[] = [];
    const transport: ApiTransport = async request => {
      requests.push(request);
      return { status: 200, headers, body: op.example.output };
    };
    const api = createApiClient({
      transport, correlationId, ...(preSession ? { bootstrap } : { authority }),
    });
    const post = op.method === 'POST';
    const result = await api.call(name, op.input.parse(op.example.input), post ? { idempotencyKey } : {});
    expect(result, name).toStrictEqual(op.example.output);
    expect(requests, name).toHaveLength(1);
    const [request] = requests;
    expect(request.bootstrap, name).toBe(preSession);
    expect(request.method, name).toBe(op.method);
    expect(request.headers, name).toEqual({
      'x-tenant-id': authority.tenant, 'x-campus-id': authority.campus,
      'x-correlation-id': correlationId(), accept: 'application/json',
      ...(post ? { 'content-type': 'application/json', 'idempotency-key': idempotencyKey } : {}),
    });
    const url = new URL(request.path, 'https://synthetic.invalid');
    const fields: Record<string, unknown> = { ...op.example.input };
    const expectedPath = op.path.replace(/\{(\w+)\}/g, (_, key: string) => {
      const value = fields[key];
      delete fields[key];
      return String(value);
    });
    expect(decodeURIComponent(url.pathname), name).toBe(expectedPath);
    if (post) {
      expect(url.search, name).toBe('');
      expect(JSON.parse(request.body!), name).toStrictEqual(fields);
    } else {
      expect(request.body, name).toBeUndefined();
      expect(url.searchParams.size, name).toBe(Object.keys(fields).length);
      for (const [key, value] of Object.entries(fields)) expect(url.searchParams.get(key), name).toBe(String(value));
    }
    api.close();
  }
});

it('keeps exact operation types, route parameters, optimistic version and trace context', async () => {
  const trace = '00-3b028714401ebf562dce3597b43cf41b-0123456789abcdef-01';
  const transport = vi.fn<ApiTransport>(async () => ({ status: 200, headers, body: command.output }));
  const api = createApiClient({ authority, transport, correlationId, traceparent: () => trace });
  expectTypeOf(api.call<'checkInVisitor'>).parameter(1).toEqualTypeOf<Input<'checkInVisitor'>>();
  const result = await api.call('checkInVisitor', command.input, { idempotencyKey });
  expectTypeOf(result).toEqualTypeOf<Output<'checkInVisitor'>>();
  expectTypeOf(result.state).toEqualTypeOf<'ARRIVED'>();
  const [request] = transport.mock.calls[0];
  expect(request.path).toBe('/api/v1/visits/visit-1/check-ins');
  expect(request.headers.traceparent).toBe(trace);
  expect(JSON.parse(request.body!)).toEqual({
    memberId: command.input.memberId, validationId: command.input.validationId, expectedVersion: 1,
  });
  expect(command.input.id).toBe('visit-1');
});

it('encodes path segments and query values once, rejecting dot segments and composite values', () => {
  const op = { ...operations.listExpectedVisitors, input: failure.pick({ message: true }) };
  const input = { message: "a/b?!&#'%()*+ 🧪" };
  const encoded = 'a%2Fb%3F%21%26%23%27%25%28%29%2A%2B%20%F0%9F%A7%AA';
  const context = ['tenant', 'campus', 'trace'] as const;
  expect(prepare(op, input, ...context).path).toBe('/api/v1/visits?message=' + encoded);
  const route = { ...op, path: '/api/v1/items/{message}' } as const;
  expect(prepare(route, input, ...context).path).toBe('/api/v1/items/' + encoded);
  for (const message of ['.', '..', '\ud800']) {
    expect(() => prepare(route, { message }, ...context)).toThrow('Check the supplied details.');
  }
  const nested = { ...operations.requestOtp, method: 'GET' } as const;
  expect(() => prepare(nested, nested.example.input, ...context)).toThrow('Check the supplied details.');
});

it('preserves false, zero, cursor and time values without serialising optional undefined', async () => {
  const transport = vi.fn<ApiTransport>()
    .mockResolvedValueOnce({ status: 200, headers, body: operations.getIndoorRoute.example.output })
    .mockResolvedValueOnce({ status: 200, headers, body: listing.output });
  const api = createApiClient({ authority, transport, correlationId });
  await api.call('getIndoorRoute', { fromLocationId: 'a', toLocationId: 'b', mapVersion: 0, stepFree: false });
  await api.call('listExpectedVisitors', { ...listing.input, cursor: 'next-page', visitId: undefined });
  expect(transport.mock.calls[0][0].path).toBe('/api/v1/routes?fromLocationId=a&mapVersion=0&stepFree=false&toLocationId=b');
  expect(transport.mock.calls[1][0].path).toBe(
    '/api/v1/visits?cursor=next-page&from=2027-01-05T04%3A00%3A00Z&until=2027-01-05T06%3A00%3A00Z',
  );
});

it('blocks unknown operations, unexpected data, invalid trace context and unsafe keys before sending', async () => {
  const transport = vi.fn<ApiTransport>();
  const api = createApiClient({ authority, transport });
  for (const key of [undefined, '', 'short', 'injected\r\nx-tenant-id: another']) {
    await expect(api.call('checkInVisitor', command.input, { idempotencyKey: key }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT', retry: 'NEVER' });
  }
  const smuggled = { ...command.input, principal: 'other', tenant: 'other' };
  const invalidCalls = [
    api.call('checkInVisitor', smuggled, { idempotencyKey }),
    api.call('checkInVisitor', { ...command.input, id: '../other' }, { idempotencyKey }),
    api.call('listExpectedVisitors', listing.input, { idempotencyKey }),
    api.call('toString' as OperationName, listing.input),
    createApiClient({ authority, transport, traceparent: () => 'trace\nother' })
      .call('listExpectedVisitors', listing.input),
  ];
  await Promise.all(invalidCalls.map(call => expect(call).rejects.toMatchObject({ code: 'INVALID_INPUT' })));
  const broken = createApiClient({ authority, transport, correlationId: () => 'bad\r\ntrace' });
  await expect(broken.call('listExpectedVisitors', listing.input)).rejects.toMatchObject({ code: 'INTERNAL' });
  expect(transport).not.toHaveBeenCalled();
});
