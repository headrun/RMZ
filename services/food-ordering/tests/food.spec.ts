import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createPosSimulator } from '@rmz/connector-commerce';
import { domain } from '@rmz/contracts/food-ordering';
import type { Authority, Input, Output } from '@rmz/contracts';
import { createService, type Options } from '../src/index.ts';

import {
  route, tenant, campus, outletId, menuInput, selection, makeActor, employee, guest, staff,
  food, runner, publisher, alert, timestamp, event, activeGrant, checkout, type Operation,
} from './actors.ts';

async function fixture(config: {
  dedup?: boolean; lookup?: boolean; stock?: number; overrides?: Options; loseDecision?: boolean;
} = {}) {
  let now = Date.parse(timestamp);
  const visit = activeGrant(now);
  const menu = { route, version: 1, asOf: timestamp, items: [
    { sku: 'lunch', name: 'Lunch', pricePaise: 20000, stock: config.stock ?? 1 },
    { sku: 'tea', name: 'Tea', pricePaise: 0, stock: 1 },
  ] };
  const dedup = (config.dedup ?? true) && config.lookup !== false;
  const provider = createPosSimulator({
    seed: 'local', now: () => now, route, menu, maxMenuAgeMs: 300000,
    policy: {
      preventsDuplicates: dedup, lookup: config.lookup === false ? 'UNAVAILABLE' : 'ORIGINAL_REFERENCE',
      retryLimit: dedup ? 1 : 0, cancellation: 'STAFF_ONLY', reviewAfterMs: 10000,
    },
    authorize: async c => c.authority.principal === food.principal,
  });
  const intents = new Map<string, Output<'getPaymentIntent'>>();
  const decisions: Input<'recordFundingDecision'>[] = [];
  const blocked = new Set<string>();
  const service = createService({
    outlets: [{ name: 'Cafe A', route, open: true, provider }], clock: () => new Date(now).toISOString(),
    isCurrent: a => !blocked.has(a.principal), visit: () => visit,
    destinationAllowed: (_a, id) => id === 'desk', eligible: (_ref, owner) => !blocked.has(owner.principal),
    getFunding: ref => intents.get(ref.orderId) ?? null,
    recordFundingDecision: (ref, input) => {
      const f = intents.get(ref.orderId)!;
      expect(input.expectedVersion).toBe(f.version);
      decisions.push(input);
      f.status = input.decision === 'POS_ACCEPTED' ? 'COMMITTED' : 'REVERSING';
      f.version++;
      if (config.loseDecision) throw new Error('ack lost');
      return { ...f };
    },
    verifyDelivery: (_ref, id) => id === 'job-a',
    canReconcile: a => a.principal === 'new-staff',
    offboardedGrants: () => [employee.grantId],
    ...config.overrides,
  });
  function call<K extends Operation>(a: Authority, operation: K, input: Input<K>, operationId: string = randomUUID()) {
    return service.dispatch({
      domain: domain.name, operation, tenant: a.tenant, campus: a.campus, authority: a,
      input: input as Record<string, unknown>, correlationId: 'trace', operationId,
    }) as Promise<Output<K>>;
  }
  const sync = (expectedVersion: number) => call(food, 'syncOutletMenu', { ...menuInput, expectedVersion });
  await sync(0);
  const quote = (a: Authority = employee) => call(a, 'quoteFoodCart', selection);
  function place(cartId: string, actor: Authority = employee, desk = false, operationId?: string) {
    return call(actor, 'placeFoodOrder', {
      cartId, expectedVersion: 1, fulfilment: desk ? { mode: 'DESK', destinationId: 'desk' } : { mode: 'PICKUP' },
    }, operationId);
  }
  const order = async (actor = employee, desk = false) => (await place((await quote(actor)).cartId, actor, desk)).orderId;
  const status = (id: string, a = employee) => call(a, 'getFoodOrder', { id });
  function confirmation(orderId: string, due = 10000) {
    const f: Output<'getPaymentIntent'> = {
      obligationId: 'ob-' + orderId, sourceType: 'FOOD', sourceId: orderId, grossPaise: 20000,
      discountPaise: 4000, benefitPaise: 16000 - due, cashDuePaise: due, status: 'CONFIRMED', version: 3,
    };
    intents.set(orderId, f);
    return event('funding.confirmed', f.obligationId,
      { obligationId: f.obligationId, sourceType: f.sourceType, sourceId: orderId }, 3);
  }
  const reconcile = async (id: string, a = employee) =>
    call(food, 'reconcileFoodOrder', { id, expectedVersion: (await status(id, a)).version });
  async function ready(actor = employee, desk = false, due = 10000) {
    const id = await order(actor, desk);
    await service.consume(confirmation(id, due), food);
    provider.admin.observe(id, 'READY');
    await reconcile(id, actor);
    return id;
  }
  return { service, provider, menu, call, quote, place, order, status, ready, sync, visit, intents, decisions,
    blocked, confirmation, reconcile, advance: (ms: number) => { now += ms; } };
}

