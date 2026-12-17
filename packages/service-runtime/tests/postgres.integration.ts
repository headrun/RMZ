import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { domain } from '@rmz/contracts/events';
import { domain as food } from '@rmz/contracts/food-ordering';
import { version, type Authority } from '@rmz/contracts/core';
import { withScope, type Pool, type PoolClient } from '@rmz/db-core';
import { recover } from '../../../tests/durable-recovery/cluster.ts';
import { withDatabase } from '../../../tests/postgres/harness.ts';
import { definePostgresService, defineService, lookupCommittedReceipt, ServiceError, type GatewayCall } from '../src/index.ts';
import { verifyEmployeeReceipt, verifyReceiptLookup } from './receipt-lookup.ts';

const op = domain.operations.validateEventTicket;
const check = 'events.checkState';
const actor: Authority = {
  tenant: 'tenant-a', campus: 'campus-a', role: 'organiser', principal: 'actor-a', grantId: 'grant-a',
  grantVersion: 4, sessionId: 'session-a', shiftId: 'shift-a', resource: 'event-hall', permissions: [op.permission, check],
};

function command(): GatewayCall {
  return {
    domain: domain.name, operation: 'validateEventTicket', tenant: actor.tenant, campus: actor.campus,
    authority: actor, correlationId: randomUUID(), operationId: randomUUID(), input: op.example.input,
  };
}

// Intercept only the private test lease. The writer commits; its reply is discarded.
function loseAcknowledgement(pool: Pool): Pool {
  return {
    async connect() {
      const client = await pool.connect();
      return {
        getTransactionStatus: () => client.getTransactionStatus(),
        release: (destroy: boolean) => client.release(destroy),
        async query(text: string, values: unknown[]) {
          const result = await client.query(text, values);
          if (text === 'COMMIT') throw new Error('Lost commit acknowledgement');
          return result;
        },
      } as unknown as PoolClient;
    },
  } as unknown as Pool;
}

