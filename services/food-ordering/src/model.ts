import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Input, Output } from '@rmz/contracts';
import { authority, envelope, instant, version, type Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/food-ordering';
import { ServiceError, type Context, type DurableContext } from '@rmz/service-runtime';
import type { OutletPosProvider } from '@rmz/connector-commerce';
import { relational } from './relational.ts';
import type { GuestGrant } from './guest.ts';

type Maybe<T> = T | Promise<T>;
type Route = Parameters<OutletPosProvider['menu']>[1];
type Success<K extends 'menu' | 'capabilities' | 'submit'> =
  Extract<Awaited<ReturnType<OutletPosProvider[K]>>, { ok: true }>['value'];
export type Policy = Success<'capabilities'>;
export type Ticket = Success<'submit'>;
export type Area = { tenant: string; campus: string; outletId: string };
type Buyer = Pick<Authority, 'principal' | 'grantId' | 'grantVersion' | 'role'>;
export type GuestOrigin = Buyer & Pick<GuestGrant, 'memberId' | 'visitId' | 'towerId' | 'entitlementId'> &
  { startsAt: string; expiresAt: string; sessionId: string; eligibilityVersion: number };
export type Origin = GuestOrigin | Buyer;
export type OrderRef = Area & { orderId: string };
export type OutletConfig = { name: string; route: Route; open: boolean; provider: OutletPosProvider };
export type Outlet = OutletConfig & { menu?: Success<'menu'> };
export type Cart = {
  owner: Origin; quote: Output<'quoteFoodCart'>; orderId?: string;
};
export type Effect = {
  kind: 'POS' | 'DECISION'; operationId: string; correlationId: string; claimed: boolean;
};
export type Order = {
  cart: Cart; summary: Output<'placeFoodOrder'>; destinationId?: string;
  obligationId?: string; fundedAt?: string; posOrderId?: string; attempts: number; policy?: Policy; reviewAt?: number;
  pickupExpiresAt?: string; failures: number; deliveryId?: string;
  collectionOperationId?: string; completedAt?: string; effect?: Effect;
  pendingReady?: { correlationId: string; causationId: string };
  decision?: Input<'recordFundingDecision'>; acknowledged?: boolean; busy?: boolean;
};
export interface Options {
  outlets?: readonly OutletConfig[];
  clock?: () => string;
  policy?: { holdMs: number; pickupMs: number; menuAgeMs: number };
  isCurrent?: (actor: Authority) => Maybe<boolean>;
  /** Resolve any campus-scoped listing against current, explicit outlet grants. */
  allowedOutlets?: (actor: Authority) => Maybe<string[]>;
  /** Current visitor projection from Identity, including the exact authorised outlet set. */
  visit?: (actor: Authority, orderId?: string) => Maybe<GuestGrant | null>;
  /** Optional channel for an active guest to display their own funded pickup proof. */
  allowGuestPickup?: (actor: Authority, orderId: string) => boolean;
  allowGuestStatusRecovery?: (actor: Authority, orderId: string) => boolean;
  destinationAllowed?: (actor: Authority, destinationId: string) => Maybe<boolean>;
  eligible?: (ref: OrderRef, origin: Origin, destinationId?: string) => Maybe<boolean>;
  getFunding?: (ref: OrderRef) => Maybe<Output<'getPaymentIntent'> | null>;
  recordFundingDecision?: (ref: OrderRef, input: Input<'recordFundingDecision'>) => Maybe<Output<'getPaymentIntent'>>;
  verifyDelivery?: (ref: OrderRef, deliveryId: string, completedAt: string) => Maybe<boolean>;
  offboardedGrants?: (area: Area, principal: string, employmentId: string) => Maybe<string[]>;
  canReconcile?: (actor: Authority, orderId: string, operationId: string) => Maybe<boolean>;
}

export const key = (...parts: (number | string)[]) => JSON.stringify(parts);
export function deny(): never { throw new ServiceError('FORBIDDEN'); }
export function invalid(): never { throw new ServiceError('INVALID_INPUT'); }
export function conflict(): never { throw new ServiceError('CONFLICT'); }
export function unavailable(): never { throw new ServiceError('UNAVAILABLE'); }
export function expired(): never { throw new ServiceError('EXPIRED'); }
export function checkVersion(actual: number, expected: number) {
  if (actual !== expected) throw new ServiceError('VERSION_CONFLICT');
}
export function role(a: Authority, ...allowed: string[]) {
  if (!allowed.includes(a.role) || (a.role === 'outlet' && !a.shiftId)) deny();
}
export function area(a: Authority): Area {
  return { tenant: a.tenant, campus: a.campus, outletId: a.resource };
}
export function scope(s: Area) { return key(s.tenant, s.campus, s.outletId); }
export function scoped(a: Authority, id: string) { return key(scope(area(a)), id); }
export async function read<T>(fn: () => Maybe<T> | undefined): Promise<T> {
  try {
    const result = await fn();
    return result === undefined ? unavailable() : result;
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    return unavailable();
  }
}
const event = envelope.extend({ data: domain.emits['order.ready'] });
type Receipt = {
  principal: string; grantId: string; role: string; operation: string;
  result: Output<'getFoodOperation'>;
};

export function createStore(options: Options, state?: DurableContext) {
  const outlets = new Map<string, Outlet>();
  const sql = state && relational(state);
  const menus = state?.map<string, Success<'menu'>>('foodMenus');
  for (const config of options.outlets ?? []) {
    const { tenantId, campusId, outletId } = config.route;
    if (state && (state.actor.tenant !== tenantId || state.actor.campus !== campusId)) continue;
    const k = key(tenantId, campusId, outletId);
    if (outlets.has(k) || !config.name.length || config.name.length > 160) invalid();
    const menu = menus?.get(k);
    if (menu && !isDeepStrictEqual(menu.route, config.route)) unavailable();
    outlets.set(k, { ...config, route: structuredClone(config.route), menu });
  }
  const policy = options.policy ?? { holdMs: 300000, pickupMs: 900000, menuAgeMs: 300000 };
  if (Object.values(policy).some(n => !Number.isSafeInteger(n) || n <= 0)) invalid();
  const secret = state?.secret('food-pickup-v1') ?? randomBytes(32);
  const now = () => instant.parse(options.clock?.() ?? new Date().toISOString());
  const time = () => Date.parse(now());
  const iso = (ms: number) => new Date(ms).toISOString();
  const carts = state?.map<string, Cart>('foodCarts') ?? new Map<string, Cart>();
  type SavedOrder = Omit<Order,'cart'|'busy'> & { cartId: string };
  const saved = state?.map<string, SavedOrder>('foodOrders');
  const orders = new Map<string, Order>();
  if (state && saved) {
    for (const [k, { cartId, ...record }] of saved) {
      const { orderId, outletId } = record.summary;
      const outletKey = key(state.actor.tenant, state.actor.campus, outletId);
      const cart = carts.get(key(outletKey, cartId));
      if (!cart || k !== key(outletKey, orderId) || cart.orderId !== orderId ||
          cart.quote.outletId !== outletId || cart.quote.grossPaise !== record.summary.grossPaise) unavailable();
      orders.set(k, { ...record, cart });
    }
    state.beforeCommit(async () => {
      for (const [k, o] of orders) {
        const { cart, busy, ...record } = o;
        if (busy) unavailable();
        saved.set(k, { ...record, cartId: cart.quote.cartId });
      }
      for (const [k, shop] of outlets) if (shop.menu) menus!.set(k, shop.menu);
      await sql!.flush();
    });
  }
  const receipts = state?.map<string, Receipt[]>('foodReceipts') ?? new Map<string, Receipt[]>();
  const outbox = state?.list<ReturnType<typeof event.parse>>('foodReady') ?? [];
  const revoked = state?.set<string>('foodRevoked') ?? new Set<string>();
  type Audit = { area: Area; id: string; actor: string; reason: string; at: string };
  const audit: Audit[] = state?.list<Audit>('foodAudit') ?? [];
  const grantKey = (a: Authority, origin: Buyer) => key(scope(area(a)), origin.principal, origin.grantId);
  function check(a: Authority) {
    if (revoked.has(grantKey(a, a))) deny();
  }
  async function current(a: Authority) {
    if (state && !isDeepStrictEqual(state.actor, a)) deny();
    if (!await read(() => options.isCurrent?.(structuredClone(a)))) deny();
    check(a);
  }
  async function worker(actor: Authority, permission: string, kind: string = domain.name) {
    const parsed = authority.safeParse(actor);
    if (!parsed.success || parsed.data.role !== kind || !parsed.data.permissions.includes(permission)) deny();
    await current(parsed.data);
    return parsed.data;
  }
  function outlet(a: Authority, id = a.resource) {
    if (a.resource !== id) deny();
    return outlets.get(scope(area(a))) ?? deny();
  }
  async function listing(a: Authority) {
    if (a.resource !== a.campus) return [a];
    const permitted = await read(() => options.allowedOutlets?.(structuredClone(a)));
    await current(a);
    return [...new Set(permitted)].sort().map(resource => ({ ...a, resource }));
  }
  function find(a: Authority, orderId: string) {
    return orders.get(scoped(a, orderId)) ?? deny();
  }
  function within(a: Authority) {
    return [...orders.values()].filter(o => orders.get(scoped(a, o.summary.orderId)) === o);
  }
  function note(a: Authority, id: string, reason: string) {
    audit.push({ area: area(a), actor: a.principal, id, reason, at: now() });
  }
  function move(a: Authority, order: Order, status: Order['summary']['status'], reviewOpen = false) {
    const prior = order.summary.status;
    order.summary = { ...order.summary, status, reviewOpen, version: order.summary.version + 1 };
    if (status !== 'READY') order.pickupExpiresAt = undefined;
    sql?.move(order, prior);
    note(a, order.summary.orderId, reviewOpen ? 'REVIEW' : status);
  }
  function sweep(a: Authority) {
    // User reads never change another buyer's durable order. The outlet worker releases expired stock.
    if (state && a.role !== 'food-ordering') return;
    for (const o of within(a)) {
      if (o.summary.status === 'AWAITING_FUNDING' && Date.parse(o.cart.quote.expiresAt) <= time()) {
        move(a, o, 'EXPIRED');
      }
    }
  }
  function stock(a: Authority, shop: Outlet) {
    if (!shop.menu || !shop.open) unavailable();
    const age = time() - Date.parse(shop.menu.asOf);
    if (!Number.isFinite(age) || age < 0 || age > policy.menuAgeMs) unavailable();
    sweep(a);
    const held = new Map<string, number>();
    for (const o of within(a)) {
      if (!['AWAITING_FUNDING', 'POS_PENDING'].includes(o.summary.status)) continue;
      for (const l of o.cart.quote.lines) held.set(l.sku, (held.get(l.sku) ?? 0) + l.quantity);
    }
    return shop.menu.items.map(i => ({ ...i, stock: Math.max(0, i.stock - (held.get(i.sku) ?? 0)) }));
  }
  function reserve(ctx: Context, resourceId: string, version: number) {
    const { operation, authority: a } = ctx;
    const operationId = ctx.operationId!;
    const result: Receipt['result'] = { operationId, resourceId, version, outcome: 'PENDING' };
    const k = scoped(a, operationId);
    const list = receipts.get(k) ?? [];
    list.push({ operation, principal: a.principal, grantId: a.grantId, role: a.role, result });
    receipts.set(k, list);
    return (v = version, outcome: Receipt['result']['outcome'] = 'COMMITTED') => {
      result.version = v;
      result.outcome = outcome;
      note(a, resourceId, operation);
    };
  }
  async function status(a: Authority, operationId: string,
    original: (a: Authority, resourceId: string, operation: string) => Promise<void>) {
    role(a, 'employee', 'visitor', 'outlet', 'food-ordering');
    const list = receipts.get(scoped(a, operationId)) ?? [];
    const mine = list.filter(r => r.principal === a.principal && r.grantId === a.grantId && r.role === a.role);
    if (mine.length === 1) {
      if (a.role === 'visitor') await original(a, mine[0].result.resourceId, mine[0].operation);
      return mine[0].result;
    }
    const pickups = list.filter(r => r.operation === 'redeemFoodPickup');
    if (pickups.length === 1 && a.role === 'outlet'
        && await read(() => options.canReconcile?.(a, pickups[0].result.resourceId, operationId))) {
      await current(a);
      note(a, pickups[0].result.resourceId, 'HANDOVER_LOOKUP');
      return pickups[0].result;
    }
    throw new ServiceError('NOT_FOUND');
  }
  function code(a: Authority, order: Order) {
    if (order.summary.status !== 'READY' || !order.pickupExpiresAt || order.summary.reviewOpen) conflict();
    if (Date.parse(order.pickupExpiresAt) <= time()) expired();
    if (order.failures >= 5) throw new ServiceError('RATE_LIMITED');
    const hmac = createHmac('sha256', secret).update(key(scoped(a, order.summary.orderId), order.pickupExpiresAt));
    return (hmac.digest().readUIntBE(0, 6) % 1000000).toString().padStart(6, '0');
  }
  function ready(a: Authority, o: Order, correlationId: string, causationId: string) {
    const { orderId, outletId, fulfilment } = o.summary;
    const record = event.parse({
      specversion: '1.0', id: randomUUID(), source: '/services/' + domain.name, type: 'order.ready',
      subject: orderId, time: now(), datacontenttype: 'application/json', tenantid: a.tenant, campusid: a.campus,
      entityversion: o.summary.version + 1, correlationid: correlationId, causationid: causationId,
      schemaversion: version, data: { orderId, outletId, fulfilment },
    });
    if (fulfilment === 'PICKUP') o.pickupExpiresAt = iso(time() + policy.pickupMs);
    move(a, o, 'READY');
    outbox.push(record);
    state?.publish(record, orderId);
  }
  function page<T>(ctx: Context, rows: T[], cursor?: string, revision = 0) {
    const a = ctx.authority;
    const snapshot = createHmac('sha256', secret).update(JSON.stringify(rows)).digest('hex');
    const token = (i: number) => createHmac('sha256', secret)
      .update(key(scope(area(a)), a.principal, a.grantId, a.grantVersion, a.role, a.shiftId ?? '', ctx.operation, revision, snapshot, i))
      .digest('hex');
    let start = 0;
    if (cursor) {
      for (start = 100; start < rows.length && token(start) !== cursor; start += 100) { /* bounded by row count */ }
      if (start >= rows.length) invalid();
    }
    const end = start + 100;
    return { items: rows.slice(start, end), ...(end < rows.length ? { nextCursor: token(end) } : {}) };
  }
  return {
    options, state, sql, policy, carts, orders, outbox, audit, revoked, grantKey, now, time, iso, check, current,
    worker, outlet, listing, find, within, note, move, sweep, stock, reserve, status, code, ready, page,
  };
}
export type Store = ReturnType<typeof createStore>;
