import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { operations, type Authority } from '@rmz/contracts';
import { domain } from '@rmz/contracts/events';
import { withScope, type Pool } from '@rmz/db-core';
import { definePostgresService, defineService, lookupCommittedReceipt, type PersistenceOptions } from '../src/index.ts';

// Use the real lost-acknowledgement and refused commands after the pool restarts.
export async function verifyReceiptLookup(
  pool: Pool, key: Uint8Array, original: Authority, committed: string, refused: string,
) {
  const operation = 'validateEventTicket';
  const current = { ...original, sessionId: randomUUID() };
  let checks = 0;
  const persistence: PersistenceOptions = {
    pool, key,
    verify(candidate, permission) {
      checks++;
      assert.deepEqual(candidate, current);
      assert.equal(permission, operations[operation].permission);
      return true;
    },
  };
  const lookup = (id: string) => lookupCommittedReceipt(persistence, current, operation, id);
  assert.equal(await lookup(randomUUID()), false);
  assert.equal(await lookup(refused), false);
  assert.equal(await lookup(committed), true);
  assert.equal(checks, 9);
  const status = (id: string) => lookupCommittedReceipt(persistence, current, operation, id, 'status');
  assert.equal(await status(randomUUID()), 'PENDING');
  assert.equal(await status(refused), 'REJECTED');
  assert.equal(await status(committed), 'CONFIRMED');
  assert.equal(checks, 18);

  // Even an independently active assignment must not recover another duty's receipt.
  const alternate = { pool, key, verify: () => true };
  for (const change of [
    { tenant: 'another-tenant' }, { campus: 'another-campus' }, { principal: 'another-operator' },
    { role: 'another-role' }, { resource: 'another-event' }, { grantId: 'another-grant' },
    { grantVersion: current.grantVersion + 1 }, { shiftId: 'next-shift' }, { shiftId: undefined },
  ]) {
    assert.equal(await lookupCommittedReceipt(alternate, { ...current, ...change }, operation, committed), false);
    assert.equal(await lookupCommittedReceipt(alternate, { ...current, ...change }, operation, refused, 'status'), 'PENDING');
  }
  const other = 'cancelCampusEvent';
  const otherGrant = { ...current, permissions: [operations[other].permission] };
  assert.equal(await lookupCommittedReceipt(alternate, otherGrant, other, committed), false);
  assert.equal(await lookupCommittedReceipt(alternate, otherGrant, other, refused, 'status'), 'PENDING');

  for (const stage of [1, 2, 3]) {
    let attempt = 0;
    const revoked = { pool, key, verify: () => ++attempt !== stage };
    await assert.rejects(lookupCommittedReceipt(revoked, current, operation, committed), { code: 'FORBIDDEN' });
    assert.equal(attempt, stage);
    attempt = 0;
    await assert.rejects(lookupCommittedReceipt(revoked, current, operation, refused, 'status'), { code: 'FORBIDDEN' });
    assert.equal(attempt, stage);
  }
  await assert.rejects(lookupCommittedReceipt({ ...persistence, key: randomBytes(32) }, current, operation, committed),
    { code: 'UNAVAILABLE' });
  await assert.rejects(lookupCommittedReceipt({ ...persistence, key: randomBytes(32) }, current, operation, refused, 'status'),
    { code: 'UNAVAILABLE' });
  assert.equal(await lookup(committed), true);
}

export async function verifyEmployeeReceipt(pool: Pool, key: Uint8Array) {
  const operation = 'registerForEvent';
  const op = operations[operation];
  const actor: Authority = {
    tenant: 'headrun', campus: 'headrun-pilot', principal: 'employee-a', role: 'employee',
    resource: 'membership-a', grantId: 'employee-grant', grantVersion: 2, sessionId: 'employee-session',
    permissions: [op.permission],
  };
  const persistence = { pool, key, verify: () => true };
  const service = definePostgresService(domain, persistence, () => defineService(domain, {
    registerForEvent: () => op.example.output,
  }));
  const operationId = randomUUID();
  const command = {
    domain: domain.name, operation, tenant: actor.tenant, campus: actor.campus, authority: actor,
    operationId, correlationId: randomUUID(), input: op.example.input,
  };
  const lookup = (id: string) => lookupCommittedReceipt(persistence, actor, operation, id);
  assert.equal(await lookup(operationId), false);
  await service.dispatch(command);
  assert.equal(await lookup(operationId), true);
  const renewed = { ...actor, sessionId: randomUUID() };
  assert.equal(await lookupCommittedReceipt(persistence, renewed, operation, operationId), true);
  await assert.rejects(service.dispatch({ ...command, authority: renewed }), { code: 'FORBIDDEN' });
  assert.equal(await lookupCommittedReceipt(persistence, { ...actor, shiftId: 'shift' }, operation, operationId), false);

  // A copied ciphertext under another key has neither a matching address nor a private binding.
  const copied = randomUUID();
  await withScope(pool, actor, async client => {
    const inserted = await client.query(
      `INSERT INTO idempotency (operation, operation_id, request_digest, outcome)
       SELECT operation, $1, request_digest, outcome FROM idempotency WHERE operation_id=$2`,
      [copied, operationId],
    );
    assert.equal(inserted.rowCount, 1);
  });
  await assert.rejects(lookup(copied), { code: 'UNAVAILABLE' });
  await assert.rejects(lookupCommittedReceipt(persistence, actor, operation, copied, 'status'), { code: 'UNAVAILABLE' });
  assert.equal(await lookup(operationId), true);
}