async function exercise(pool: Pool, restart: () => Promise<Pool>) {
  const key = randomBytes(32);
  let wakeups = 0;
  let executions = 0;
  let live = true;
  let mode: 'success' | 'refused' | 'partial' | 'crash' | 'bad-event' | 'revoked' | 'sql-error' | 'hook-error' = 'success';
  const create = (database: Pool) => definePostgresService(domain, {
    pool: database, key, verify: (candidate, permission) => live && candidate.tenant === actor.tenant
      && candidate.campus === actor.campus && candidate.permissions.includes(permission),
  }, state => {
    const totals = state.map<string, number>('admissionTotals');
    return defineService(domain, {
      async validateEventTicket(input, c) {
        executions++;
        totals.set('attempts', (totals.get('attempts') ?? 0) + 1);
        if (mode === 'refused') {
          state.beforeCommit(async () => { totals.set('expirations', (totals.get('expirations') ?? 0) + 1); });
          throw new ServiceError('EXPIRED');
        }
        state.afterCommit(() => { wakeups++; });
        if (mode === 'crash') throw new Error('Unexpected failure');
        state.publish({
          specversion: '1.0', schemaversion: version, source: '/services/events', type: 'ticket.admitted',
          id: randomUUID(), subject: input.eventId, time: new Date().toISOString(), datacontenttype: 'application/json',
          tenantid: mode === 'bad-event' ? 'tenant-b' : actor.tenant, campusid: actor.campus, entityversion: 3,
          correlationid: c.correlationId, causationid: c.operationId,
          data: { eventId: input.eventId, organiserId: 'organiser-a', doorId: input.doorId },
        }, c.operationId!);
        state.beforeCommit(async () => {
          if (mode === 'revoked') live = false;
          if (mode === 'sql-error') await state.client.query('SELECT 1 / 0');
          if (mode === 'hook-error' || mode === 'partial') throw new Error('Projection failed');
        });
        if (mode === 'partial') {
          // A domain SQL write made before the refusal must disappear alongside the record mutation.
          await state.client.query(
            `INSERT INTO audit (event_id,request_id,app,action,outcome,reason)
             VALUES ($1,$2,'events','attempt','ALLOWED','PARTIAL')`, [randomUUID(), c.correlationId],
          );
          throw new ServiceError('CONFLICT');
        }
        return op.example.output;
      },
    });
  }, { keepRefusal: (call, code) => call.operation === 'validateEventTicket' && code === 'EXPIRED' });
  const snapshot = (database: Pool) => withScope(database, actor, async client => {
    const receipts = await client.query('SELECT request_digest, outcome FROM idempotency');
    const outbox = await client.query('SELECT event_id FROM outbox_events');
    const audit = await client.query('SELECT request_id, outcome, reason FROM audit');
    assert.doesNotMatch(JSON.stringify(receipts.rows), /ADMITTED|presentation-7|session-a|door-a/);
    return { receipts: receipts.rows.length, events: outbox.rows.length, audit: audit.rows };
  });
  const service = create(pool);
  const first = command();
  const raced = await Promise.all([service.dispatch(first), service.dispatch(first)]);
  assert.deepEqual(raced, [op.example.output, op.example.output]);
  assert.equal(executions, 1);
  assert.equal(wakeups, 1);
  const next = await restart();
  const fresh = create(next);
  assert.deepEqual(await fresh.dispatch({ ...first, correlationId: 'another-trace' }), raced[0]);
  await assert.rejects(fresh.dispatch({ ...first, input: { ...first.input, doorId: 'other' } }),
    { code: 'IDEMPOTENCY_CONFLICT' });
  for (const change of [{ shiftId: 'another' }, { grantVersion: 5 }, { sessionId: 'new-session' }]) {
    await assert.rejects(fresh.dispatch({ ...first, authority: { ...actor, ...change } }), { code: 'FORBIDDEN' });
  }
  assert.equal(executions, 1);
  mode = 'refused';
  const denied = command();
  await assert.rejects(fresh.dispatch(denied), { code: 'EXPIRED' });
  await assert.rejects(fresh.dispatch(denied), { code: 'EXPIRED' });
  assert.equal(executions, 2);
  mode = 'partial';
  const partial = command();
  await assert.rejects(fresh.dispatch(partial), { code: 'CONFLICT' });
  await assert.rejects(fresh.dispatch(partial), { code: 'CONFLICT' });
  assert.equal(executions, 3);
  const noReceipt: string[] = [];
  for (const [fault, code] of [
    ['crash', 'UNKNOWN_OUTCOME'], ['bad-event', 'FORBIDDEN'], ['sql-error', 'UNAVAILABLE'], ['revoked', 'FORBIDDEN'],
    ['hook-error', 'UNAVAILABLE'],
  ] as const) {
    mode = fault;
    const attempt = command();
    await assert.rejects(fresh.dispatch(attempt), { code });
    noReceipt.push(attempt.operationId!);
    live = true;
  }
  const before = await snapshot(next);
  assert.equal(before.receipts, 3);
  assert.equal(before.events, 1);
  assert.equal(before.audit.filter(entry => entry.reason === 'EXPIRED').length, 2);
  assert.equal(before.audit.filter(entry => entry.reason === 'PARTIAL').length, 0);
  assert.equal(before.audit.filter(entry => entry.reason === 'CONFLICT' && entry.outcome === 'DENIED').length, 2);
  assert.equal(wakeups, 1);
  assert.equal(await fresh.run(actor, check, (_, state) => {
    assert.equal(state.permission, check);
    assert.equal(Object.isFrozen(state), true);
    return state.map('admissionTotals').get('attempts');
  }), 2);
  assert.equal(await fresh.run(actor, check, (_, state) => state.map('admissionTotals').get('expirations')), 1);

  mode = 'success';
  const lost = command();
  await assert.rejects(create(loseAcknowledgement(next)).dispatch(lost), { code: 'UNKNOWN_OUTCOME' });
  assert.equal(wakeups, 1);
  const last = await restart();
  const count = executions;
  const committed = await snapshot(last);
  async function verify(database: Pool) {
    await verifyReceiptLookup(database, key, actor, lost.operationId!, denied.operationId!);
    const renewed = { ...actor, sessionId: randomUUID() };
    const status = (id: string) => lookupCommittedReceipt(
      { pool: database, key, verify: () => true }, renewed, 'validateEventTicket', id, 'status',
    );
    // Business changes rolled back to the savepoint, but the refusal itself committed.
    assert.equal(await status(partial.operationId!), 'REJECTED');
    // This includes FORBIDDEN thrown at the final grant check, outside the handler.
    for (const id of noReceipt) assert.equal(await status(id), 'PENDING');
  }
  await verify(last);
  await recover(last, async restored => {
    const before = await snapshot(restored);
    await verify(restored);
    assert.deepEqual(await snapshot(restored), before);
  });
  assert.deepEqual(await snapshot(last), committed);
  assert.equal(executions, count);
  assert.equal(wakeups, 1);
  assert.deepEqual(await create(last).dispatch(lost), op.example.output);
  assert.equal(executions, count);
  assert.equal((await snapshot(last)).events, 2);
  assert.equal((await snapshot(last)).receipts, 4);
  await verifyEmployeeReceipt(last, key);
}