describe('Food ordering and fulfilment', () => {
  it('W-23 restricts available stock to the matching outlet duty, separate from customer menu access', async () => {
    const f = await fixture();
    const stock = (a: Authority) => f.call(a, 'getOutletStock', menuInput);
    expect(await stock(staff)).toEqual(await f.call(employee, 'getOutletMenu', menuInput));
    await f.order();
    expect((await stock(staff)).items[0].stock).toBe(0);
    for (const actor of [employee, guest, food, { ...staff, role: 'site-admin' }, { ...staff, shiftId: undefined },
      { ...staff, resource: 'other' }, { ...staff, tenant: 'other' }, { ...staff, campus: 'other' }]) {
      await expect(stock(actor)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(f.call(staff, 'getOutletMenu', menuInput)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    f.advance(300001);
    await expect(stock(staff)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('PRD-13 checks tenant, campus, outlet, actor, duty and command authority on every request', async () => {
    const f = await fixture();
    expect((await f.call(employee, 'listCampusOutlets', {})).items[0]).toMatchObject({ outletId, open: true });
    expect(await f.call(employee, 'getOutletMenu', menuInput)).toEqual(await f.call(guest, 'getOutletMenu', menuInput));
    const cart = await f.quote();
    const op = randomUUID();
    const placed = await f.place(cart.cartId, employee, false, op);
    const { orderId } = placed;
    expect(await f.place(cart.cartId, employee, false, op)).toEqual(placed);
    await expect(f.place(cart.cartId, employee, true, op)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(f.place(cart.cartId)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await f.call(employee, 'getFoodOperation', { id: op })).toMatchObject({ outcome: 'COMMITTED', resourceId: orderId });
    for (const wrong of [{ tenant: 'other' }, { campus: 'other' }, { resource: 'other' },
      { principal: 'other' }, { permissions: [] }, { role: 'runner' }]) {
      await expect(f.status(orderId, { ...employee, ...wrong })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect((await f.call(employee, 'listMyFoodOrders', {})).items).toEqual([placed]);
    expect((await f.call(staff, 'listOutletOrders', menuInput)).items).toEqual([placed]);
    await expect(f.call({ ...staff, shiftId: undefined }, 'listOutletOrders', menuInput)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(f.call(employee, 'syncOutletMenu', { ...menuInput, expectedVersion: 1 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    f.blocked.add(employee.principal);
    await expect(f.place(cart.cartId, employee, false, op)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await f.call(staff, 'listOutletOrders', menuInput)).items).toHaveLength(1);
  });

  it('locks a single cart and all requested SKUs atomically, rejects duplicate, stale and forged lines', async () => {
    const f = await fixture();
    await expect(f.call(employee, 'quoteFoodCart', { ...selection, lines: [...selection.lines, ...selection.lines] }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(f.call(employee, 'quoteFoodCart', { ...selection, grossPaise: 1 } as typeof selection))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });
    const stale = await f.quote();
    f.provider.admin.setMenu({ ...f.menu, version: 2 });
    await f.sync(1);
    await expect(f.place(stale.cartId)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    const carts = await Promise.all([employee, guest].map(a => f.call(a, 'quoteFoodCart', {
      ...selection, expectedVersion: 2, lines: [{ sku: 'tea', quantity: 1 }, ...selection.lines],
    })));
    const winners = await Promise.allSettled([f.place(carts[0].cartId), f.place(carts[1].cartId, guest)]);
    expect(winners.filter(w => w.status === 'fulfilled')).toHaveLength(1);
    expect((await f.call(employee, 'getOutletMenu', menuInput)).items.map(i => i.stock)).toEqual([0, 0]);
    await expect(f.call(employee, 'getOutletMenu', { ...menuInput, cursor: 'forged' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    f.advance(301000);
    await expect(f.call(employee, 'getOutletMenu', menuInput)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('narrows campus lists to granted outlets, preserving customer ownership', async () => {
    const f = await fixture({ overrides: { allowedOutlets: a => a.principal === 'other' ? [] : [outletId] } });
    const id = await f.order();
    const campusUser = { ...employee, resource: campus };
    const other = { ...campusUser, principal: 'other' };
    expect((await f.call(campusUser, 'listCampusOutlets', {})).items.map(x => x.outletId)).toEqual([outletId]);
    expect((await f.call(campusUser, 'listMyFoodOrders', {})).items.map(x => x.orderId)).toEqual([id]);
    expect((await f.call(other, 'listCampusOutlets', {})).items).toEqual([]);
    expect((await f.call(other, 'listMyFoodOrders', {})).items).toEqual([]);
    await expect(f.call(campusUser, 'getOutletMenu', menuInput)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('revalidates price at funding commitment and compensates once without dispatch', async () => {
    const f = await fixture();
    const id = await f.order();
    const e = f.confirmation(id);
    f.provider.admin.setMenu({ ...f.menu, version: 2, items: [{ ...f.menu.items[0], pricePaise: 30000 }] });
    await f.service.consume(e, food);
    await f.service.consume({ ...e, id: randomUUID() }, food);
    expect(f.provider.admin.calls('submit')).toBe(0);
    expect(f.decisions.map(d => d.decision)).toEqual(['CANCELLED']);
    expect((await f.status(id)).status).toBe('CANCELLED');
  });

  it('W-05 verifies mixed funding, advances POS once and races operator pickups with scoped recovery', async () => {
    const f = await fixture();
    const id = await f.order();
    const e = f.confirmation(id);
    f.intents.get(id)!.cashDuePaise = 11000;
    await expect(f.service.consume(e, food)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.provider.admin.calls('submit')).toBe(0);
    f.intents.get(id)!.cashDuePaise = 10000;
    await Promise.all([f.service.consume(e, food), f.service.consume(e, food)]);
    await f.service.consume(e, food);
    await f.service.consume({ ...e, id: randomUUID() }, food);
    expect(f.provider.admin.calls('submit')).toBe(1);
    expect(f.decisions.map(d => d.decision)).toEqual(['POS_ACCEPTED']);
    f.provider.admin.observe(id, 'PREPARING');
    expect((await f.reconcile(id)).status).toBe('PREPARING');
    f.provider.admin.observe(id, 'READY');
    const ready = await f.reconcile(id);
    const code = (await f.call(employee, 'getFoodPickupCode', { id })).code;
    expect((await f.call(employee, 'getFoodPickupCode', { id })).code).toBe(code);
    const input = { id, expectedVersion: ready.version, code };
    await expect(f.call(staff, 'redeemFoodPickup', { ...input, code: code === '000000' ? '000001' : '000000' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    const op = randomUUID();
    const attempts = await Promise.allSettled([f.call(staff, 'redeemFoodPickup', input, op), f.call(staff, 'redeemFoodPickup', input)]);
    expect(attempts.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
    expect((await f.call(staff, 'redeemFoodPickup', input, op)).status).toBe('COLLECTED');
    expect((await f.call(makeActor('outlet', 'new-staff'), 'getFoodOperation', { id: op })).resourceId).toBe(id);
    await expect(f.call(makeActor('outlet', 'unauthorised'), 'getFoodOperation', { id: op })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await f.service.outbox(publisher)).map(e => e.data)).toEqual([{ orderId: id, outletId, fulfilment: 'PICKUP' }]);
    expect(JSON.stringify(await f.service.readAudit(food))).not.toContain('"code"');
    await expect(f.call(employee, 'getFoodPickupCode', { id })).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('W-07 keeps only the named guest pickup after checkout and expires its code', async () => {
    const f = await fixture();
    const cart = await f.quote(guest);
    await expect(f.place(cart.cartId, guest, true)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const id = await f.ready(guest, false, 0);
    const reader = checkout(f.visit, id, (await f.status(id, guest)).version, Date.parse(timestamp));
    await expect(f.status(id, guest)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const ready = await f.status(id, reader);
    expect(ready.status).toBe('READY');
    await expect(f.quote(guest)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(f.call(employee, 'getFoodPickupCode', { id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const receipt = await f.service.guestPickup(id, alert);
    expect(receipt.code).toMatch(/^[0-9]{6}$/);
    f.visit.memberId = 'someone-else';
    await expect(f.status(id, reader)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    f.advance(900001);
    await expect(f.call(staff, 'redeemFoodPickup', { id, expectedVersion: ready.version, code: receipt.code }))
      .rejects.toMatchObject({ code: 'EXPIRED' });
  });

  it('W-07 refuses empty merchant eligibility and rechecks scope even for a recorded cart', async () => {
    const f = await fixture();
    const menu = () => f.call(guest, 'getOutletMenu', menuInput);
    const original = structuredClone(f.visit);
    const op = randomUUID();
    const quote = () => f.call(guest, 'quoteFoodCart', selection, op);
    const cart = await quote();
    expect((await f.call(guest, 'getFoodOperation', { id: op })).resourceId).toBe(cart.cartId);
    for (const change of [
      { services: [] }, { outletIds: [] }, { outletIds: [outletId, outletId] },
      { outletIds: ['sibling'] }, { eligibilityVersion: 0 }, { grantActive: false },
      { eligibilityExpiresAtMs: Date.parse(timestamp) }, { grantStartsAtMs: Date.parse(timestamp) + 1 },
      { memberId: 'other' }, { authority: { ...guest, tenant: 'other' } }, { authority: { ...guest, campus: 'other' } },
    ]) {
      Object.assign(f.visit, change);
      await expect(menu()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(quote()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      Object.assign(f.visit, original);
    }
    const otherSession = { ...guest, sessionId: 'another-session' };
    f.visit.authority = otherSession;
    await expect(f.place(cart.cartId, otherSession)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    f.visit.authority = guest;
    expect(await quote()).toEqual(cart);
    const order = await f.place(cart.cartId, guest, false, randomUUID());
    expect(order.outletId).toBe(outletId);
    const reader = checkout(f.visit, order.orderId, order.version, Date.parse(timestamp));
    await expect(f.status(order.orderId, reader)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('W-07 keeps guest status closed after collection and refuses an unauthenticated private proof', async () => {
    const f = await fixture();
    const id = await f.ready(guest);
    const version = (await f.status(id, guest)).version;
    const proof = await f.service.guestPickup(id, alert);
    const reader = checkout(f.visit, id, version, Date.parse(timestamp));
    expect((await f.status(id, reader)).status).toBe('READY');
    await expect(f.service.resolveOutstanding({
      tenant, campus, id: f.visit.visitId, resource: f.visit.towerId, entitlementId: f.visit.entitlementId,
      memberId: guest.resource, guestId: guest.principal, kind: 'ORDER', resourceId: id, checkedOutAt: timestamp,
    }, { ...makeActor('visitors-and-parcels'), resource: f.visit.towerId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await f.call(staff, 'redeemFoodPickup', { id, code: proof.code, expectedVersion: version });
    await expect(f.status(id, reader)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('W-19 emits one desk event, verifies runner context and rejects pickup and mismatched delivery', async () => {
    const f = await fixture();
    const id = await f.ready(employee, true);
    await f.reconcile(id);
    const events = await f.service.outbox(publisher);
    expect(events).toHaveLength(1);
    const query = { tenant, campus, outletId, orderId: id, version: events[0].entityversion };
    expect(await f.service.loadOrder(query, runner)).toMatchObject({ funded: true, destinationId: 'desk', fulfilment: 'DESK' });
    await expect(f.service.loadOrder({ ...query, campus: 'wrong' }, runner)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(f.call(employee, 'getFoodPickupCode', { id })).rejects.toMatchObject({ code: 'CONFLICT' });
    const complete = (job: string) => event('delivery.completed', job, { orderId: id, deliveryId: job, completedAt: timestamp });
    await expect(f.service.consume(complete('wrong'), food)).rejects.toMatchObject({ code: 'CONFLICT' });
    await f.service.consume(complete('job-a'), food);
    await f.service.consume(complete('job-a'), food);
    expect((await f.status(id)).status).toBe('DELIVERED');
    expect(await f.service.loadOrder(query, runner)).toBeNull();
  });

  it.each(['BEFORE_RECEIPT', 'AFTER_COMMIT'] as const)('W-23 uses original reference after %s', async fault => {
    const f = await fixture();
    const id = await f.order();
    f.provider.admin.failNext('submit', fault);
    await f.service.consume(f.confirmation(id), food);
    expect(await f.status(id)).toMatchObject({ status: 'POS_PENDING', reviewOpen: false });
    expect(f.decisions).toHaveLength(0);
    expect((await f.reconcile(id)).status).toBe('ACCEPTED');
    expect(f.provider.admin.calls('lookup')).toBe(1);
    expect(f.provider.admin.calls('submit')).toBe(fault === 'BEFORE_RECEIPT' ? 2 : 1);
    expect(f.decisions).toHaveLength(1);
  });

  it.each([{ lookup: true, dedup: false }, { lookup: false, dedup: false }])('does not blindly retry an unproven POS %j', async config => {
    const f = await fixture(config);
    const id = await f.order();
    f.provider.admin.failNext('submit', 'BEFORE_RECEIPT');
    await f.service.consume(f.confirmation(id), food);
    f.advance(10001);
    expect(await f.reconcile(id)).toMatchObject({ reviewOpen: true, status: 'POS_PENDING' });
    expect(f.provider.admin.calls('submit')).toBe(1);
    expect(f.decisions).toHaveLength(0);
    expect(await f.service.outbox(publisher)).toHaveLength(0);
  });

  it('escalates on the last unresolved lookup without refunding or resubmitting again', async () => {
    const f = await fixture();
    const id = await f.order();
    f.provider.admin.failNext('submit', 'BEFORE_RECEIPT');
    await f.service.consume(f.confirmation(id), food);
    f.provider.admin.failNext('submit', 'BEFORE_RECEIPT');
    expect(await f.reconcile(id)).toMatchObject({ status: 'POS_PENDING', reviewOpen: false });
    expect(await f.reconcile(id)).toMatchObject({ status: 'POS_PENDING', reviewOpen: true });
    expect(await f.reconcile(id)).toMatchObject({ status: 'POS_PENDING', reviewOpen: true });
    expect(f.provider.admin.calls('submit')).toBe(2);
    expect(f.provider.admin.calls('lookup')).toBe(2);
    expect(f.decisions).toHaveLength(0);
    expect(await f.service.outbox(publisher)).toHaveLength(0);
  });

  it('excludes a rejected order, restores stock and resists a later conflicting confirmation', async () => {
    const f = await fixture();
    const id = await f.order();
    const e = f.confirmation(id);
    f.provider.admin.failNext('submit', 'AFTER_COMMIT');
    await f.service.consume(e, food);
    f.provider.admin.observe(id, 'REJECTED');
    expect((await f.reconcile(id)).status).toBe('REJECTED');
    f.provider.admin.observe(id, 'READY');
    await f.service.consume({ ...e, id: randomUUID() }, food);
    expect((await f.reconcile(id)).status).toBe('REJECTED');
    expect(f.decisions.map(d => d.decision)).toEqual(['POS_REJECTED']);
    expect((await f.call(employee, 'getOutletMenu', menuInput)).items[0].stock).toBe(1);
    expect(await f.service.outbox(publisher)).toHaveLength(0);
  });

  it('rechecks authority, rejects forged events and compensates late funding without a POS order', async () => {
    const f = await fixture();
    const id = await f.order();
    const e = f.confirmation(id);
    await expect(f.service.consume({ ...e, source: 'bad' }, food)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(f.service.consume({ ...e, campusid: 'other' }, food)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(f.service.consume(e, employee)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    f.advance(300001);
    await f.service.consume(e, food);
    await expect(f.service.consume({ ...e, entityversion: 2 }, food)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(f.provider.admin.calls('submit')).toBe(0);
    expect(f.decisions.map(d => d.decision)).toEqual(['EXPIRED']);
    expect((await f.status(id)).status).toBe('EXPIRED');
  });

  it('holds back a lost commitment until verified and blocks redemption after a full reversal', async () => {
    const f = await fixture({ loseDecision: true });
    const id = await f.order();
    const e = f.confirmation(id);
    await f.service.consume(e, food);
    expect((await f.status(id)).reviewOpen).toBe(true);
    f.provider.admin.observe(id, 'READY');
    expect((await f.reconcile(id)).status).toBe('READY');
    expect(f.decisions).toHaveLength(1);
    const funding = f.intents.get(id)!;
    const proof = await f.call(employee, 'getFoodPickupCode', { id });
    funding.status = 'REVERSED';
    await expect(f.call(staff, 'redeemFoodPickup', { id, code: proof.code, expectedVersion: proof.version }))
      .rejects.toMatchObject({ code: 'CONFLICT' });
    await f.service.consume(event('funding.reversed', e.subject, { ...e.data, extent: 'FULL', reversalId: 'refund1' }), food);
    await expect(f.call(employee, 'getFoodPickupCode', { id })).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it.each(['identity.grant.revoked', 'identity.employee.offboarded'])('isolates %s and preserves another buyer', async type => {
    const f = await fixture();
    const id = await f.order();
    const data = type === 'identity.grant.revoked' ? { grantId: employee.grantId } : { employmentId: 'employment' };
    await f.service.consume(event(type, data.grantId ?? 'employment', { ...data, principalId: employee.principal }), food);
    await expect(f.status(id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const other = await f.order(guest);
    expect((await f.status(other, guest)).status).toBe('AWAITING_FUNDING');
  });
});
