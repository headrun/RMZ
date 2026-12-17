import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { isTemporaryCredential, operations, type OperationName } from '@rmz/contracts';
import { harness, traceparent } from './harness.ts';
import { journeyOperations } from './experience.ts';
import { outletReads } from './outlet-reads.ts';
import { baseline, priorRequests } from './v1.ts';

it('delivers all v1 commands and reads to the correct owner and reauthorises every conditional read', async ({ onTestFinished }) => {
  const system = harness();
  onTestFinished(system.close);
  const { services, gateway, actor, effects, reads, statuses } = system;
  expect(services.size).toBe(13);
  expect([gateway, ...services.values()].every(server => !server.server.listening)).toBe(true);
  const signed = system.client();
  const login = system.client('bootstrap');
  const commands = new Set<string>();
  const traces = new Set<string>();
  for (const name of Object.keys(operations) as OperationName[]) {
    const op = operations[name];
    const bootstrap = name === 'requestOtp' || name === 'verifySignIn';
    const api = bootstrap ? login : signed;
    const command = op.method === 'POST';
    const idempotencyKey = command ? randomUUID() : undefined;
    const input = op.input.parse(op.example.input);
    const before = effects.length;
    const result = await api.call(name, input, { idempotencyKey });
    expect(result, name).toStrictEqual(op.example.output);
    expect(statuses.at(-1), name).toBe(200);
    if (!command) {
      const next = await api.call(name, input, { previous: result });
      if (isTemporaryCredential(name)) {
        expect(next).toStrictEqual(result);
        expect(next).not.toBe(result);
        expect(statuses.at(-1), name).toBe(200);
      } else {
        expect(next, name).toBe(result);
        expect(statuses.at(-1), name).toBe(304);
      }
    }
    expect(effects.length - before, name).toBe(command ? 1 : 2);
    for (const effect of effects.slice(before)) {
      const { context } = effect;
      expect(effect.input, name).toStrictEqual(op.example.input);
      expect(context, name).toMatchObject({
        domain: op.permission.split('.')[0], operation: name, tenant: actor.tenant, campus: actor.campus,
        traceparent, authority: bootstrap ? { role: 'bootstrap' } : {
          principal: actor.principal, grantId: actor.grantId, resource: actor.resource, shiftId: actor.shiftId,
        },
      });
      expect(context.operationId, name).toBe(idempotencyKey);
      if (context.operationId) commands.add(context.operationId);
      traces.add(context.correlationId);
    }
  }
  const extra = Object.values(journeyOperations);
  const readCount = baseline.reads + Object.keys(outletReads).length + extra.filter(op => op.method === 'GET').length;
  const writes = baseline.commands + extra.filter(op => op.method === 'POST').length;
  const nonReusable = Object.keys(operations).filter(isTemporaryCredential);
  expect(nonReusable.sort()).toEqual(['getFoodPickupCode', 'getParcelPickupCode', 'getValetPin']);
  expect(readCount).toBe(105);
  expect(writes).toBe(121);
  const total = writes + 2 * readCount;
  expect(statuses.filter(code => code === 200)).toHaveLength(226 + nonReusable.length);
  expect(statuses).toHaveLength(total);
  expect(traces.size).toBe(total);
  expect(commands.size).toBe(writes);
  expect(statuses.filter(code => code === 304)).toHaveLength(readCount - nonReusable.length);
  expect(reads).toEqual({ edge: total - 2, service: total - 2 });
}, 20_000);

it('requires the exact outlet permission even on conditional reads and validates raw query fields', async ({ onTestFinished }) => {
  const system = harness();
  onTestFinished(system.close);
  const { gateway, token, record, effects, actor } = system;
  const headers = { 'x-tenant-id': actor.tenant, 'x-campus-id': actor.campus, 'x-correlation-id': randomUUID() };
  const signed = { ...headers, authorization: 'Bearer ' + token };
  for (const { operation, url, input } of [
    { operation: 'getOutletStock', url: '/api/v1/outlets/cafe-a/stock?cursor=page-3',
      input: { id: 'cafe-a', cursor: 'page-3' } },
    { operation: 'getOutletBenefits', url: '/api/v1/reports/outlets/cafe-a/benefits?snapshotVersion=3&day=2026-12-15',
      input: { id: 'cafe-a', day: '2026-12-15', snapshotVersion: 3 } },
  ] as const) {
    const before = effects.length;
    const expected = outletReads[operation];
    record.authority = { ...actor, permissions: [expected.permission] };
    expect((await gateway.inject({ method: 'GET', url, headers })).statusCode).toBe(401);
    expect((await gateway.inject({ method: 'GET', url: url + '&tenant=other', headers: signed })).statusCode).toBe(400);
    const ok = await gateway.inject({ method: 'GET', url, headers: signed });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers.etag).toBeTruthy();
    expect(effects.at(-1)?.input).toStrictEqual(input);
    expect(effects.at(-1)?.context).toMatchObject({ domain: expected.owner, operation });
    record.authority = { ...actor, permissions: actor.permissions.filter(value => value !== expected.permission) };
    const denied = await gateway.inject({
      method: 'GET', url, headers: { ...signed, 'if-none-match': String(ok.headers.etag) },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ code: 'FORBIDDEN' });
    expect(effects).toHaveLength(before + 1);
  }
});

