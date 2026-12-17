import { describe, expect, it, vi } from 'vitest';
import type { Authority } from '@rmz/contracts/core';
import type { Pool, PoolClient } from '@rmz/db-core';
import type { DurableContext } from '@rmz/service-runtime';
import { createPostgresService, createService } from '../src/index.ts';
import { createStore } from '../src/model.ts';
import { a, b, configuration, operationId, publisher, ready, resource, time, worker } from './fixtures.ts';

const entry = {
  tenant_id: a.tenant, campus_id: a.campus, outlet_id: resource, delivery_id: 'delivery1',
  order_id: 'order1', customer_id: 'customer', destination_id: 'location1',
  created_at: new Date(time), updated_at: new Date(time), picked_up_at: null,
  runner_id: null, incoming_runner_id: null, failure_reason: null,
  version: '1', state: 'AVAILABLE',
};
const assigned = {
  ...entry, runner_id: a.principal, runner_shift_id: a.shiftId, runner_grant_id: a.grantId,
  runner_grant_version: '1', version: '2', state: 'ASSIGNED',
};
const picked = { ...assigned, version: '3', state: 'PICKED_UP', picked_up_at: new Date(time) };
const pending = {
  ...picked, version: '4', state: 'TRANSFER_PENDING', incoming_runner_id: b.principal, incoming_shift_id: b.shiftId,
  incoming_grant_id: b.grantId, incoming_grant_version: '1',
};
const delivered = { ...picked, version: '4', state: 'DELIVERED', updated_at: new Date('2026-03-14T11:29:01.002Z') };
const completedAt = delivered.updated_at.toISOString();
const call = {
  domain: 'runner-delivery', authority: a, tenant: a.tenant, campus: a.campus, operation: 'completeDelivery',
  input: { id: entry.delivery_id, expectedVersion: 3 }, correlationId: 'trace', operationId: operationId(1),
};
function context(actor: Authority, query: (statement: string) => unknown): DurableContext {
  return {
    actor, service: call.domain, client: { query } as unknown as PoolClient,
    set: () => new Set(), map: () => new Map(), list: () => [], secret: () => Buffer.alloc(32, 17),
    publish: vi.fn(), afterCommit: vi.fn(), beforeCommit: vi.fn(),
    seal: () => { throw new Error('Unexpected write'); },
    open: () => { throw new Error('Unexpected read'); },
  };
}

describe('S07 · PostgreSQL adapter', () => {
  it('hydrates one canonical reference for the active runner, order and pending recipient', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [pending] });
    const store = createStore(configuration, context(b, query));
    await store.load(b);
    await store.load(b);
    expect(query).toHaveBeenCalledTimes(1);
    const job = store.find(b, pending.delivery_id);
    expect(store.active.get(a.principal)).toBe(job);
    expect(store.forOrder(b, pending.order_id)).toBe(job);
    expect(job.incoming).toEqual({ principal: b.principal, grantId: b.grantId, grantVersion: 1, shiftId: b.shiftId });
    expect(job.pickedUpAt).toBe(time);
    await expect(store.load(a)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('uses the inserted order reference and fails closed when a competing insert won', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [entry], rowCount: 1 });
    const service = createService(configuration, context(worker, query));
    expect(await service.consume(ready(), worker)).toBe(entry.delivery_id);
    expect(query.mock.calls[1][1]).toEqual([
      worker.tenant, worker.campus, expect.any(String), entry.order_id, resource, 'customer', 'location1', 3,
    ]);
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [], rowCount: 0 });
    await expect(createService(configuration, context(worker, query)).consume(ready(), worker))
      .rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('uses the database time for the immutable proof, publishes once and reads the canonical outbox', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('SELECT *')) return { rows: [picked] };
      if (sql.includes('UPDATE delivery_jobs')) return { rows: [delivered], rowCount: 1 };
      return { rows: [] };
    });
    const state = context(a, query);
    const service = createService(configuration, state);
    const result = await service.dispatch(call);
    expect(result).toMatchObject({ state: 'DELIVERED', completedAt, updatedAt: completedAt });
    expect(await service.dispatch(call)).toEqual(result);
    expect(state.publish).toHaveBeenCalledTimes(1);
    const [event, businessKey] = vi.mocked(state.publish).mock.calls[0];
    expect(businessKey).toBe('order1');
    expect(event).toMatchObject({ time: completedAt, data: { orderId: 'order1', deliveryId: entry.delivery_id, completedAt } });
    const reader = context(publisher, async sql => ({ rows: sql.includes('outbox_events') ? [{ envelope: event }] : [] }));
    expect(await createService(configuration, reader).outbox(publisher)).toEqual([event]);
  });

  it.each([
    ['unique', 'CONFLICT'],
    ['version', 'VERSION_CONFLICT'],
  ])('rolls back a %s collision before any publication', async (cause, code) => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('SELECT *')) return { rows: [picked] };
      if (cause === 'unique' && sql.includes('UPDATE delivery_jobs')) throw Object.assign(new Error(), { code: '23505' });
      return { rows: [], rowCount: 0 };
    });
    const state = context(a, query);
    await expect(createService(configuration, state).dispatch(call)).rejects.toMatchObject({ code });
    expect(query).toHaveBeenCalledWith('ROLLBACK TO SAVEPOINT delivery_transition');
    expect(state.publish).not.toHaveBeenCalled();
  });

  it('confirms only the exact committed proof, checks late revocation and avoids a reverse repository lock', async () => {
    let active = true;
    let revokeOnRead = false;
    const query = vi.fn(async (sql: string) => {
      if (sql === 'COMMIT') return { command: 'COMMIT' };
      if (sql.includes('SELECT completed_at')) {
        if (revokeOnRead) active = false;
        return { rowCount: 1, rows: [{ completed_at: delivered.updated_at }] };
      }
      return { rowCount: 1 };
    });
    const pool = { connect: async () => ({
      getTransactionStatus: vi.fn().mockReturnValueOnce('I').mockReturnValue('T'),
      query, release: vi.fn(),
    }) } as unknown as Pool;
    const durable = createPostgresService(configuration, {
      pool, key: Buffer.alloc(32, 11), verify: () => active,
    });
    const ref = { tenant: a.tenant, campus: a.campus, outletId: resource, orderId: 'order1' };
    const check = () => durable.verifyDelivery(ref, entry.delivery_id, completedAt, worker);
    await expect(check()).resolves.toBe(true);
    await expect(durable.verifyDelivery(ref, entry.delivery_id, time, worker)).resolves.toBe(false);
    await expect(durable.verifyDelivery(ref, entry.delivery_id, completedAt, a)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(query.mock.calls.some(([statement]) => statement.includes('pg_advisory'))).toBe(false);
    revokeOnRead = true;
    await expect(check()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(query).toHaveBeenCalledWith('ROLLBACK');
  });

  it('rechecks grant and current custody on cached commands, including pre-pickup release', async () => {
    const load = (row: unknown) => createService(configuration, context(a, async () => ({ rows: [row] })));
    await expect(load(delivered).checkReplay(call)).resolves.toBeUndefined();
    await expect(load({ ...entry, version: '3' }).checkReplay(call)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const release = { ...call, operation: 'releaseDelivery', input: { id: entry.delivery_id, expectedVersion: 2 } };
    await expect(load({ ...entry, version: '3' }).checkReplay(release)).resolves.toBeUndefined();
    await expect(load(assigned).checkReplay(release)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
