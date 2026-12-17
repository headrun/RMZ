import { describe, expect, it, vi } from 'vitest';
import { type Authority } from '@rmz/contracts/core';
import { domain as identity } from '@rmz/contracts/identity-and-tenancy';
import { domain as visitors } from '@rmz/contracts/visitors-and-parcels';
import { defineService, ServiceError, type Context, type GatewayCall } from '../src/index.ts';

const operationId = 'operation-synthetic-01';
const authority: Authority = {
  principal: 'reception-a', grantId: 'grant-a', grantVersion: 2, sessionId: 'session-a',
  tenant: 'tenant-a', campus: 'campus-a', role: 'reception', resource: 'desk-a', shiftId: 'shift-a',
  permissions: ['visitors-and-parcels.checkInVisitor', 'visitors-and-parcels.checkOutVisitor',
    'visitors-and-parcels.resolveVisitorScan'],
};
const request = { id: 'visit-a', memberId: 'guest-a', expectedVersion: 3, validationId: 'validation-a' };
const response = {
  id: 'visit-a', memberId: 'guest-a', state: 'ARRIVED', version: 4,
  arrivalId: 'arrival-a', confirmedAt: '2026-12-16T04:00:00Z',
};

function call(overrides: Partial<GatewayCall> = {}): GatewayCall {
  return {
    domain: visitors.name, operation: 'checkInVisitor', tenant: authority.tenant, campus: authority.campus,
    input: { ...request }, authority: structuredClone(authority), operationId, correlationId: 'trace-a',
    ...overrides,
  };
}
const read = () => call({ operation: 'resolveVisitorScan', input: { id: 'scan-a' }, operationId: undefined });