async function exercisePickup(pool: Pool, restart: () => Promise<Pool>) {
  const operation = 'redeemFoodPickup';
  const pickup = food.operations[operation];
  const outlet: Authority = {
    tenant: 'headrun', campus: 'headrun-pilot', principal: 'partner-a', role: 'outlet', resource: 'outlet-a',
    grantId: 'grant-outlet', grantVersion: 1, shiftId: 'shift-outlet', sessionId: 'original-session',
    permissions: [pickup.permission],
  };
  const key = randomBytes(32);
  let attempts = 0;
  const service = definePostgresService(food, {
    key, pool: loseAcknowledgement(pool), verify: () => true,
  }, () => defineService(food, {
    redeemFoodPickup(input) {
      attempts++;
      if (input.code !== pickup.example.input.code) throw new ServiceError('FORBIDDEN');
      return pickup.example.output;
    },
  }), { keepRefusal: (call, code) => call.operation === operation && code === 'FORBIDDEN' });

  const refused = randomUUID();
  const collected = randomUUID();
  for (const operationId of [refused, collected]) {
    const input = pickup.input.parse(pickup.example.input);
    if (operationId === refused) input.code = input.code === '111111' ? '222222' : '111111';
    await assert.rejects(service.dispatch({
      domain: food.name, tenant: outlet.tenant, campus: outlet.campus, operation, operationId,
      correlationId: randomUUID(), authority: outlet, input,
    }), { code: 'UNKNOWN_OUTCOME' });
  }
  const renewed = { ...outlet, sessionId: randomUUID() };
  async function verify(database: Pool) {
    const persistence = { pool: database, key, verify: (a: Authority) => a.sessionId === renewed.sessionId };
    const status = (id: string) => lookupCommittedReceipt(persistence, renewed, operation, id, 'status');
    assert.equal(await status(randomUUID()), 'PENDING');
    assert.equal(await status(refused), 'REJECTED');
    assert.equal(await status(collected), 'CONFIRMED');
    await assert.rejects(lookupCommittedReceipt(persistence, outlet, operation, refused, 'status'), { code: 'FORBIDDEN' });
    await withScope(database, renewed, async client => {
      const receipts = await client.query('SELECT request_digest, outcome FROM idempotency');
      assert.equal(receipts.rowCount, 2);
      assert.doesNotMatch(JSON.stringify(receipts.rows), /"code"|"orderId"|COLLECTED|FORBIDDEN/);
      assert.equal((await client.query('SELECT 1 FROM audit')).rowCount, 2);
    });
    assert.equal(attempts, 2);
  }
  const fresh = await restart();
  await verify(fresh);
  await recover(fresh, verify);
}

void withDatabase('events', exercise).then(() => withDatabase('food-ordering', exercisePickup))
  .then(() => console.log('PASS private PostgreSQL 16 · service runtime'));
