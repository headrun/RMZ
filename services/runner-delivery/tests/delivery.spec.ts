import { describe, expect, it, vi } from 'vitest';
import { type Authority, type Input, type Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/runner-delivery';
import { createService, type Options } from '../src/index.ts';

import {
  time, tenant, campus, resource, a, b, c, employee, outlet, worker, publisher, ready,
  revoked, offboarded, operationId, address, getOrder, configuration,
} from './fixtures.ts';

function deferred<T>() {
  let resolve!: (data: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(overrides: Options = {}) {
  const service = createService({
    ...configuration,
    ...overrides,
  });
  let sequence = 0;
  async function send<K extends keyof typeof domain.operations>(
    who: Authority, operation: K, input: Input<K>, eventId = operationId(++sequence),
  ) {
    const response = await service.dispatch({
      domain: domain.name, operation, tenant: who.tenant, campus: who.campus, correlationId: 'trace1',
      authority: who, input, ...(domain.operations[operation].method === 'POST' ? { operationId: eventId } : {}),
    });
    return response as Output<K>;
  }
  async function seed(orderId = 'order1', scope = worker) {
    const id = await service.consume(ready(orderId, scope), scope);
    if (!id) throw new Error('Expected a desk order');
    return id;
  }
  async function picked() {
    const id = await seed();
    await send(a, 'claimDelivery', { id, expectedVersion: 1 });
    await send(a, 'pickUpDelivery', { id, expectedVersion: 2 });
    return id;
  }
  return { service, send, seed, picked };
}

const forbidden = { code: 'FORBIDDEN' };
const conflict = { code: 'CONFLICT' };

describe('PRD-14 · intake and isolation', () => {
  it('requires a verified funded desk commitment and deduplicates transport and order keys', async () => {
    const { service, send } = fixture();
    const event = ready();
    const one = await Promise.all([
      service.consume(event, worker), service.consume({ ...event, id: 'another-event' }, worker),
      service.consume(event, worker),
    ]);
    expect(new Set(one).size).toBe(1);
    expect(await service.consume(event, worker)).toBe(one[0]);
    expect(await service.consume({ ...event, id: 'late-event' }, worker)).toBe(one[0]);
    await expect(service.consume({ ...event, time: '2026-03-14T11:26:00Z' }, worker))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const pickup = ready('walk-up');
    pickup.data.fulfilment = 'PICKUP';
    expect(await service.consume(pickup, worker)).toBeUndefined();
    expect((await send(a, 'listDeliveryJobs', {})).items).toEqual([
      { id: one[0], outletId: resource, version: 1, state: 'AVAILABLE', action: 'CLAIM' },
    ]);
    expect((await fixture().send(a, 'listDeliveryJobs', {})).items).toEqual([]);
    for (const result of [{ funded: false }, { status: 'REJECTED' }, { version: 2 }, { fulfilment: 'PICKUP' }]) {
      const blocked = fixture({ loadOrder: async q => ({ ...(await getOrder(q, worker))!, ...result }) });
      await expect(blocked.seed()).rejects.toMatchObject(conflict);
      expect((await blocked.send(a, 'listDeliveryJobs', {})).items).toHaveLength(0);
    }
  });

  it('rejects malformed or foreign envelopes, payloads, worker grants and unconfirmed dependencies', async () => {
    const { service } = fixture();
    const event = ready();
    for (const patch of [
      { type: 'unknown.topic' }, { subject: 'other' }, { data: { ...event.data, desk: 'spoofed' } }, { id: '' },
    ]) {
      await expect(service.consume({ ...event, ...patch }, worker)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
    for (const patch of [
      { source: '/services/forged' }, { tenantid: 'foreign' }, { campusid: 'foreign' },
      { data: { ...event.data, outletId: 'foreign' } },
    ]) await expect(service.consume({ ...event, ...patch }, worker)).rejects.toMatchObject(forbidden);
    await expect(service.consume(event, a)).rejects.toMatchObject(forbidden);
    await expect(service.consume(event, { ...worker, permissions: [] })).rejects.toMatchObject(forbidden);
    await expect(createService().consume(event, worker)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(fixture({ isCurrent: () => false }).seed()).rejects.toMatchObject(forbidden);
    await expect(fixture({ loadOrder: () => null }).seed()).rejects.toMatchObject(forbidden);
    const read = vi.fn().mockRejectedValueOnce(new Error('offline')).mockImplementation(getOrder);
    const retry = fixture({ loadOrder: read });
    await expect(retry.seed()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(retry.seed()).resolves.toBeTruthy();
  });

  it('scopes progress by customer or outlet, including identical order references across campuses and tenants', async () => {
    const { send, seed, service } = fixture();
    const id = await seed();
    for (const other of [{ tenant: 't2' }, { campus: 'c2' }]) {
      const alternate = await seed('order1', { ...worker, ...other });
      expect(alternate).not.toBe(id);
      expect((await send({ ...employee, ...other }, 'getDeliveryProgress', { id: 'order1' })).id).toBe(alternate);
      await expect(send({ ...a, ...other }, 'claimDelivery', { id, expectedVersion: 1 })).rejects.toMatchObject(forbidden);
    }
    const assigned = await send(a, 'claimDelivery', { id, expectedVersion: 1 });
    const visible = { id, state: 'ASSIGNED', version: 2, updatedAt: time };
    expect(assigned).toEqual(visible);
    for (const person of [outlet, employee]) {
      expect(await send(person, 'getDeliveryProgress', { id: 'order1' })).toEqual(visible);
    }
    for (const person of [a, { ...employee, principal: 'another' }, { ...employee, resource: 'foreign' },
      { ...outlet, resource: 'other' }, { ...outlet, shiftId: undefined }]) {
      await expect(send(person, 'getDeliveryProgress', { id: 'order1' })).rejects.toMatchObject(forbidden);
    }
    await expect(send(outlet, 'getDeliveryProgress', { id: 'absent' })).rejects.toMatchObject(forbidden);
    await expect(service.dispatch({
      domain: domain.name, operation: 'listDeliveryJobs', tenant, campus: 'other', authority: a,
      correlationId: 'test', input: {},
    })).rejects.toMatchObject(forbidden);
    for (const person of [outlet, { ...a, shiftId: undefined }, { ...a, permissions: [] }]) {
      await expect(send(person, 'listDeliveryJobs', {})).rejects.toMatchObject(forbidden);
    }
  });

  it('binds cursors to an authorised queue and forbids copying them across duties', async () => {
    const { seed, send } = fixture();
    await Promise.all(Array.from({ length: 52 }, (_, i) => seed('order-' + i)));
    const first = await send(a, 'listDeliveryJobs', {});
    const cursor = first.nextCursor!;
    const last = await send(a, 'listDeliveryJobs', { cursor });
    expect(first.items).toHaveLength(50);
    expect(last.items).toHaveLength(2);
    expect(last.nextCursor).toBeUndefined();
    expect(new Set([...first.items, ...last.items].map(job => job.id)).size).toBe(52);
    await expect(send(b, 'listDeliveryJobs', { cursor })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await send(a, 'claimDelivery', { id: first.items[0].id, expectedVersion: 1 });
    await expect(send(a, 'listDeliveryJobs', { cursor })).rejects.toMatchObject(conflict);
  });
});

describe('W-19 · custody and one-tap proof', () => {
  it('serializes one runner against two claims across scopes and two runners against one job', async () => {
    const { seed, send } = fixture();
    const j1 = await seed();
    const j2 = await seed('order2');
    const j3 = await seed('order3', { ...worker, campus: 'c2' });
    const claims = await Promise.allSettled([j1, j2].map(id => send(a, 'claimDelivery', { id, expectedVersion: 1 })));
    expect(claims.map(item => item.status).sort()).toEqual(['fulfilled', 'rejected']);
    const active = (await send(a, 'listDeliveryJobs', {})).items;
    expect(active).toHaveLength(1);
    expect(active[0].action).toBe('CONTINUE');
    const moved = { ...a, campus: 'c2', grantId: 'other-duty' };
    expect((await send(moved, 'listDeliveryJobs', {})).items).toHaveLength(0);
    await expect(send(moved, 'claimDelivery', { id: j3, expectedVersion: 1 })).rejects.toMatchObject(conflict);
    const id = active[0].id;
    await expect(send(a, 'completeDelivery', { id, expectedVersion: 2 })).rejects.toMatchObject(conflict);
    await send(a, 'releaseDelivery', { id, expectedVersion: 2 });
    const bids = await Promise.allSettled([b, c].map(person => send(person, 'claimDelivery', { id, expectedVersion: 3 })));
    expect(bids.map(item => item.status).sort()).toEqual(['fulfilled', 'rejected']);
    await expect(send(a, 'getDeliveryDestination', { id })).rejects.toMatchObject(forbidden);
  });

  it('shares the exact destination only with the active runner and discards late disclosure', async () => {
    const pending = deferred<typeof address>();
    const loaded = deferred<void>();
    let pause = false;
    const { send, seed } = fixture({ loadDestination: () => { if (pause) loaded.resolve(); return pause ? pending.promise : address; } });
    const id = await seed();
    await expect(send(a, 'getDeliveryDestination', { id })).rejects.toMatchObject(forbidden);
    await send(a, 'claimDelivery', { id, expectedVersion: 1 });
    expect(await send(a, 'getDeliveryDestination', { id })).toEqual({
      id, orderId: 'order1', outletId: resource, version: 2, tower: 'West', floor: '2', desk: 'F-3',
    });
    for (const person of [b, outlet, { ...a, shiftId: 'other' }, { ...a, grantVersion: 2 }, { ...a, resource: 'o2' }]) {
      await expect(send(person, 'getDeliveryDestination', { id })).rejects.toMatchObject(forbidden);
    }
    pause = true;
    const late = send(a, 'getDeliveryDestination', { id });
    await loaded.promise;
    await send(a, 'releaseDelivery', { id, expectedVersion: 2 });
    await send(b, 'claimDelivery', { id, expectedVersion: 3 });
    pending.resolve(address);
    await expect(late).rejects.toMatchObject(forbidden);
    const wrong = fixture({ loadDestination: () => ({ ...address, campus: 'c2' }) });
    await expect(wrong.send(a, 'getDeliveryDestination', { id: await wrong.picked() })).rejects.toMatchObject(forbidden);
  });

  it('preserves failed attempts, locks pending custody, and requires the nominated incoming operator', async () => {
    const { send, picked, service } = fixture();
    const id = await picked();
    const offer = { id, expectedVersion: 3, incomingShiftId: b.shiftId! };
    await expect(send(a, 'releaseDelivery', { id, expectedVersion: 3 })).rejects.toMatchObject(conflict);
    await expect(send(a, 'offerDeliveryTransfer', { ...offer, incomingShiftId: 'missing' })).rejects.toMatchObject(forbidden);
    await expect(send(a, 'offerDeliveryTransfer', { ...offer, incomingShiftId: a.shiftId! })).rejects.toMatchObject(conflict);
    await send(a, 'offerDeliveryTransfer', offer);
    expect((await send(b, 'listDeliveryJobs', {})).items[0].action).toBe('ACCEPT_CUSTODY');
    await expect(send(b, 'getDeliveryDestination', { id })).rejects.toMatchObject(forbidden);
    await expect(send(a, 'completeDelivery', { id, expectedVersion: 4 })).rejects.toMatchObject(conflict);
    await expect(send(a, 'acceptDeliveryTransfer', { id, expectedVersion: 4 })).rejects.toMatchObject(forbidden);
    await expect(send(c, 'acceptDeliveryTransfer', { id, expectedVersion: 4 })).rejects.toMatchObject(forbidden);
    await expect(send(a, 'reportDeliveryFailure', { id, expectedVersion: 4, reason: 'DESK_INACCESSIBLE' }))
      .rejects.toMatchObject(conflict);
    await send(a, 'reportDeliveryFailure', { id, expectedVersion: 4, reason: 'TRANSFER_FAILED' });
    await expect(send(b, 'acceptDeliveryTransfer', { id, expectedVersion: 4 })).rejects.toMatchObject(forbidden);
    await send(a, 'reportDeliveryFailure', { id, expectedVersion: 5, reason: 'RECIPIENT_UNAVAILABLE' });
    await send(a, 'offerDeliveryTransfer', { ...offer, expectedVersion: 6 });
    await send(b, 'acceptDeliveryTransfer', { id, expectedVersion: 7 });
    await expect(send(a, 'getDeliveryDestination', { id })).rejects.toMatchObject(forbidden);
    expect((await send(b, 'getDeliveryDestination', { id })).desk).toBe(address.desk);
    expect((await send(a, 'listDeliveryJobs', {})).items).toHaveLength(0);
    const logs = await service.readAudit(worker);
    expect(logs.filter(row => row.reason).map(row => row.reason)).toEqual(['TRANSFER_FAILED', 'RECIPIENT_UNAVAILABLE']);
    expect(logs.find(row => row.operation === 'acceptDeliveryTransfer')?.holder?.principal).toBe('b');
    expect(JSON.stringify(logs)).not.toContain(address.desk);
  });

  it('checks incoming capacity at acceptance and leaves custody with the sender on conflict', async () => {
    const { send, picked, seed } = fixture();
    const id = await picked();
    const other = await seed('order2');
    await send(a, 'offerDeliveryTransfer', { id, expectedVersion: 3, incomingShiftId: b.shiftId! });
    await send(b, 'claimDelivery', { id: other, expectedVersion: 1 });
    await expect(send(b, 'acceptDeliveryTransfer', { id, expectedVersion: 4 })).rejects.toMatchObject(conflict);
    expect((await send(a, 'getDeliveryDestination', { id })).version).toBe(4);
    await send(b, 'releaseDelivery', { id: other, expectedVersion: 2 });
    const results = await Promise.allSettled([
      send(b, 'acceptDeliveryTransfer', { id, expectedVersion: 4 }),
      send(b, 'claimDelivery', { id: other, expectedVersion: 3 }),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  });

  it('deduplicates retries and concurrent taps, records one immutable proof and emits one minimal event', async () => {
    const { send, picked, seed, service } = fixture();
    const id = await picked();
    const input = { id, expectedVersion: 3 };
    const ref = { tenant, campus, outletId: resource, orderId: 'order1' };
    expect(await service.verifyDelivery(ref, id, time, worker)).toBe(false);
    const first = operationId(82);
    const results = await Promise.allSettled([first, first, operationId(83)].map(k => send(a, 'completeDelivery', input, k)));
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected']);
    const proof = await send(a, 'completeDelivery', input, first);
    expect(proof).toEqual({ id, version: 4, updatedAt: time, state: 'DELIVERED', orderId: 'order1', completedAt: time });
    expect(await service.verifyDelivery(ref, id, time, worker)).toBe(true);
    expect(await service.verifyDelivery(ref, id, '2026-03-14T11:26:00Z', worker)).toBe(false);
    expect(await service.verifyDelivery(ref, 'another', time, worker)).toBe(false);
    await expect(service.verifyDelivery(ref, id, time, a)).rejects.toMatchObject(forbidden);
    await expect(service.verifyDelivery({ ...ref, tenant: 'other' }, id, time, worker)).rejects.toMatchObject(forbidden);
    await expect(send(a, 'completeDelivery', { id, expectedVersion: 4 }, first)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(send(a, 'completeDelivery', { id, expectedVersion: 4 })).rejects.toMatchObject(conflict);
    await expect(send(a, 'getDeliveryDestination', { id })).rejects.toMatchObject(forbidden);
    expect(await service.outbox(publisher)).toEqual([expect.objectContaining({
      source: '/services/runner-delivery', type: 'delivery.completed', subject: id, tenantid: tenant, campusid: campus,
      causationid: first, entityversion: 4, data: { orderId: 'order1', deliveryId: id, completedAt: time },
    })]);
    expect(await service.outbox({ ...publisher, resource: 'other' })).toEqual([]);
    await expect(service.outbox(worker)).rejects.toMatchObject(forbidden);
    const logs = await service.readAudit(worker);
    expect(logs.filter(row => row.operation === 'completeDelivery')).toEqual([expect.objectContaining({
      holder: expect.objectContaining({ principal: a.principal }), at: time,
    })]);
    const other = await seed('order2');
    await send(a, 'claimDelivery', { id: other, expectedVersion: 1 });
  });
});

describe('PRD-14 · lost acknowledgements and revocation', () => {
  it('recovers missing and committed operations without reusing authority or repeating the effect', async () => {
    const operation = operationId(80);
    const { service, send, seed } = fixture({
      canReconcile: (request, actor) => request.operationId === operation && actor.principal === 'b',
    });
    const id = await seed();
    const query = { id, operationId: operation };
    const status = (person: Authority) => send(person, 'getDeliveryOperation', query);
    expect((await status(a)).outcome).toEqual({ status: 'MISSING' });
    await send(a, 'claimDelivery', { id, expectedVersion: 1 });
    await send(a, 'pickUpDelivery', { id, expectedVersion: 2 });
    const input = { id, expectedVersion: 3 };
    await send(a, 'completeDelivery', input, operation);
    const renewed = { ...a, sessionId: 'renewed' };
    await expect(send(renewed, 'completeDelivery', input, operation)).rejects.toMatchObject(forbidden);
    const committed = { status: 'COMMITTED', receipt: { id, state: 'DELIVERED', version: 4, updatedAt: time } };
    expect((await status(renewed)).outcome).toEqual(committed);
    expect((await status(b)).outcome).toEqual(committed);
    await expect(status(c)).rejects.toMatchObject(forbidden);
    await expect(status({ ...b, campus: 'wrong' })).rejects.toMatchObject(forbidden);
    await expect(send(a, 'getDeliveryOperation', { id, operationId: 'short' }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });
    const logs = await service.readAudit(worker);
    expect(logs.filter(row => row.operation === 'reconcileDeliveryOperation')).toHaveLength(1);
    expect(await service.outbox(publisher)).toHaveLength(1);
  });

  it('marks ambiguous reused operation references for review', async () => {
    const { seed, send } = fixture();
    const id = await seed();
    const key = operationId(99);
    await send(a, 'claimDelivery', { id, expectedVersion: 1 }, key);
    await send(a, 'pickUpDelivery', { id, expectedVersion: 2 }, key);
    expect((await send(a, 'getDeliveryOperation', { id, operationId: key })).outcome).toEqual({ status: 'REVIEW' });
  });

  it('shows pending while loading a shift and cannot overwrite a competing completion', async () => {
    const started = deferred<void>();
    const target = deferred<Authority>();
    const { picked, send, service } = fixture({ loadShift: () => { started.resolve(); return target.promise; } });
    const id = await picked();
    const key = operationId(83);
    const late = send(a, 'offerDeliveryTransfer', { id, expectedVersion: 3, incomingShiftId: b.shiftId! }, key);
    await started.promise;
    const status = () => send(a, 'getDeliveryOperation', { id, operationId: key });
    expect((await status()).outcome).toEqual({ status: 'PENDING' });
    await send(a, 'completeDelivery', { id, expectedVersion: 3 });
    target.resolve(b);
    await expect(late).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect((await status()).outcome).toEqual({ status: 'MISSING' });
    expect(await service.outbox(publisher)).toHaveLength(1);
  });

  it('applies revocation before replay, releases unpicked work and preserves unrelated grants', async () => {
    const { service, send, seed } = fixture();
    const id = await seed();
    const key = operationId(61);
    await send(a, 'claimDelivery', { id, expectedVersion: 1 }, key);
    await service.consume(revoked(a), worker);
    await service.consume(revoked(a), worker);
    await expect(send(a, 'claimDelivery', { id, expectedVersion: 1 }, key)).rejects.toMatchObject(forbidden);
    await expect(send(a, 'listDeliveryJobs', {})).rejects.toMatchObject(forbidden);
    const changed = { ...a, grantId: 'other-grant', shiftId: 'other-shift' };
    expect((await send(changed, 'listDeliveryJobs', {})).items[0]).toMatchObject({ state: 'AVAILABLE', version: 3 });
    await send(changed, 'claimDelivery', { id, expectedVersion: 3 });
    const logs = await service.readAudit(worker);
    expect(logs.filter(row => row.operation === 'revokeDeliveryDuty')).toHaveLength(1);
  });

  it('routes offboarded physical custody through staffed nomination and explicit fresh acceptance', async () => {
    const { service, send, picked } = fixture({ offboardedGrants: () => [a.grantId] });
    const id = await picked();
    const proposal = { id, expectedVersion: 3, incomingShiftId: b.shiftId! };
    await expect(service.recoverCustody(worker, 'case1', proposal)).rejects.toMatchObject(forbidden);
    await service.consume(offboarded(a), worker);
    await expect(send(a, 'getDeliveryDestination', { id })).rejects.toMatchObject(forbidden);
    expect((await send(employee, 'getDeliveryProgress', { id: 'order1' })).state).toBe('HANDOVER_FAILED');
    await expect(send(b, 'claimDelivery', { id, expectedVersion: 4 })).rejects.toMatchObject(forbidden);
    await expect(service.recoverCustody(b, 'case1', { ...proposal, expectedVersion: 4 })).rejects.toMatchObject(forbidden);
    await service.recoverCustody(worker, 'case1', { ...proposal, expectedVersion: 4 });
    await expect(send(b, 'getDeliveryDestination', { id })).rejects.toMatchObject(forbidden);
    // A differently identified cleanup of the old grant cannot cancel a staffed transfer.
    await service.consume(revoked(a), worker);
    await send(b, 'acceptDeliveryTransfer', { id, expectedVersion: 5 });
    await send(b, 'completeDelivery', { id, expectedVersion: 6 });
    const history = await service.readAudit(worker);
    expect(history.map(row => row.holder?.principal)).toEqual([undefined, 'a', 'a', 'a', 'a', 'b', 'b']);
    expect(await service.outbox(publisher)).toHaveLength(1);
  });

  it('cancels only affected incoming duty and requires a fresh valid target', async () => {
    const { service, send, picked } = fixture();
    const id = await picked();
    const proposal = { id, expectedVersion: 3, incomingShiftId: b.shiftId! };
    await send(a, 'offerDeliveryTransfer', proposal);
    await service.consume(revoked(b), worker);
    await expect(send(b, 'acceptDeliveryTransfer', { id, expectedVersion: 4 })).rejects.toMatchObject(forbidden);
    await expect(send(a, 'offerDeliveryTransfer', { ...proposal, expectedVersion: 5 })).rejects.toMatchObject(forbidden);
    const response = await send(a, 'completeDelivery', { id, expectedVersion: 5 });
    expect(response.state).toBe('DELIVERED');
    await expect(service.consume({ ...offboarded(a), subject: 'wrong' }, worker)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(service.consume({ ...revoked(a), subject: 'wrong' }, worker)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(service.consume(offboarded(a), worker)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});


describe('W-19 · authorisation and contention boundaries', () => {
  it('checks the writer even for exact replays, and fails closed on stale, absent or offline checks', async () => {
    let valid = true;
    const { send, seed } = fixture({ isCurrent: who => who.principal !== a.principal || valid });
    const id = await seed();
    const request = () => send(a, 'claimDelivery', { id, expectedVersion: 1 }, operationId(90));
    await request();
    valid = false;
    await expect(request()).rejects.toMatchObject(forbidden);
    await expect(send(a, 'listDeliveryJobs', {})).rejects.toMatchObject(forbidden);
    await expect(fixture({ isCurrent: undefined }).send(a, 'listDeliveryJobs', {}))
      .rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(fixture({ isCurrent: () => { throw new Error('offline'); } }).send(a, 'listDeliveryJobs', {}))
      .rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect((await send(outlet, 'getDeliveryProgress', { id: 'order1' })).version).toBe(2);
  });

  it('does not replace an immutable destination if two authenticated ready lookups disagree', async () => {
    const first = deferred<void>();
    const loaded = deferred<void>();
    const { service, send } = fixture({
      loadOrder: async (query, actor) => {
        const order = (await getOrder(query, actor))!;
        if (order.version === 3) {
          loaded.resolve();
          await first.promise;
          return { ...order, destinationId: 'stale' };
        }
        return order;
      },
    });
    const stale = service.consume(ready(), worker);
    await loaded.promise;
    const id = await service.consume({ ...ready(), id: 'v4', entityversion: 4 }, worker);
    first.resolve();
    await expect(stale).rejects.toMatchObject(conflict);
    expect((await send(a, 'listDeliveryJobs', {})).items.map(job => job.id)).toEqual([id]);
  });

  it('refuses foreign, inactive and preoccupied transfer targets without changing the original holder', async () => {
    const proposal = { expectedVersion: 3, incomingShiftId: b.shiftId! };
    for (const extra of [{ campus: 'other' }, { tenant: 'other' }, { resource: 'other' },
      { permissions: [] }, { shiftId: 'mismatch' }]) {
      const { send, picked } = fixture({ loadShift: () => ({ ...b, ...extra }) });
      const id = await picked();
      await expect(send(a, 'offerDeliveryTransfer', { id, ...proposal })).rejects.toMatchObject(forbidden);
      expect((await send(a, 'getDeliveryDestination', { id })).version).toBe(3);
    }
    const { send, picked, seed } = fixture();
    const id = await picked();
    const other = await seed('other');
    await send(b, 'claimDelivery', { id: other, expectedVersion: 1 });
    await expect(send(a, 'offerDeliveryTransfer', { id, ...proposal })).rejects.toMatchObject(conflict);
  });
});
