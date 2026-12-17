import { randomBytes, randomUUID } from 'node:crypto';
import type { Authority, Input, Output } from '@rmz/contracts';
import type { DurableContext } from '@rmz/service-runtime';
import type { PoolClient } from '@rmz/db-core';
import { createPosSimulator } from '@rmz/connector-commerce';
import { expect, it } from 'vitest';
import { createService, type Options } from '../src/index.ts';
import { employee, event, food, menuInput, outletId, route, selection, staff, timestamp, type Operation } from './actors.ts';

// A narrow test double for checking scheduling and rollback. Real SQL and RLS run in durability.integration.ts.
function repository() {
  const key = randomBytes(32);
  let saved = new Map<string, unknown>();
  const sql: string[] = [];
  const events: string[] = [];
  let rejectNext = false;
  async function tx<T>(actor: Authority, work: (state: DurableContext) => Promise<T>) {
    const store = structuredClone(saved);
    const beforeCommit: (() => Promise<void>)[] = [];
    const publish: string[] = [];
    function get<V>(name: string, init: V): V {
      if (!store.has(name)) store.set(name, init);
      return store.get(name) as V;
    }
    const state: DurableContext = {
      actor, service: 'food-ordering',
      client: {
        query: async (statement: string, args: string[]) => {
          expect(args.slice(0, 3)).toEqual([actor.tenant, actor.campus, actor.resource]);
          sql.push(statement);
          if (rejectNext) { rejectNext = false; return { rowCount: 0 }; }
          return { rowCount: 1 };
        },
      } as unknown as PoolClient,
      map: <K, V>(name: string) => get(name, new Map<K, V>()),
      list: <V>(name: string) => get<V[]>(name, []),
      set: <V>(name: string) => get(name, new Set<V>()),
      secret: () => Buffer.from(key),
      seal() { throw new Error('Unexpected seal'); },
      open() { throw new Error('Unexpected open'); },
      publish(_message, businessKey) { publish.push(businessKey); },
      beforeCommit(effect) { beforeCommit.push(effect); },
      afterCommit() { throw new Error('A wakeup cannot substitute for durable intent'); },
    };
    const result = await work(state);
    for (const commit of beforeCommit) await commit();
    saved = structuredClone(store);
    events.push(...publish);
    return structuredClone(result);
  }
  return { tx, events, sql, reject: () => { rejectNext = true; } };
}

it('persists scoped aliases, rolls back a missed stock CAS and separates committed intents from effects', async () => {
  const db = repository();
  const provider = createPosSimulator({
    seed: 'scope', route, now: () => Date.parse(timestamp), maxMenuAgeMs: 10000, authorize: async () => true,
    menu: { route, asOf: timestamp, version: 1, items: [{ sku: 'lunch', stock: 1, pricePaise: 20000, name: 'Lunch' }] },
    policy: { lookup: 'ORIGINAL_REFERENCE', preventsDuplicates: true, retryLimit: 1, cancellation: 'STAFF_ONLY', reviewAfterMs: 5000 },
  });
  let receipt: Output<'getPaymentIntent'> | null = null;
  const options: Options = {
    clock: () => timestamp, isCurrent: () => true, eligible: () => true, getFunding: () => receipt,
    outlets: [{ route, provider, open: true, name: 'Cafe' }],
  };
  function call<K extends Operation>(a: Authority, operation: K, input: Input<K>) {
    return db.tx(a, state => createService(options, state).dispatch({
      domain: 'food-ordering', operation, input, tenant: a.tenant, campus: a.campus, authority: a,
      correlationId: 'trace', operationId: randomUUID(),
    })) as Promise<Output<K>>;
  }
  const run = <T>(work: (s: ReturnType<typeof createService>) => Promise<T>) =>
    db.tx(food, state => work(createService(options, state)));
  await call(food, 'syncOutletMenu', { ...menuInput, expectedVersion: 0 });
  const cart = await call(employee, 'quoteFoodCart', selection);
  const place = () => call(employee, 'placeFoodOrder',
    { cartId: cart.cartId, expectedVersion: cart.version, fulfilment: { mode: 'PICKUP' } });
  db.reject();
  await expect(place()).rejects.toThrow('Food relational conflict');
  expect((await call(staff, 'getOutletStock', menuInput)).items[0].stock).toBe(1);
  const { orderId } = await place();
  await expect(place()).rejects.toMatchObject({ code: 'CONFLICT' });
  const data = { obligationId: 'funding', sourceType: 'FOOD' as const, sourceId: orderId };
  receipt = { ...data, version: 3, status: 'CONFIRMED', grossPaise: 20000, discountPaise: 0,
    benefitPaise: 20000, cashDuePaise: 0 };
  const confirmed = event('funding.confirmed', data.obligationId, data, 3);
  await run(s => s.consume(confirmed, food));
  await run(s => s.consume(confirmed, food));
  await expect(run(s => s.consume({ ...confirmed, entityversion: 2 }, food)))
    .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  expect(provider.admin.calls('submit')).toBe(0);
  const claim = await run(s => s.claim(food, orderId));
  if (claim?.kind !== 'POS') throw new Error('Missing POS claim');
  expect(claim.input).toMatchObject({ orderId, posReference: orderId, funding: 'CONFIRMED' });
  expect(await run(s => s.claim(food, orderId))).toBeNull();
  expect((await run(s => s.pending(food)))[0].action).toBe('LOOKUP');
  await run(s => s.finish(food, orderId, claim, {
    route, orderId, posReference: orderId, status: 'READY', eventId: 'pos-event', posOrderId: 'ticket',
  }));
  expect(db.events).toHaveLength(0);
  const decision = await run(s => s.claim(food, orderId));
  if (decision?.kind !== 'DECISION') throw new Error('Missing funding commitment');
  expect(decision.input.decision).toBe('POS_ACCEPTED');
  receipt = { ...receipt, status: 'COMMITTED', version: 4 };
  await run(s => s.finish(food, orderId, decision, undefined));
  expect(db.events).toEqual([orderId]);
  await expect(run(s => s.finish(food, orderId, decision, undefined))).rejects.toMatchObject({ code: 'CONFLICT' });
  const proof = await call(employee, 'getFoodPickupCode', { id: orderId });
  expect(proof.outletId).toBe(outletId);
  expect(await call(employee, 'getFoodPickupCode', { id: orderId })).toEqual(proof);
  const result = await call(staff, 'redeemFoodPickup', {
    id: orderId, code: proof.code, expectedVersion: proof.version,
  });
  expect(result.status).toBe('COLLECTED');
  expect(db.sql.filter(q => q.includes('INSERT INTO food_pos_submissions'))).toHaveLength(1);
  await expect(db.tx(food, state => createService(options, state).checkReplay(employee, 'placeFoodOrder', { orderId }))).rejects.toMatchObject({ code: 'FORBIDDEN' });
});
