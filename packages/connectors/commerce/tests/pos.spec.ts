import { describe, expect, test, vi } from 'vitest';
import { createPosAdapter, createPosSimulator, posJournal } from '../src/index.ts';
import { menu, order, outlet, posContext as ctx, posOptions, store, ticket, time, value } from './fixtures.ts';

const submit = ctx('submit');
const lookup = ctx('lookup');
const check = ctx('menu');
const unknown = { status: 'UNKNOWN', retry: 'LOOKUP' };
const failure = (code: string) => ({ ok: false, error: { code } });
describe('POS checkout and recovery', () => {
  test('blocks all scope changes, non-service roles, stale grants, unsafe keys and forged funding', async () => {
    let active = true;
    const api = createPosSimulator({ ...posOptions(), authorize: async () => active });
    for (const k of Object.keys(outlet)) {
      expect((await api.menu(check, { ...outlet, [k]: 'other' })).ok).toBe(false);
    }
    for (const patch of [{ tenant: 'other' }, { campus: 'other' }, { resource: 'other' }, { role: 'outlet' }, { permissions: [] }]) {
      expect(await api.submit({ ...submit, authority: { ...submit.authority, ...patch } }, order)).toMatchObject(failure('FORBIDDEN'));
    }
    expect(await api.submit({ ...submit, operationId: 'x' }, order)).toMatchObject(failure('UNAUTHENTICATED'));
    expect(await api.submit(submit, { ...order, fulfilment: 'DESK' })).toMatchObject(failure('INVALID_INPUT'));
    expect(await api.submit(submit, { ...order, grossPaise: 1 })).toMatchObject(failure('INVALID_INPUT'));
    expect(value(await api.capabilities(ctx('capabilities'), outlet))).toEqual(posOptions().policy);
    expect(value(await api.submit(submit, order))).toMatchObject({ status: 'ACCEPTED' });
    active = false;
    expect(await api.submit(submit, order)).toMatchObject(failure('FORBIDDEN'));
    expect(await api.lookup(lookup, ticket)).toMatchObject(failure('FORBIDDEN'));
    expect(api.admin.calls('submit')).toBe(1);
  });

  test('unavailable writer fails closed. A grant revoked during price check blocks the write', async () => {
    const offline = createPosSimulator({ ...posOptions(), authorize: async () => { throw new Error('private'); } });
    expect(await offline.menu(check, outlet)).toMatchObject(failure('UNAVAILABLE'));
    expect(offline.admin.calls('menu')).toBe(0);
    let checks = 0;
    const changed = createPosSimulator({ ...posOptions(), authorize: async () => ++checks === 1 });
    expect(await changed.submit(submit, order)).toMatchObject(failure('FORBIDDEN'));
    expect(changed.admin.calls('submit')).toBe(0);
  });

  test('refuses stale or conflicting snapshots, prices, stock and missing lines', async () => {
    let clock = time;
    const api = createPosSimulator({ ...posOptions(), now: () => clock });
    expect(value(await api.menu(check, outlet))).toEqual(menu);
    for (const patch of [{ menuVersion: 2 }, { lines: [{ ...order.lines[0], quantity: 2 }], grossPaise: 40_000 },
      { lines: [{ ...order.lines[0], pricePaise: 1 }], grossPaise: 1 }, { lines: [{ ...order.lines[0], sku: 'other' }] }]) {
      expect(await api.submit(submit, { ...order, ...patch })).toMatchObject(failure('VERSION_CONFLICT'));
    }
    api.admin.setMenu({ ...menu, items: [] });
    expect(await api.menu(check, outlet)).toMatchObject(failure('VERSION_CONFLICT'));
    clock += 31_000;
    expect(await api.menu(check, outlet)).toMatchObject(failure('UNAVAILABLE'));
    expect(api.admin.calls('submit')).toBe(0);
  });

  test('accepts one stock decrement under concurrent submissions and survives duplicate readiness and reordered status', async () => {
    const api = createPosSimulator(posOptions());
    const results = await Promise.all([api.submit(submit, order), api.submit(ctx('submit', 'other'), order)]);
    expect(results.some(result => value(result).status === 'ACCEPTED')).toBe(true);
    expect(api.admin.calls('submit')).toBe(1);
    expect(value(await api.menu(check, outlet)).items[0].stock).toBe(0);
    expect(await api.submit(submit, { ...order, posReference: 'other' })).toMatchObject(failure('IDEMPOTENCY_CONFLICT'));
    expect(await api.lookup(lookup, { ...ticket, posReference: 'other' })).toMatchObject(failure('NOT_FOUND'));
    api.admin.observe(ticket.posReference, 'READY');
    const ready = value(await api.lookup(lookup, ticket));
    expect(ready.status).toEqual('READY');
    expect(value(await api.lookup(lookup, ticket))).toEqual(ready);
    api.admin.observe(ticket.posReference, 'PREPARING');
    expect(value(await api.lookup(lookup, ticket))).toEqual(ready);
    expect(await api.cancel(ctx('cancel'), { ...ticket, cancellationId: 'c', approvalId: 'a' })).toMatchObject(failure('FORBIDDEN'));
  });

  test.each(['AFTER_COMMIT', 'NO_REPLY'] as const)('resolves %s by lookup without another order', async fault => {
    const api = createPosSimulator({ ...posOptions(), timeoutMs: 5 });
    api.admin.failNext('submit', fault);
    expect(value(await api.submit(submit, order))).toEqual(unknown);
    expect(value(await api.submit(ctx('submit', 'other'), order))).toEqual(unknown);
    expect(value(await api.lookup(lookup, ticket)).status).toEqual('ACCEPTED');
    expect(value(await api.submit(submit, order)).status).toEqual('ACCEPTED');
    expect(api.admin.calls('submit')).toBe(1);
    api.admin.observe(ticket.posReference, 'REJECTED');
    expect(value(await api.lookup(lookup, ticket)).status).toBe('REJECTED');
    api.admin.observe(ticket.posReference, 'READY');
    expect(await api.lookup(lookup, ticket)).toMatchObject(failure('CONFLICT'));
    expect(value(await api.submit(submit, order)).status).toBe('REJECTED');
  });

  test('only one explicit fresh same-order retry after an inconclusive original reference lookup', async () => {
    const api = createPosSimulator(posOptions());
    api.admin.failNext('submit', 'BEFORE_RECEIPT');
    expect(value(await api.submit(submit, order))).toEqual(unknown);
    expect(value(await api.lookup(lookup, ticket))).toEqual(unknown);
    expect(value(await api.submit(submit, order))).toEqual(unknown);
    api.admin.failNext('submit', 'BEFORE_RECEIPT');
    expect(value(await api.submit(ctx('submit', 'retry'), order))).toEqual(unknown);
    expect(value(await api.lookup(lookup, ticket))).toEqual(unknown);
    expect(value(await api.submit(ctx('submit', 'exhausted'), order))).toEqual(unknown);
    expect(api.admin.calls('submit')).toBe(2);
  });

  test('denies lookup-free retry and retries after the review deadline', async () => {
    for (const supported of [true, false]) {
      let clock = time;
      const options = posOptions();
      if (!supported) options.policy = { ...options.policy, lookup: 'UNAVAILABLE', retryLimit: 0 };
      const api = createPosSimulator({ ...options, now: () => clock });
      api.admin.failNext('submit', 'BEFORE_RECEIPT');
      await api.submit(submit, order);
      const original = await api.lookup(lookup, ticket);
      expect(original.ok).toBe(supported);
      clock += 60_000;
      expect(value(await api.submit(ctx('submit', 'late'), order))).toEqual(unknown);
      expect(api.admin.calls('submit')).toBe(1);
    }
  });

  test('recover cancellation without replay and queue signed callback once', async () => {
    const api = createPosSimulator(posOptions());
    const cancel = { ...ticket, cancellationId: 'cancel', approvalId: 'ok' };
    await api.submit(submit, order);
    api.admin.failNext('cancel', 'AFTER_COMMIT');
    expect(value(await api.cancel(ctx('cancel'), cancel))).toEqual(unknown);
    expect(value(await api.cancel(ctx('cancel'), cancel))).toEqual(unknown);
    const callback = api.admin.callback(ticket.posReference, 'e1');
    expect(await api.receiveCallback({ ...callback, signature: 'wrong' })).toBe('DENIED');
    expect(await api.receiveCallback(api.admin.callback('missing', 'other'))).toBe('DENIED');
    expect(await api.receiveCallback(callback)).toBe('QUEUED');
    expect(await api.receiveCallback(callback)).toBe('DUPLICATE');
    expect(await api.admin.inbox()).toHaveLength(1);
    expect(value(await api.lookup(lookup, ticket)).status).toEqual('CANCELLED');
    expect(value(await api.cancel(ctx('cancel'), cancel)).status).toBe('CANCELLED');
    expect(api.admin.calls('cancel')).toBe(1);
  });

  test('injected transport cannot attach a foreign ticket, simulate in production or retry after restart', async () => {
    const route = { ...outlet, environment: 'LIVE' } as const;
    const send = vi.fn(async ({ operation }: { operation: string }) => operation === 'menu'
      ? { ...menu, route } : { ...ticket, route: { ...route, tenantId: 'other' }, status: 'READY', eventId: 'e', posOrderId: 'p' });
    const settings = { ...posOptions(), route, repository: store(posJournal()),
      transport: { environment: 'LIVE' as const, authenticate: async () => null, send } };
    expect(() => createPosAdapter({ ...settings, route: outlet })).toThrow();
    expect(() => createPosSimulator({ ...posOptions(), route })).toThrow();
    const api = createPosAdapter(settings);
    expect(value(await api.submit(submit, { ...order, route }))).toEqual(unknown);
    const resumed = createPosAdapter(settings);
    expect(value(await resumed.submit(submit, { ...order, route }))).toEqual(unknown);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await resumed.lookup(lookup, { ...ticket, route })).toMatchObject(failure('CONFLICT'));
  });
});
