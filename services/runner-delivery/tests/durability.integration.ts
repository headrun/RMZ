import assert from 'node:assert/strict';
import type { Authority, Input, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/runner-delivery';
import { withScope, type Pool } from '@rmz/db-core';
import { createPostgresService } from '../src/index.ts';
import {
  tenant, campus, resource, a, b, c, employee, outlet, worker, publisher, ready,
  revoked, offboarded, operationId, address, configuration,
} from './fixtures.ts';

export async function exercise(pool: Pool, restart: () => Promise<Pool>) {
  const secret = Buffer.alloc(32, 71);
  const verify = (actor: Authority, permission: string) => actor.permissions.includes(permission);
  const options = {
    ...configuration,
    offboardedGrants: () => [a.grantId],
    canReconcile: (request: { operationId: string }, actor: Authority) =>
      request.operationId === operationId(33) && actor.principal === c.principal,
  };
  const build = () => createPostgresService(options, { pool, key: secret, verify });
  let service = build();
  async function cold() {
    pool = await restart();
    service = build();
  }
  let seq = 100;
  function send<K extends keyof typeof domain.operations>(
    who: Authority, operation: K, input: Input<K>, operationKey = operationId(++seq),
    instance = service,
  ) {
    return instance.dispatch({
      domain: domain.name, operation, tenant: who.tenant, campus: who.campus, correlationId: 'trace1',
      authority: who, input, ...(domain.operations[operation].method === 'POST' ? { operationId: operationKey } : {}),
    }) as Promise<Output<K>>;
  }
  const forbidden = { code: 'FORBIDDEN' };
  const conflict = { code: 'CONFLICT' };
  const replayConflict = { code: 'IDEMPOTENCY_CONFLICT' };
  const event = ready();
  const [id, duplicate] = await Promise.all([
    service.consume(event, worker), build().consume({ ...event, id: 'second' }, worker),
  ]);
  assert.ok(id);
  assert.equal(duplicate, id);
  assert.equal(await service.consume(event, worker), id);
  await assert.rejects(service.consume({ ...event, entityversion: 9 }, worker), replayConflict);
  await assert.rejects(service.consume(event, { ...worker, campus: 'other' }), forbidden);
  await assert.rejects(service.run(worker, 'runner-delivery.consumeDeliveryEvent',
    s => s.consume(event, { ...worker, principal: 'another' })), forbidden);

  const claim = { id, expectedVersion: 1 };
  const assigned = await send(a, 'claimDelivery', claim, operationId(1));
  await cold();
  assert.deepEqual(await send(a, 'claimDelivery', claim, operationId(1)), assigned);
  assert.equal(await service.consume(event, worker), id);
  assert.deepEqual(await send(employee, 'getDeliveryProgress', { id: 'order1' }), assigned);
  assert.deepEqual(await send(outlet, 'getDeliveryProgress', { id: 'order1' }), assigned);
  assert.equal((await send(a, 'getDeliveryDestination', { id })).desk, address.desk);
  assert.equal((await send(a, 'listDeliveryJobs', {})).items[0].action, 'CONTINUE');
  await assert.rejects(send(a, 'claimDelivery', { ...claim, expectedVersion: 2 }, operationId(1)), replayConflict);
  for (const change of [{ tenant: 'other' }, { campus: 'other' }, { resource: 'other' }, { shiftId: 'other' },
    { grantId: 'other' }, { grantVersion: 2 }, { principal: 'other' }]) {
    await assert.rejects(send({ ...a, ...change }, 'getDeliveryDestination', { id }), forbidden);
  }
  await assert.rejects(send({ ...a, sessionId: 'renewed' }, 'claimDelivery', claim, operationId(1)), forbidden);
  const unclaimed = await send(a, 'releaseDelivery', { id, expectedVersion: 2 }, operationId(2));
  await cold();
  assert.deepEqual(await send(a, 'releaseDelivery', { id, expectedVersion: 2 }, operationId(2)), unclaimed);
  await assert.rejects(send(a, 'claimDelivery', claim, operationId(1)), forbidden);
  await send(a, 'claimDelivery', { id, expectedVersion: 3 });
  await send(a, 'pickUpDelivery', { id, expectedVersion: 4 }, operationId(4));
  await assert.rejects(send(a, 'releaseDelivery', { id, expectedVersion: 5 }), conflict);
  await send(a, 'reportDeliveryFailure', { id, expectedVersion: 5, reason: 'RECIPIENT_UNAVAILABLE' });
  await send(a, 'offerDeliveryTransfer', { id, expectedVersion: 6, incomingShiftId: b.shiftId! });
  await cold();
  assert.deepEqual((await send(b, 'listDeliveryJobs', {})).items[0],
    { id, state: 'TRANSFER_PENDING', action: 'ACCEPT_CUSTODY', version: 7, outletId: resource });
  await assert.rejects(send(b, 'getDeliveryDestination', { id }), forbidden);
  await assert.rejects(send({ ...b, grantVersion: 2 }, 'acceptDeliveryTransfer', { id, expectedVersion: 7 }), forbidden);
  const accepted = await send(b, 'acceptDeliveryTransfer', { id, expectedVersion: 7 }, operationId(7));
  await cold();
  assert.deepEqual(await send(b, 'acceptDeliveryTransfer', { id, expectedVersion: 7 }, operationId(7)), accepted);
  await assert.rejects(send(a, 'pickUpDelivery', { id, expectedVersion: 4 }, operationId(4)), forbidden);
  await assert.rejects(send(a, 'getDeliveryDestination', { id }), forbidden);
  assert.equal((await send(b, 'getDeliveryDestination', { id })).version, 8);
  const delivered = { id, expectedVersion: 8 };
  const ref = { tenant, campus, outletId: resource, orderId: 'order1' };
  const cmd = operationId(33);
  const lookup = { id, operationId: cmd };
  assert.equal((await send(b, 'getDeliveryOperation', lookup)).outcome.status, 'MISSING');
  // Lose authority after the handler, before COMMIT. Proof, outbox, status and runtime
  // replay must all roll back together. A fresh writer sees the untouched assignment.
  let current = true;
  const interrupted = createPostgresService({ ...options, isCurrent: () => {
    current = false;
    return true;
  } }, { pool, key: secret, verify: () => current });
  await assert.rejects(send(b, 'completeDelivery', delivered, cmd, interrupted), forbidden);
  await cold();
  assert.equal((await send(b, 'getDeliveryOperation', lookup)).outcome.status, 'MISSING');
  assert.equal((await send(employee, 'getDeliveryProgress', { id: 'order1' })).state, 'PICKED_UP');
  assert.equal((await service.outbox(publisher)).length, 0);
  assert.equal(await service.verifyDelivery(ref, id, new Date().toISOString(), worker), false);
  const concurrent = await Promise.allSettled([
    send(b, 'completeDelivery', delivered, cmd), send(b, 'completeDelivery', delivered, cmd, build()),
  ]);
  assert.equal(concurrent.filter(result => result.status === 'fulfilled').length, 2);
  const proof = await send(b, 'completeDelivery', delivered, cmd);
  await cold();
  assert.deepEqual(await send(b, 'completeDelivery', delivered, cmd), proof);
  await assert.rejects(send(b, 'completeDelivery', { id, expectedVersion: 9 }), conflict);
  await assert.rejects(send(b, 'getDeliveryDestination', { id }), forbidden);
  assert.equal((await send({ ...b, sessionId: 'fresh' }, 'getDeliveryOperation', lookup)).outcome.status, 'COMMITTED');
  await assert.rejects(send(a, 'getDeliveryOperation', lookup), forbidden);
  assert.equal((await send(c, 'getDeliveryOperation', lookup)).outcome.status, 'COMMITTED');
  assert.equal(await service.verifyDelivery(ref, id, proof.completedAt, worker), true);
  assert.equal(await service.verifyDelivery(ref, id, '2000-01-01T00:00:00.000Z', worker), false);
  await assert.rejects(service.verifyDelivery({ ...ref, campus: 'other' }, id, proof.completedAt, worker), forbidden);
  const events = await service.outbox(publisher);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].data, { orderId: ref.orderId, deliveryId: id, completedAt: proof.completedAt });
  assert.equal((await service.outbox({ ...publisher, resource: 'other' })).length, 0);
  assert.equal((await service.readAudit(worker)).filter(entry => entry.operation === 'completeDelivery').length, 1);
  await withScope(pool, publisher, async client => {
    const records = await client.query('SELECT envelope FROM outbox_events WHERE business_key=$1', [ref.orderId]);
    assert.deepEqual(records.rows, [{ envelope: events[0] }]);
  });
  assert.equal((await pool.query('SELECT delivery_id FROM delivery_jobs')).rowCount, 0);
  await withScope(pool, { ...b, grantVersion: 2 }, async client => {
    assert.equal((await client.query('SELECT delivery_id FROM delivery_jobs WHERE delivery_id=$1', [id])).rowCount, 0);
  });
  await withScope(pool, worker, async client => {
    assert.equal((await client.query(
      "UPDATE delivery_jobs SET state='AVAILABLE', version=version+1 WHERE delivery_id=$1", [id])).rowCount, 0);
  });

  // The service lock is per campus. The partial SQL index alone protects this cross-campus race.
  const other = { ...worker, campus: 'c2' };
  const ids = await Promise.all([service.consume(ready('race'), worker), service.consume(ready('race', other), other)]);
  assert.ok(ids[0] && ids[1] && ids[0] !== ids[1]);
  const bidders = [a, { ...a, campus: 'c2', grantId: 'g2', shiftId: 'shift2' }];
  const race = await Promise.allSettled(ids.map((deliveryId, index) =>
    send(bidders[index], 'claimDelivery', { id: deliveryId!, expectedVersion: 1 }, operationId(50 + index), build())));
  const winner = race.findIndex(result => result.status === 'fulfilled');
  assert.notEqual(winner, -1);
  const loser = race[1 - winner];
  assert.ok(loser.status === 'rejected' && loser.reason.code === 'CONFLICT');
  await send(bidders[winner], 'releaseDelivery', { id: ids[winner]!, expectedVersion: 2 });

  const next = await service.consume(ready('staff-change'), worker);
  assert.ok(next);
  const rivals = await Promise.allSettled([a, c].map(who =>
    send(who, 'claimDelivery', { id: next, expectedVersion: 1 }, operationId(62), build())));
  assert.equal(rivals.filter(r => r.status === 'fulfilled').length, 1);
  const claimant = rivals[0].status === 'fulfilled' ? a : c;
  await send(claimant, 'releaseDelivery', { id: next, expectedVersion: 2 });
  await send(a, 'claimDelivery', { id: next, expectedVersion: 3 });
  await send(a, 'pickUpDelivery', { id: next, expectedVersion: 4 });
  await service.consume(offboarded(a), worker);
  await cold();
  await assert.rejects(send(a, 'getDeliveryDestination', { id: next }), forbidden);
  const offer = await service.recoverCustody(worker, 'case1', { id: next, expectedVersion: 6, incomingShiftId: c.shiftId! });
  assert.equal(offer.state, 'TRANSFER_PENDING');
  await service.consume(revoked(a), worker);
  await cold();
  await send(c, 'acceptDeliveryTransfer', { id: next, expectedVersion: 7 });
  assert.equal((await send(c, 'getDeliveryDestination', { id: next })).version, 8);

  // Different keys must still yield one proof for a delivery, including after a staffed transfer.
  const taps = await Promise.allSettled([70, 71].map(n =>
    send(c, 'completeDelivery', { id: next, expectedVersion: 8 }, operationId(n), build())));
  assert.equal(taps.filter(tap => tap.status === 'fulfilled').length, 1);
  const proofs = (await service.outbox(publisher)).filter(entry => entry.subject === next);
  assert.equal(proofs.length, 1);
  assert.equal(await service.verifyDelivery(ref, next, proofs[0].time, worker), false);
  assert.equal(await service.verifyDelivery({ ...ref, orderId: 'staff-change' }, next, proofs[0].time, worker), true);
}