describe('W-13 reception and shared command dispatch', () => {
  it('uses only registered operations and handlers, including when given prototype keys', async () => {
    const service = defineService(visitors, {});
    await expect(service.dispatch(JSON.parse('null'))).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    for (const bad of [{ domain: 'mobility' }, { operation: 'missing' }, { operation: 'constructor' },
      { operation: 'toString' }, { operation: '__proto__' }]) {
      await expect(service.dispatch(call(bad))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    await expect(service.dispatch(call())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('rejects malformed headers, missing and short mutation keys and invalid or additional inputs before effects', async () => {
    const checkInVisitor = vi.fn(() => response);
    const service = defineService(visitors, { checkInVisitor });
    for (const bad of [
      { operationId: undefined }, { operationId: 'a'.repeat(21) }, { operationId: 'b'.repeat(129) },
      { operationId: 'a'.repeat(22) + '/' }, { correlationId: 'two words' }, { tenant: '' }, { campus: '../other' },
      { input: { ...request, expectedVersion: -1 } }, { input: { ...request, role: 'site-admin' } },
      { input: { ...request, authority } }, { input: {} },
    ]) {
      await expect(service.dispatch(call(bad))).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
    expect(checkInVisitor).not.toHaveBeenCalled();
    await expect(service.dispatch(call({ operationId: 'a'.repeat(22) }))).resolves.toEqual(response);
  });

  it('requires current scoped authority and exact permission again before revealing a stored outcome', async () => {
    const checkInVisitor = vi.fn(() => response);
    const service = defineService(visitors, { checkInVisitor });
    await service.dispatch(call());
    for (const bad of [undefined, { ...authority, sessionId: '' }, { ...authority, extra: 'claim' }]) {
      await expect(service.dispatch(call({ authority: bad }))).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    }
    for (const bad of [
      { tenant: 'tenant-b' }, { campus: 'campus-b' }, { permissions: [] }, { permissions: ['*'] },
      { permissions: ['visitors-and-parcels.*'] }, { grantVersion: 3 }, { shiftId: 'shift-b' }, { shiftId: undefined },
      { sessionId: 'replacement-session' },
    ]) {
      await expect(service.dispatch(call({ authority: { ...authority, ...bad } }))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(service.dispatch(call())).resolves.toEqual(response);
    expect(checkInVisitor).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent commands, snapshots verified scope and rejects changed payloads even in flight', async () => {
    let count = 0;
    const traceparent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const service = defineService(visitors, {
      async checkInVisitor(input, context) {
        count++;
        expect(input).toEqual(request);
        expect(context.authority).toEqual(authority);
        expect(context.operationId).toBe(operationId);
        expect(context.traceparent).toBe(traceparent);
        expect(context).not.toHaveProperty('input');
        await waiting;
        return response;
      },
    });
    const original = call({ traceparent });
    const first = service.dispatch(original);
    original.input.memberId = 'changed-after-dispatch';
    original.authority!.permissions.length = 0;
    const second = service.dispatch(call({ correlationId: 'trace-b', input: {
      validationId: request.validationId, expectedVersion: 3, memberId: 'guest-a', id: 'visit-a',
    } }));
    const changed = call({ input: { ...request, expectedVersion: 4 } });
    await expect(service.dispatch(changed)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    release();
    const results = await Promise.all([first, second]);
    expect(results).toEqual([response, response]);
    expect(results[0]).not.toBe(results[1]);
    Object.assign(results[0] as object, { state: 'tampered' });
    await expect(service.dispatch(call())).resolves.toEqual(response);
    await expect(service.dispatch(changed)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(count).toBe(1);
  });

  it('separates journal entries by scope, command, operation key and instance', async () => {
    let count = 0;
    const make = () => defineService(visitors, {
      checkInVisitor: () => ({ ...response, arrivalId: 'arrival-' + ++count }),
      checkOutVisitor: () => ({
        id: 'visit-a', memberId: 'guest-a', version: 5, state: 'CHECKED_OUT', checkedOutAt: '2026-12-16T09:00:00Z',
      }),
    });
    const service = make();
    const scopes = [{}, { tenant: 'tenant-b' }, { campus: 'campus-b' }, { principal: 'reception-b' },
      { grantId: 'grant-b' }, { role: 'lobby-manager' }, { resource: 'desk-b' }];
    for (const [index, change] of scopes.entries()) {
      const actor = { ...authority, ...change };
      const scoped = call({ tenant: actor.tenant, campus: actor.campus, authority: actor });
      await expect(service.dispatch(scoped)).resolves.toMatchObject({ arrivalId: 'arrival-' + (index + 1) });
      await expect(service.dispatch(scoped)).resolves.toMatchObject({ arrivalId: 'arrival-' + (index + 1) });
    }
    await expect(service.dispatch(call({ operation: 'checkOutVisitor',
      input: { id: 'visit-a', memberId: 'guest-a', expectedVersion: 4 } }))).resolves.toMatchObject({ state: 'CHECKED_OUT' });
    await service.dispatch(call({ operationId: operationId + '-new' }));
    await make().dispatch(call());
    expect(count).toBe(scopes.length + 2);
  });

  it('never replays GETs and filters errors and invalid outputs before returning to the gateway', async () => {
    const scan = { target: { kind: 'VISITOR', id: 'visit-a', memberId: 'guest-a', version: 4 } };
    const resolveVisitorScan = vi.fn()
      .mockReturnValueOnce(scan)
      .mockReturnValueOnce({ ...scan, extra: 'private' })
      .mockReturnValueOnce({ target: { ...scan.target, internal: 'private' } })
      .mockRejectedValueOnce(new Error('private'));
    const service = defineService(visitors, { resolveVisitorScan });
    await expect(service.dispatch(read())).resolves.toEqual(scan);
    for (let i = 0; i < 3; i++) {
      await expect(service.dispatch(read())).rejects.toMatchObject({ code: 'INTERNAL', message: 'INTERNAL' });
    }
    await expect(service.dispatch({ ...read(), authority: undefined })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(resolveVisitorScan).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['lost reply', () => { throw new Error('private'); }, 'UNKNOWN_OUTCOME'],
    ['invalid response', () => ({ ...response, extra: 'private' }), 'UNKNOWN_OUTCOME'],
    ['pending status', () => { throw new ServiceError('UNKNOWN_OUTCOME'); }, 'UNKNOWN_OUTCOME'],
    ['known rejection', () => { throw Object.assign(new ServiceError('VERSION_CONFLICT'), { message: 'private' }); }, 'VERSION_CONFLICT'],
  ] as const)('keeps the effect at most once for %s', async (_label, run, code) => {
    const handler = vi.fn(run);
    const service = defineService(visitors, { checkInVisitor: handler });
    for (let i = 0; i < 2; i++) {
      await expect(service.dispatch(call())).rejects.toMatchObject({ code, message: code });
    }
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe('W-01 pre-session access', () => {
  const bootstrap = (operation: 'requestOtp' | 'verifySignIn') => call({
    domain: identity.name, operation, authority: undefined, input: identity.operations[operation].example.input,
  });

  it('supplies only a synthetic scoped context for the two exact bootstrap routes', async () => {
    const observed: Context[] = [];
    const service = defineService(identity, {
      requestOtp(_input, context) {
        observed.push(context);
        return { challengeId: 'challenge-a' };
      },
      verifySignIn(_input, context) {
        observed.push(context);
        return { result: { state: 'REVIEW', caseId: 'case-a' } };
      },
    });
    for (const key of ['requestOtp', 'verifySignIn'] as const) {
      await service.dispatch(bootstrap(key));
      await expect(service.dispatch({ ...bootstrap(key), authority: { ...authority, role: 'site-admin' } }))
        .rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(observed).toHaveLength(2);
    for (const { authority: actor } of observed) {
      expect(actor).toMatchObject({ tenant: 'tenant-a', campus: 'campus-a', role: 'bootstrap',
        permissions: ['identity-and-tenancy.bootstrap'] });
    }
    await expect(service.dispatch({ ...bootstrap('requestOtp'), operation: 'getIdentitySession',
      operationId: undefined, input: {} })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('rejects reserved vault scope for anonymous and authenticated calls', async () => {
    const denied = vi.fn();
    const service = defineService(identity, { requestOtp: denied, getIdentitySession: denied });
    for (const override of [{ tenant: 'identity-vault' }, { campus: 'identity-vault' }]) {
      await expect(service.dispatch({ ...bootstrap('requestOtp'), ...override }))
        .rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(service.dispatch(call({
        ...override, domain: identity.name, operation: 'getIdentitySession', input: {}, operationId: undefined,
        authority: { ...authority, ...override, permissions: ['identity-and-tenancy.getIdentitySession'] },
      }))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(denied).not.toHaveBeenCalled();
  });

  it.each(['verifySignIn', 'issueLoginCode', 'issueVisitorHandoff'] as const)(
    'discloses %s only to the first caller and never reruns it', async (operation) => {
      const spec = identity.operations[operation];
      const handler = vi.fn(() => spec.example.output);
      const service = defineService(identity, { [operation]: handler });
      const command = call({
        domain: identity.name, operation, input: spec.example.input,
        authority: operation === 'verifySignIn' ? undefined : { ...authority, permissions: [spec.permission] },
      });
      const [first, duplicate] = await Promise.allSettled([service.dispatch(command), service.dispatch(command)]);
      expect(first).toEqual({ status: 'fulfilled', value: spec.example.output });
      expect(duplicate).toMatchObject({ status: 'rejected', reason: { code: 'UNKNOWN_OUTCOME' } });
      await expect(service.dispatch(command)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
      expect(handler).toHaveBeenCalledTimes(1);
    });

  it('counts a rejected proof once and refuses a different proof under the same key', async () => {
    const verifySignIn = vi.fn(() => { throw new ServiceError('UNAUTHENTICATED'); });
    const service = defineService(identity, { verifySignIn });
    const command = bootstrap('verifySignIn');
    for (let n = 0; n < 2; n++) {
      await expect(service.dispatch(command)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    }
    await expect(service.dispatch({ ...command, input: { proof: { kind: 'CODE', code: 'Z'.repeat(43) } } }))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(verifySignIn).toHaveBeenCalledTimes(1);
  });

  it('rejects bootstrap lookalikes with a different method, path, operation, permission or domain', async () => {
    const requestOtp = identity.operations.requestOtp;
    for (const spec of [
      { ...requestOtp, method: 'GET' as const },
      { ...requestOtp, path: '/api/v1/unrelated' as const },
      { ...requestOtp, permission: 'identity-and-tenancy.requestOtp' },
    ]) {
      const service = defineService({ ...identity, operations: { requestOtp: spec } }, {});
      await expect(service.dispatch(bootstrap('requestOtp'))).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    }
    const service = defineService({ ...identity, operations: { other: requestOtp } }, {});
    await expect(service.dispatch({ ...bootstrap('requestOtp'), operation: 'other' }))
      .rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    const wrong = defineService({ ...identity, name: 'other' }, {});
    await expect(wrong.dispatch({ ...bootstrap('requestOtp'), domain: 'other' }))
      .rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
});
