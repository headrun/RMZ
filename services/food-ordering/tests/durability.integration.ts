import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { OutletPosProvider } from '@rmz/connector-commerce';
import type { Authority, Input, Output } from '@rmz/contracts';
import { withScope, type Pool } from '@rmz/db-core';
import { createPostgresService, type Options } from '../src/index.ts';
import {
  route, tenant, campus, outletId, menuInput, selection, makeActor, employee, guest, staff, food,
  runner, publisher, alert, event, activeGrant, checkout, type Operation,
} from './actors.ts';

export async function exercise(pool: Pool, restart: () => Promise<Pool>) {
  const key = randomBytes(32);
  let menuVersion = 1;
  let lost = true;
  let clockOffset = 0;
  let noTicket = false;
  let next = 'ACCEPTED' as 'ACCEPTED' | 'READY' | 'REJECTED';
  const submissions: string[] = [];
  const decisions: string[] = [];
  const intents = new Map<string, Output<'getPaymentIntent'>>();
  let visit = activeGrant(Date.now());
  const current = (a: Authority) => a.grantVersion === 1 && a.grantId === 'grant-' + a.principal;
  const dbQuery = async (sql: string, actor = food) =>
    withScope(pool, actor, async c => (await c.query(sql)).rows);
  const provider: OutletPosProvider = {
    menu: async () => ({ ok: true, value: {
      route, version: menuVersion, asOf: new Date(Date.now() + clockOffset).toISOString(),
      items: [{ sku: 'lunch', name: 'Lunch', pricePaise: 20000, stock: 1 }],
    } }),
    capabilities: async () => ({ ok: true, value: {
      lookup: 'ORIGINAL_REFERENCE', preventsDuplicates: true, retryLimit: 1,
      cancellation: 'STAFF_ONLY', reviewAfterMs: 60000,
    } }),
    submit: async (_ctx, input) => {
      // Independent connection proves that the original POS intent committed before the network call.
      const rows = await dbQuery('SELECT order_id FROM food_pos_submissions');
      assert(rows.some(r => r.order_id === input.orderId));
      assert.equal(input.orderId, input.posReference);
      submissions.push(input.orderId);
      if (lost) { lost = false; throw new Error('POS reply lost'); }
      return { ok: true, value: { ...ticket(input.orderId), status: 'ACCEPTED' } };
    },
    lookup: async (_ctx, input) => ({ ok: true, value: noTicket ? { status: 'UNKNOWN', retry: 'LOOKUP' } : next === 'REJECTED'
      ? { ...ticket(input.orderId), status: 'REJECTED', reasonCode: 'CLOSED' }
      : { ...ticket(input.orderId), status: next } }),
    cancel: async () => { throw new Error('Unexpected cancellation'); },
    receiveCallback: async () => 'DENIED',
  };
  function ticket(id: string) {
    return { route, orderId: id, posReference: id, eventId: randomUUID(), posOrderId: 'ticket-' + id };
  }
  const options: Options = {
    clock: () => new Date(Date.now() + clockOffset).toISOString(),
    outlets: [{ name: 'Campus cafe', open: true, provider, route }], isCurrent: current,
    visit: () => visit, eligible: () => true, destinationAllowed: (_a, d) => d === 'desk-a',
    getFunding: ref => intents.get(ref.orderId) ?? null,
    recordFundingDecision: (ref, input) => {
      const f = intents.get(ref.orderId)!;
      assert.equal(f.version, input.expectedVersion);
      decisions.push(input.decision);
      f.status = input.decision === 'POS_ACCEPTED' ? 'COMMITTED' : 'REVERSING';
      f.version++;
      return { ...f };
    },
    verifyDelivery: (_ref, id) => id === 'job',
    canReconcile: a => a.principal === 'next',
  };
  const service = () => createPostgresService(options, { pool, key, verify: (a, p) => current(a) && a.permissions.includes(p) });
  async function call<K extends Operation>(actor: Authority, operation: K, input: Input<K>, operationId: string = randomUUID()) {
    return await service().dispatch({
      domain: 'food-ordering', operation, tenant: actor.tenant, campus: actor.campus,
      authority: actor, correlationId: randomUUID(), input, operationId,
    }) as Output<K>;
  }
  const sync = (expectedVersion: number) => call(food, 'syncOutletMenu', { ...menuInput, expectedVersion });
  const refresh = (a = food) => service().run(a, 'food-ordering.syncOutletMenu', s => s.revalidateMenu(a));
  const quote = (a = employee) => call(a, 'quoteFoodCart', { ...selection, expectedVersion: menuVersion });
  const place = (cartId: string, actor = employee, operationId?: string, desk = false) =>
    call(actor, 'placeFoodOrder', { cartId, expectedVersion: 1,
      fulfilment: desk ? { mode: 'DESK', destinationId: 'desk-a' } : { mode: 'PICKUP' } }, operationId);
  const status = (id: string, a = employee) => call(a, 'getFoodOrder', { id });
  const reconcile = async (id: string, a = employee) => call(food, 'reconcileFoodOrder',
    { id, expectedVersion: (await status(id, a)).version });
  function confirmation(orderId: string) {
    const source = { sourceId: orderId, sourceType: 'FOOD' as const, obligationId: 'ob-' + orderId };
    intents.set(orderId, { ...source, status: 'CONFIRMED', version: 3, grossPaise: 20000,
      discountPaise: 4000, benefitPaise: 6000, cashDuePaise: 10000 });
    return event('funding.confirmed', source.obligationId, source, 3);
  }

  await sync(0);
  assert.deepEqual((await call(employee, 'listCampusOutlets', {})).items,
    [{ outletId, name: 'Campus cafe', open: true, version: menuVersion }]);
  assert.deepEqual((await call(employee, 'getOutletMenu', menuInput)).items,
    [{ sku: 'lunch', name: 'Lunch', pricePaise: 20000, stock: 1 }]);
  assert.equal((await call(staff, 'getOutletStock', menuInput)).items[0].stock, 1);
  clockOffset = 301000;
  await assert.rejects(call(staff, 'getOutletStock', menuInput), { code: 'UNAVAILABLE' });
  clockOffset = 0;
  await assert.rejects(dbQuery('UPDATE food_menu_items SET held = allocated + 1'), { code: '23514' });
  for (const actor of [employee, guest, { ...staff, tenant: 'other' }, { ...staff, resource: 'other' },
    { ...staff, campus: 'other' }, { ...staff, shiftId: undefined }]) {
    await assert.rejects(call(actor, 'getOutletStock', menuInput), { code: 'FORBIDDEN' });
  }
  await assert.rejects(call(staff, 'getOutletMenu', menuInput), { code: 'FORBIDDEN' });
  const carts = await Promise.all([quote(), quote()]);
  const keys = [randomUUID(), randomUUID()];
  const race = await Promise.allSettled(carts.map((c, i) => place(c.cartId, employee, keys[i])));
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1);
  const winner = race.findIndex(r => r.status === 'fulfilled');
  const result = race[winner];
  assert(result.status === 'fulfilled');
  const { orderId } = result.value;
  const cartId = carts[winner].cartId;
  pool = await restart();
  assert.deepEqual((await call(employee, 'listMyFoodOrders', {})).items, [result.value]);
  assert.deepEqual((await call(makeActor('employee', 'other'), 'listMyFoodOrders', {})).items, []);
  assert.deepEqual((await call(staff, 'listOutletOrders', menuInput)).items, [result.value]);
  assert.equal((await call(staff, 'getOutletStock', menuInput)).items[0].stock, 0);
  assert.deepEqual(await place(cartId, employee, keys[winner]), result.value);
  await assert.rejects(place(cartId, employee, keys[winner], true), { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(place(cartId), { code: 'CONFLICT' });
  for (const change of [{ tenant: 'other' }, { campus: 'other' }, { resource: 'other' }, { grantVersion: 2 }]) {
    await assert.rejects(status(orderId, { ...employee, ...change }), { code: 'FORBIDDEN' });
  }
  assert.equal((await dbQuery('SELECT held FROM food_menu_items'))[0].held, 1);
  clockOffset = 160000;
  await assert.rejects(refresh(employee), { code: 'FORBIDDEN' });
  await assert.rejects(refresh({ ...food, permissions: ['food-ordering.syncOutletMenu', 'food-ordering.menu'] }),
    { code: 'FORBIDDEN' });
  await refresh();
  assert.equal((await call(staff, 'getOutletStock', menuInput)).items[0].stock, 0);
  assert.deepEqual(await dbQuery('SELECT allocated, held FROM food_menu_items'), [{ allocated: 1, held: 1 }]);
  assert.deepEqual(await dbQuery('SELECT * FROM food_orders', { ...food, resource: 'other' }), []);
  const funding = confirmation(orderId);
  await Promise.all([service().consume(funding, food), service().consume(funding, food)]);
  assert.equal(submissions.length, 0);
  pool = await restart();
  assert.equal((await service().pending(food))[0].action, 'DRAIN');
  await Promise.all([service().drain(food, orderId), service().drain(food, orderId)]);
  assert.deepEqual(submissions, [orderId]);
  assert.equal((await status(orderId)).status, 'POS_PENDING');
  assert.equal((await service().pending(food))[0].action, 'LOOKUP');
  pool = await restart();
  next = 'READY';
  await reconcile(orderId);
  assert.equal(decisions.length, 0);
  await service().drain(food, orderId);
  assert.deepEqual(decisions, ['POS_ACCEPTED']);
  await service().consume(funding, food);
  assert.equal((await service().outbox(publisher)).length, 1);
  assert.equal((await dbQuery('SELECT * FROM outbox_events', publisher)).length, 1);
  const proof = await call(employee, 'getFoodPickupCode', { id: orderId });
  pool = await restart();
  assert.deepEqual(await call(employee, 'getFoodPickupCode', { id: orderId }), proof);
  const collect = (i: number) => call(staff, 'redeemFoodPickup',
    { id: orderId, code: proof.code, expectedVersion: proof.version }, keys[i]);
  const picked = await Promise.allSettled([collect(0), collect(1)]);
  assert.equal(picked.filter(r => r.status === 'fulfilled').length, 1);
  const winningOp = picked.findIndex(r => r.status === 'fulfilled');
  pool = await restart();
  assert.equal((await collect(winningOp)).status, 'COLLECTED');
  assert.equal((await call(makeActor('outlet', 'next'), 'getFoodOperation', { id: keys[winningOp] })).outcome, 'COMMITTED');
  assert.deepEqual(await dbQuery('SELECT status, obligation_id, code_key_id FROM food_orders'), [
    { status: 'COLLECTED', obligation_id: 'ob-' + orderId, code_key_id: null },
  ]);
  assert.deepEqual(await dbQuery('SELECT allocated, held FROM food_menu_items'), [{ allocated: 0, held: 0 }]);

  clockOffset = 32 * 86400000;
  await assert.rejects(call(staff, 'getOutletStock', menuInput), { code: 'UNAVAILABLE' });
  menuVersion++;
  await assert.rejects(refresh(), { code: 'CONFLICT' });
  menuVersion--;
  await refresh();
  const refreshed = await call(staff, 'getOutletStock', menuInput);
  assert.equal(refreshed.items[0].stock, 0);
  assert.equal(refreshed.version, 1);
  assert.equal((await dbQuery('SELECT synced_at FROM food_outlets'))[0].synced_at.toISOString(), refreshed.asOf);
  assert.deepEqual(await dbQuery('SELECT allocated, held FROM food_menu_items'), [{ allocated: 0, held: 0 }]);
  clockOffset = 0;
  menuVersion++;
  await sync(1);
  const desk = await place((await quote()).cartId, employee, randomUUID(), true);
  await service().consume(confirmation(desk.orderId), food);
  await service().drain(food, desk.orderId);
  await reconcile(desk.orderId);
  pool = await restart();
  const query = { tenant, campus, outletId, orderId: desk.orderId, version: (await status(desk.orderId)).version };
  assert.equal((await service().loadOrder(query, runner))?.destinationId, 'desk-a');
  await assert.rejects(call(employee, 'getFoodPickupCode', { id: desk.orderId }), { code: 'CONFLICT' });
  const delivered = event('delivery.completed', 'job', { deliveryId: 'job', orderId: desk.orderId,
    completedAt: new Date().toISOString() });
  await service().consume(delivered, food);
  await service().consume(delivered, food);
  assert.equal((await status(desk.orderId)).status, 'DELIVERED');
  assert.equal((await dbQuery("SELECT * FROM food_orders WHERE fulfilment='DESK' AND delivery_id='job' AND code_key_id IS NULL")).length, 1);

  menuVersion++;
  await sync(2);
  const forbidden = { code: 'FORBIDDEN' };
  const wrong = { ...guest, sessionId: 'different-session' };
  await assert.rejects(quote(wrong), forbidden);
  await assert.rejects(call(guest, 'getOutletMenu', { id: 'sibling' }), forbidden);
  await assert.rejects(quote({ ...guest, resource: outletId }), forbidden);
  assert.equal((await call(guest, 'getOutletMenu', menuInput)).items[0].stock, 1);
  const guestCart = await quote(guest);
  const guestOp = randomUUID();
  const visitStart = structuredClone(visit);
  for (const edit of [{ grantActive: false }, { memberId: 'different' }, { entitlementId: 'different' },
    { visitId: 'different' }, { towerId: 'different' }, { services: [] }, { outletIds: [] },
    { outletIds: ['sibling'] }, { eligibilityExpiresAtMs: Date.now() }, { eligibilityVersion: 2 }]) {
    Object.assign(visit, edit);
    await assert.rejects(place(guestCart.cartId, guest), forbidden);
    Object.assign(visit, visitStart);
  }
  // Veto after SQL projection. The guest receipt, stock reservation and order must roll back together.
  let checks = 0;
  const veto = createPostgresService(options, { pool, key, verify: () => ++checks < 3 });
  await assert.rejects(veto.dispatch({ domain: 'food-ordering', operation: 'placeFoodOrder',
    authority: guest, input: { cartId: guestCart.cartId, expectedVersion: 1, fulfilment: { mode: 'PICKUP' } },
    tenant, campus, correlationId: randomUUID(), operationId: guestOp }), forbidden);
  assert.equal(checks, 3);
  assert.equal((await dbQuery('SELECT held FROM food_menu_items'))[0].held, 0);
  assert.deepEqual(await dbQuery("SELECT * FROM food_orders WHERE channel='VISITOR_WEB'"), []);
  assert.equal((await pool.query("SELECT nullif(current_setting('app.resource_id',true),'') AS target")).rows[0].target, null);
  const order = await place(guestCart.cartId, guest, guestOp);
  assert.equal(order.outletId, outletId);
  assert.deepEqual((await dbQuery("SELECT resource_id, role_id FROM audit WHERE action='food-ordering.placeFoodOrder' AND outcome='ALLOWED'", guest)),
    [{ resource_id: guest.resource, role_id: 'visitor' }]);
  assert.deepEqual(await withScope(pool, guest, async client => (await client.query(
    "SELECT resource_id FROM idempotency WHERE operation='placeFoodOrder' AND operation_id=$1", [guestOp])).rows),
  [{ resource_id: guest.resource }]);
  assert.equal((await call(guest, 'getFoodOperation', { id: guestOp })).resourceId, order.orderId);
  pool = await restart();
  assert.deepEqual(await place(guestCart.cartId, guest, guestOp), order);
  await assert.rejects(place(guestCart.cartId, wrong, guestOp), forbidden);
  visit.outletIds = ['sibling'];
  await assert.rejects(place(guestCart.cartId, guest, guestOp), forbidden);
  await assert.rejects(status(order.orderId, guest), forbidden);
  await assert.rejects(call(guest, 'getFoodOperation', { id: guestOp }), forbidden);
  visit.outletIds = [outletId];

  const finance = { ...makeActor('payments-and-finance'), resource: order.orderId };
  const visits = { ...makeActor('visitors-and-parcels'), resource: visit.towerId };
  const discovery = { ...visits, permissions: ['food-ordering.listVisitOrders'] };
  const membership = { tenant, campus, resource: visit.towerId, visitId: visit.visitId, memberId: visit.memberId,
    guestId: guest.principal, entitlementId: visit.entitlementId };
  assert.deepEqual(await service().listVisitOrders(membership, discovery), { orderIds: [order.orderId] });
  for (const change of [{ memberId: 'different' }, { visitId: 'other' }, { guestId: 'other' }, { entitlementId: 'other' }]) {
    assert.deepEqual(await service().listVisitOrders({ ...membership, ...change }, discovery), { orderIds: [] });
  }
  for (const change of [{ tenant: 'other' }, { campus: 'other' }, { resource: 'other' }]) {
    await assert.rejects(service().listVisitOrders({ ...membership, ...change }, discovery), forbidden);
  }
  await assert.rejects(service().listVisitOrders(membership, visits), forbidden);
  await assert.rejects(service().listVisitOrders(membership, { ...discovery, role: 'employee' }), forbidden);
  const source = { authority: guest, orderId: order.orderId };
  const owner = { tenant, campus, resource: visit.towerId, id: visit.visitId, memberId: visit.memberId,
    kind: 'ORDER', resourceId: order.orderId, guestId: guest.principal, entitlementId: visit.entitlementId,
    checkedOutAt: new Date().toISOString() };
  const fundingSource = () => service().lookupGuestOrder(source, finance);
  assert.equal((await fundingSource()).grossPaise, guestCart.grossPaise);
  await assert.rejects(service().lookupGuestOrder({ ...source, authority: wrong }, finance), forbidden);
  await assert.rejects(service().lookupGuestOrder(source, { ...finance, resource: 'other' }), forbidden);
  await assert.rejects(service().run(finance, 'food-ordering.resolveOutstanding',
    s => s.lookupGuestOrder(source, finance)), forbidden);
  visit.services = ['FOOD'];
  await assert.rejects(fundingSource(), forbidden);
  visit.services = ['FOOD', 'FOOD_PAYMENT'];
  assert.equal(await service().resolveOutstanding(owner, visits), undefined);
  await service().consume(confirmation(order.orderId), food);
  owner.checkedOutAt = new Date().toISOString();
  assert.equal((await service().resolveOutstanding(owner, visits))?.open, true);
  await assert.rejects(fundingSource(), forbidden);
  assert.equal((await service().lookupGuestOrder({ ...source, purpose: 'STATUS' }, finance)).status, 'POS_PENDING');
  await service().drain(food, order.orderId);
  await reconcile(order.orderId, guest);
  const ready = await status(order.orderId, guest);
  await assert.rejects(call(guest, 'getFoodPickupCode', { id: order.orderId }), forbidden);
  options.allowGuestPickup = () => true;
  const pickupProof = await call(guest, 'getFoodPickupCode', { id: order.orderId });
  assert.equal(pickupProof.outletId, outletId);
  assert.equal(pickupProof.version, ready.version);
  assert.equal(pickupProof.code, (await service().guestPickup(order.orderId, alert)).code);
  await assert.rejects(call(wrong, 'getFoodPickupCode', { id: order.orderId }), forbidden);
  visit.authority = wrong;
  await assert.rejects(status(order.orderId, wrong), forbidden);
  options.allowGuestStatusRecovery = (_a, id) => id === order.orderId;
  assert.deepEqual(await status(order.orderId, wrong), ready);
  await assert.rejects(call(wrong, 'getFoodPickupCode', { id: order.orderId }), forbidden);
  await assert.rejects(service().lookupGuestOrder({ ...source, authority: wrong, purpose: 'STATUS' }, finance), forbidden);
  visit.eligibilityVersion = 2;
  await assert.rejects(status(order.orderId, wrong), forbidden);
  visit.eligibilityVersion = 1;
  visit.authority = guest;
  await assert.rejects(call(guest, 'getFoodPickupCode', { id: orderId }), forbidden);
  visit.services = ['FOOD'];
  await assert.rejects(call(guest, 'getFoodPickupCode', { id: order.orderId }), forbidden);
  visit.services = ['FOOD', 'FOOD_PAYMENT'];
  owner.checkedOutAt = new Date().toISOString();
  const reader = checkout(visit, order.orderId, ready.version, Date.parse(owner.checkedOutAt));
  pool = await restart();
  const activeProof = await service().resolveOutstanding(owner, visits);
  assert.equal(activeProof?.version, ready.version);
  assert.equal(activeProof?.openedAt, order.createdAt);
  assert.equal(activeProof?.open, true);
  assert.equal((await status(order.orderId, reader)).status, 'READY');
  await assert.rejects(call(reader, 'getFoodPickupCode', { id: order.orderId }), forbidden);
  assert.deepEqual(await service().listVisitOrders(membership, discovery), { orderIds: [order.orderId] });
  for (const change of [{ id: 'other' }, { memberId: 'other' }, { entitlementId: 'other' }, { guestId: 'other' },
    { kind: 'CLAIM' }, { resourceId: 'other' }, { resourceId: orderId }, { checkedOutAt: 'invalid' },
    { checkedOutAt: new Date(Date.parse(order.createdAt) - 1).toISOString() },
    { checkedOutAt: new Date(Date.now() + 60000).toISOString() }]) {
    assert.equal(await service().resolveOutstanding({ ...owner, ...change }, visits), undefined);
  }
  for (const change of [{ tenant: 'other' }, { campus: 'other' }, { resource: 'other' }]) {
    await assert.rejects(service().resolveOutstanding({ ...owner, ...change }, visits), forbidden);
    assert.equal(await service().resolveOutstanding({ ...owner, ...change }, { ...visits, ...change }), undefined);
  }
  await assert.rejects(service().run(visits, 'food-ordering.lookupGuestOrder',
    s => s.resolveOutstanding(owner, visits)), forbidden);
  await assert.rejects(service().resolveOutstanding(owner, { ...visits, role: 'employee' }), forbidden);
  await assert.rejects(service().resolveOutstanding(owner, { ...visits, permissions: [] }), forbidden);
  await assert.rejects(status(orderId, reader), forbidden);
  await assert.rejects(status(order.orderId, guest), forbidden);
  await assert.rejects(fundingSource(), forbidden);
  await assert.rejects(quote(reader), forbidden);
  visit.version++;
  await assert.rejects(status(order.orderId, reader), forbidden);
  visit.version--;
  const saved = intents.get(order.orderId)!;
  intents.delete(order.orderId);
  await assert.rejects(service().resolveOutstanding(owner, visits), { code: 'UNAVAILABLE' });
  intents.set(order.orderId, { ...saved, status: 'REVERSED' });
  assert.equal(await service().resolveOutstanding(owner, visits), undefined);
  await assert.rejects(status(order.orderId, reader), forbidden);
  intents.set(order.orderId, saved);
  clockOffset = 901000;
  assert.equal(await service().resolveOutstanding(owner, visits), undefined);
  await assert.rejects(status(order.orderId, reader), forbidden);
  clockOffset = 0;
  const guestProof = await service().guestPickup(order.orderId, alert);
  assert.match(guestProof.code, /^\d{6}$/);
  const incorrect = guestProof.code === '000000' ? '000001' : '000000';
  const pickup = { id: order.orderId, expectedVersion: (await status(order.orderId, reader)).version };
  const failedKey = randomUUID();
  for (let attempt = 0; attempt < 6; attempt++) {
    await assert.rejects(call(staff, 'redeemFoodPickup', { ...pickup, code: incorrect },
      attempt < 2 ? failedKey : randomUUID()), { code: 'FORBIDDEN' });
  }
  pool = await restart();
  await assert.rejects(call(staff, 'redeemFoodPickup', { ...pickup, code: guestProof.code }), { code: 'RATE_LIMITED' });
  assert.equal(await service().resolveOutstanding(owner, visits), undefined);
  await assert.rejects(status(order.orderId, reader), forbidden);
  await assert.rejects(place(guestCart.cartId, guest, guestOp), { code: 'FORBIDDEN' });
  assert.equal((await service().outbox(publisher)).length, 3);
  assert((await service().readAudit(food)).length > 0);

  // Simulate process death after the claim committed but before the provider received the command.
  menuVersion++;
  await sync(3);
  const interrupted = (await place((await quote()).cartId)).orderId;
  await service().consume(confirmation(interrupted), food);
  const original = await service().run(food, 'food-ordering.drainEffects', s => s.claim(food, interrupted));
  assert(original?.kind === 'POS');
  pool = await restart();
  await service().drain(food, interrupted);
  assert(!submissions.includes(interrupted));
  noTicket = true;
  await reconcile(interrupted);
  noTicket = false;
  assert.equal((await service().pending(food)).find(r => r.orderId === interrupted)?.action, 'DRAIN');
  await service().drain(food, interrupted);
  assert.equal(submissions.filter(i => i === interrupted).length, 1);
  assert.equal((await status(interrupted)).status, 'ACCEPTED');
  assert.equal((await dbQuery('SELECT count(*) AS n FROM food_pos_submissions WHERE attempts=2 AND lookup_for_attempt=1'))[0].n, '1');
  await reconcile(interrupted);
  const expiredProof = await call(employee, 'getFoodPickupCode', { id: interrupted });
  clockOffset = 901000;
  pool = await restart();
  await assert.rejects(call(employee, 'getFoodPickupCode', { id: interrupted }), { code: 'EXPIRED' });
  await assert.rejects(call(staff, 'redeemFoodPickup',
    { id: interrupted, expectedVersion: expiredProof.version, code: expiredProof.code }), { code: 'EXPIRED' });
  assert.equal((await status(interrupted)).status, 'READY');

  clockOffset = 0;
  visit = activeGrant(Date.now());
  menuVersion++;
  await sync(4);
  const paid = await place((await quote(guest)).cartId, guest);
  await service().consume(confirmation(paid.orderId), food);
  await service().drain(food, paid.orderId);
  await reconcile(paid.orderId, guest);
  const paidProof = await service().guestPickup(paid.orderId, alert);
  const checkedOut = { ...owner, resourceId: paid.orderId, checkedOutAt: new Date().toISOString() };
  const before = await service().resolveOutstanding(checkedOut, visits);
  assert(before?.open);
  const followup = checkout(visit, paid.orderId, before.version, Date.parse(checkedOut.checkedOutAt));
  assert.equal((await status(paid.orderId, followup)).status, 'READY');
  assert.equal((await call(staff, 'redeemFoodPickup', {
    id: paid.orderId, expectedVersion: before.version, code: paidProof.code,
  })).status, 'COLLECTED');
  pool = await restart();
  assert.equal(await service().resolveOutstanding(checkedOut, visits), undefined);
  await assert.rejects(status(paid.orderId, followup), forbidden);
}
