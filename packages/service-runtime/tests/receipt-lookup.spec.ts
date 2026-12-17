import { randomBytes, randomUUID } from 'node:crypto';
import { operations, type Authority, type OperationName } from '@rmz/contracts';
import { UnknownCommitError, type Pool } from '@rmz/db-core';
import { expect, it, vi } from 'vitest';
import { lookupCommittedReceipt, type PersistenceOptions } from '../src/index.ts';

function fixture() {
  const operation = 'validateEventTicket';
  const actor: Authority = {
    tenant: 'headrun', campus: 'headrun-pilot', principal: 'staff-a', role: 'organiser',
    resource: 'event-a', grantId: 'grant-a', grantVersion: 1, shiftId: 'duty-a', sessionId: 'session-a',
    permissions: [operations[operation].permission],
  };
  const connect = vi.fn().mockRejectedValue(new Error('private connection details'));
  const verify = vi.fn<PersistenceOptions['verify']>(() => true);
  const persistence = { pool: { connect } as unknown as Pool, key: randomBytes(32), verify };
  return { actor, connect, verify, persistence, operation } as const;
}

it('rejects noncommands, bootstrap, unknown operations and invalid keys before acquiring a lease', async () => {
  const { actor, connect, verify, persistence, operation } = fixture();
  for (const other of ['requestOtp', 'verifySignIn', 'getEventOperation'] as const) {
    const authorized = { ...actor, permissions: [operations[other].permission] };
    await expect(lookupCommittedReceipt(persistence, authorized, other, randomUUID()))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
  for (const other of ['constructor', '__proto__', 'unknown']) {
    await expect(lookupCommittedReceipt(persistence, actor, other as OperationName, randomUUID()))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  }
  for (const id of ['a'.repeat(21), 'a'.repeat(129), '../' + randomUUID()]) {
    await expect(lookupCommittedReceipt(persistence, actor, operation, id)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  }
  expect(verify).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
});

it('requires a valid actor, active grant and the exact command permission before any persistence access', async () => {
  const { actor, connect, verify, persistence, operation } = fixture();
  const lookup = (changes: Partial<Authority>) =>
    lookupCommittedReceipt(persistence, { ...actor, ...changes }, operation, randomUUID());
  await expect(lookup({ sessionId: '' })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  for (const changes of [
    { tenant: 'identity-vault' }, { campus: 'identity-vault' }, { role: 'bootstrap' }, { grantVersion: 0 },
    { permissions: [operations.getEventOperation.permission] },
  ]) {
    await expect(lookup(changes)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
  expect(verify).not.toHaveBeenCalled();
  verify.mockReturnValueOnce(false);
  await expect(lookup({})).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(connect).not.toHaveBeenCalled();
});

it('fails closed on broken configuration, verifier failure or loss of the lookup transaction', async () => {
  const { actor, connect, verify, persistence, operation } = fixture();
  const lookup = (key = persistence.key) => lookupCommittedReceipt({ ...persistence, key }, actor, operation, randomUUID());
  const unavailable = { code: 'UNAVAILABLE', message: 'UNAVAILABLE' };
  await expect(lookup(randomBytes(31))).rejects.toMatchObject(unavailable);
  expect(verify).not.toHaveBeenCalled();
  verify.mockRejectedValueOnce(new Error('private writer failure'));
  await expect(lookup()).rejects.toMatchObject(unavailable);
  expect(connect).not.toHaveBeenCalled();
  await expect(lookup()).rejects.toMatchObject(unavailable);
  connect.mockRejectedValueOnce(new UnknownCommitError(new Error('private transaction failure')));
  await expect(lookup()).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', message: 'UNKNOWN_OUTCOME' });
  expect(connect).toHaveBeenCalledTimes(2);
});