it('still accepts independent v1 requests sent without the current SDK or generated examples', async ({ onTestFinished }) => {
  const system = harness();
  onTestFinished(system.close);
  for (const request of priorRequests) {
    const { method, url, operation, input, result } = request;
    const response = await system.gateway.inject({
      method, url, headers: {
        'x-tenant-id': 'tenant-a', 'x-campus-id': 'campus-a', 'x-correlation-id': randomUUID(),
        ...(operation !== 'requestOtp' && { authorization: 'Bearer ' + system.token }),
        ...(method === 'POST' && { 'idempotency-key': randomUUID(), 'content-type': 'application/json' }),
      },
      ...(request.method === 'POST' && { payload: JSON.stringify(request.body) }),
    });
    expect(response.statusCode, operation).toBe(200);
    expect(response.json(), operation).toMatchObject(result);
    expect(system.effects.at(-1)?.context.operation).toBe(operation);
    expect(system.effects.at(-1)?.input).toStrictEqual(input);
  }
});

it('denies wrong credentials, tenant, campus, resource, delegation and revoked conditional reads', async ({ onTestFinished }) => {
  const system = harness();
  onTestFinished(system.close);
  const { actor, token, policy, effects, client, record } = system;
  const input = operations.getVisitorItinerary.example.input;
  const signed = client();
  const previous = await signed.call('getVisitorItinerary', input);
  const read = (api = signed) => api.call('getVisitorItinerary', input, { previous });
  await expect(read(client(actor, token + 'x'))).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  for (const other of [{ tenant: 'tenant-b' }, { campus: 'campus-b' }]) {
    await expect(read(client({ ...actor, ...other }))).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
  policy.allowResource = false;
  await expect(read()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  policy.allowResource = true;
  policy.delegate = false;
  await expect(read()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  policy.delegate = true;
  expect(effects).toHaveLength(1);
  // Re-establish a valid validator before revoking access at the writer.
  const current = await read();
  record.grantActive = false;
  await expect(signed.call('getVisitorItinerary', input, { previous: current }))
    .rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(effects).toHaveLength(2);
  expect(system.statuses).not.toContain(304);
});

it('guards concurrent check-in replay and rejects mismatched input, missing keys and revoked replays', async ({ onTestFinished }) => {
  const system = harness();
  onTestFinished(system.close);
  const { gateway, token, effects, record, reads } = system;
  const api = system.client();
  const { input, output } = operations.checkInVisitor.example;
  const idempotencyKey = randomUUID();
  const submit = () => api.call('checkInVisitor', input, { idempotencyKey });
  const invalid = await gateway.inject({
    method: 'POST', url: '/api/v1/visits/visit-1/check-ins',
    headers: {
      'x-tenant-id': 'tenant-a', 'x-campus-id': 'campus-a', 'x-correlation-id': randomUUID(),
      authorization: 'Bearer ' + token, 'content-type': 'application/json',
    },
    payload: { memberId: input.memberId, validationId: input.validationId, expectedVersion: input.expectedVersion },
  });
  expect(invalid.statusCode).toBe(400);
  system.policy.wrongAudience = true;
  await expect(submit()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  system.policy.wrongAudience = false;
  expect(effects).toHaveLength(0);
  expect(reads).toEqual({ edge: 1, service: 0 });
  expect(await Promise.all([submit(), submit()])).toStrictEqual([output, output]);
  expect(reads).toEqual({ edge: 3, service: 2 });
  await expect(api.call('checkInVisitor', { ...input, expectedVersion: 2 }, { idempotencyKey }))
    .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', retry: 'NEVER' });
  record.authority = { ...record.authority, permissions: [] };
  await expect(submit()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(effects).toHaveLength(1);
  expect(effects[0].context.operationId).toBe(idempotencyKey);
});

it('rejects malformed service output, retaining an uncertain command outcome without a second effect', async ({ onTestFinished }) => {
  const system = harness();
  onTestFinished(system.close);
  const api = system.client();
  system.policy.invalidOutput = true;
  await expect(api.call('getVisitorItinerary', operations.getVisitorItinerary.example.input))
    .rejects.toMatchObject({ code: 'INTERNAL' });
  const idempotencyKey = randomUUID();
  const submit = () => api.call('checkInVisitor', operations.checkInVisitor.example.input, { idempotencyKey });
  await expect(submit()).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', retry: 'LOOKUP' });
  system.policy.invalidOutput = false;
  await expect(submit()).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', retry: 'LOOKUP' });
  expect(system.effects.filter(e => e.context.operation === 'checkInVisitor')).toHaveLength(1);
});
