import { randomUUID, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { pos } from '@rmz/connector-commerce';
import { authority, paise, type Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/food-ordering';
import { defineService, type DurableContext, type GatewayCall, type Handlers, type PersistenceOptions } from '@rmz/service-runtime';
import {
  area, checkVersion, conflict, createStore, deny, expired, invalid, read, role, scope, scoped, unavailable,
  type Order, type Options, type OrderRef,
} from './model.ts';
import { createWorkflow, drainPermission } from './workflow.ts';
import { postgresService } from './postgres.ts';
import { guestAccess } from './guest.ts';

export type { GuestGrant, GuestOrderRequest, OutstandingOrderRequest, VisitOrderRequest } from './guest.ts';

export type { Options, OrderRef, OutletConfig } from './model.ts';

export function createService(options: Options = {}, state?: DurableContext) {
  const store = createStore(options, state);
  const workflow = createWorkflow(store);
  const visitor = guestAccess(store, workflow.funding);
  async function buyer(a: Authority, outletId: string) {
    role(a, 'employee', 'visitor');
    if (a.role === 'visitor') return visitor.active(a, outletId);
    const { principal, grantId, grantVersion, role: name } = a;
    return { scope: a, shop: store.outlet(a, outletId), owner: { principal, grantId, grantVersion, role: name } };
  }
  async function own(a: Authority, orderId: string) {
    if (a.role === 'visitor') return visitor.own(a, orderId);
    role(a, 'employee');
    const o = store.find(a, orderId);
    if (o.cart.owner.principal !== a.principal || o.cart.owner.role !== a.role) deny();
    await store.current(a);
    store.sweep(a);
    return o;
  }
  async function original(a: Authority, resourceId: string, operation: string) {
    if (operation === 'quoteFoodCart') await visitor.original(a, resourceId, 'cart');
    else if (operation === 'placeFoodOrder') await visitor.original(a, resourceId, 'order');
    else deny();
  }
  async function verifyPickup(a: Authority, o: Order, outletActor = a) {
    if (o.summary.fulfilment !== 'PICKUP' || o.summary.status !== 'READY' || o.summary.reviewOpen) conflict();
    if ((await workflow.funding(outletActor, o)).status !== 'COMMITTED') conflict();
    await store.current(a);
  }
  const service = defineService(domain, {
    async listCampusOutlets({ cursor }, ctx) {
      const a = ctx.authority;
      role(a, 'employee', 'site-admin');
      const shops = (await store.listing(a)).map(grant => {
        const shop = store.outlet(grant);
        return { outletId: grant.resource, name: shop.name, open: shop.open, version: shop.menu?.version ?? 0 };
      });
      return store.page(ctx, shops, cursor);
    },
    async syncOutletMenu({ id, expectedVersion }, ctx) {
      const a = ctx.authority;
      role(a, 'food-ordering');
      const shop = store.outlet(a, id);
      checkVersion(shop.menu?.version ?? 0, expectedVersion);
      const reply = await read(() => shop.provider.menu({
        authority: a, correlationId: ctx.correlationId, operationId: ctx.operationId!,
      }, shop.route));
      if (!reply.ok) unavailable();
      const menu = pos.menu.output.safeParse(reply.value);
      if (!menu.success || !isDeepStrictEqual(menu.data.route, shop.route)) unavailable();
      await store.current(a);
      checkVersion(shop.menu?.version ?? 0, expectedVersion);
      const { version, asOf } = menu.data;
      const age = store.time() - Date.parse(asOf);
      if (age < 0 || age > store.policy.menuAgeMs || version <= expectedVersion) conflict();
      if (store.within(a).some(o => o.summary.status === 'POS_PENDING')) conflict();
      shop.menu = menu.data;
      store.sql?.menu(shop);
      store.reserve(ctx, id, version)();
      return { outletId: id, version, asOf };
    },
    async getOutletMenu({ id, cursor }, ctx) {
      const a = ctx.authority;
      const { shop, scope } = await buyer(a, id);
      const stock = store.stock(scope, shop);
      const { asOf, version } = shop.menu!;
      return { outletId: id, version, asOf, ...store.page({ ...ctx, authority: scope }, stock, cursor, version) };
    },
    getOutletStock({ id, cursor }, ctx) {
      const a = ctx.authority;
      role(a, 'outlet');
      const shop = store.outlet(a, id);
      const stock = store.stock(a, shop);
      const { asOf, version } = shop.menu!;
      return { outletId: id, version, asOf, ...store.page(ctx, stock, cursor, version) };
    },
    async quoteFoodCart({ id, expectedVersion, lines }, ctx) {
      const a = ctx.authority;
      const { owner, scope, shop } = await buyer(a, id);
      await store.current(a);
      const stock = store.stock(scope, shop);
      checkVersion(shop.menu!.version, expectedVersion);
      if (new Set(lines.map(l => l.sku)).size !== lines.length) invalid();
      let grossPaise = 0;
      const priced = lines.map(line => {
        const item = stock.find(s => s.sku === line.sku);
        if (!item || item.stock < line.quantity) conflict();
        grossPaise += item.pricePaise * line.quantity;
        return { ...line, pricePaise: item.pricePaise };
      });
      if (!paise.safeParse(grossPaise).success) invalid();
      const cartId = randomUUID();
      const quote = {
        cartId, outletId: id, menuVersion: expectedVersion, lines: priced, grossPaise,
        expiresAt: store.iso(store.time() + store.policy.holdMs), version: 1,
      };
      store.carts.set(scoped(scope, cartId), { owner, quote });
      store.sql?.quote({ owner, quote }, shop);
      store.reserve(ctx, cartId, 1)();
      return quote;
    },
    async placeFoodOrder({ cartId, expectedVersion, fulfilment }, ctx) {
      const a = ctx.authority;
      const { scope, owner, shop } = a.role === 'visitor'
        ? await visitor.original(a, cartId, 'cart') : await buyer(a, a.resource);
      const cart = store.carts.get(scoped(scope, cartId));
      if (!cart || cart.quote.outletId !== shop.route.outletId || !isDeepStrictEqual(cart.owner, owner)) deny();
      const { quote } = cart;
      checkVersion(quote.version, expectedVersion);
      const destinationId = fulfilment.mode === 'DESK' ? fulfilment.destinationId : undefined;
      if (destinationId && (a.role !== 'employee' || !await read(() => options.destinationAllowed?.(a, destinationId)))) deny();
      await store.current(a);
      // No awaits between validation and committing every reserved SKU plus the unique cart claim.
      if (cart.orderId) conflict();
      if (Date.parse(quote.expiresAt) <= store.time()) expired();
      const stock = store.stock(scope, shop);
      checkVersion(shop.menu!.version, quote.menuVersion);
      for (const line of quote.lines) {
        const item = stock.find(i => i.sku === line.sku);
        if (!item || item.stock < line.quantity || item.pricePaise !== line.pricePaise) conflict();
      }
      const orderId = randomUUID();
      const order: Order = {
        cart, destinationId, attempts: 0, failures: 0,
        summary: {
          orderId, outletId: shop.route.outletId, fulfilment: fulfilment.mode, status: 'AWAITING_FUNDING',
          reviewOpen: false, grossPaise: quote.grossPaise, createdAt: store.now(), version: 1,
        },
      };
      cart.orderId = orderId;
      store.orders.set(scoped(scope, orderId), order);
      store.sql?.place(order, shop);
      store.reserve(ctx, orderId, 1)();
      return order.summary;
    },
    async getFoodOrder({ id }, { authority: a }) {
      const o = await own(a, id);
      // Reuse committed transitions, including on orders placed before the
      // timeline was introduced. Exclude review notes, identities and commands.
      const status = domain.operations.placeFoodOrder.output.shape.status;
      const areaKey = scope({ ...area(a), outletId: o.summary.outletId });
      const timeline: { status: Order['summary']['status']; at: string }[] = [
        { status: 'AWAITING_FUNDING', at: o.summary.createdAt },
      ];
      for (const item of store.audit) {
        if (item.id !== id || scope(item.area) !== areaKey) continue;
        const change = status.safeParse(item.reason);
        if (change.success && timeline.at(-1)?.status !== change.data) {
          const completed = change.data === 'COLLECTED' || change.data === 'DELIVERED';
          timeline.push({ status: change.data, at: completed ? o.completedAt ?? item.at : item.at });
        }
      }
      return { ...o.summary, lines: o.cart.quote.lines, timeline };
    },
    async listMyFoodOrders({ cursor }, ctx) {
      const a = ctx.authority;
      role(a, 'employee');
      const orders = (await store.listing(a)).flatMap(grant => {
        store.sweep(grant);
        return store.within(grant).filter(o => o.cart.owner.principal === a.principal &&
          o.cart.owner.role === a.role).map(o => o.summary);
      });
      return store.page(ctx, orders.sort((x, y) => y.createdAt.localeCompare(x.createdAt)), cursor);
    },
    listOutletOrders({ id, cursor }, ctx) {
      const a = ctx.authority;
      role(a, 'outlet');
      store.outlet(a, id);
      store.sweep(a);
      return store.page(ctx, store.within(a).map(o => o.summary).reverse(), cursor);
    },
    async getFoodPickupCode({ id }, { authority: a }) {
      role(a, 'employee', 'visitor');
      if (a.role === 'visitor' && options.allowGuestPickup?.(structuredClone(a), id) !== true) deny();
      const o = await own(a, id);
      // A post-checkout ORDER grant permits status only. An active VISIT must
      // still match the exact guest, grant, outlet and original payment scope.
      const outletActor = a.role === 'visitor' ? (await visitor.original(a, id, 'order', true)).scope : a;
      await verifyPickup(a, o, outletActor);
      return { orderId: id, outletId: outletActor.resource, code: store.code(outletActor, o),
        expiresAt: o.pickupExpiresAt, version: o.summary.version };
    },
    async redeemFoodPickup({ id, expectedVersion, code }, ctx) {
      const a = ctx.authority;
      role(a, 'outlet');
      const o = store.find(a, id);
      checkVersion(o.summary.version, expectedVersion);
      await verifyPickup(a, o);
      checkVersion(o.summary.version, expectedVersion);
      if (o.busy) conflict();
      if (!timingSafeEqual(Buffer.from(code), Buffer.from(store.code(a, o)))) {
        o.failures++;
        store.note(a, id, 'INVALID_CODE');
        deny();
      }
      o.collectionOperationId = ctx.operationId;
      o.completedAt = store.now();
      store.move(a, o, 'COLLECTED');
      const version = o.summary.version;
      store.reserve(ctx, id, version)();
      return { orderId: id, status: 'COLLECTED', collectedAt: o.completedAt, version };
    },
    reconcileFoodOrder({ id, expectedVersion }, ctx) { return workflow.reconcile(ctx, id, expectedVersion); },
    getFoodOperation({ id }, ctx) { return store.status(ctx.authority, id, original); },
  } satisfies Handlers<typeof domain>);

  return {
    // Server-only quote for an authenticated employee. A public receipt cannot
    // carry the original cart expiry or authorise a payment on its own.
    async paymentSource(a: Authority, id: string) {
      role(a, 'employee');
      if (!a.permissions.includes(domain.operations.getFoodOrder.permission)) deny();
      const o = await own(a, id);
      const { quote, owner } = o.cart;
      if (owner.grantId !== a.grantId || owner.grantVersion !== a.grantVersion) deny();
      const { orderId, outletId, fulfilment, grossPaise, status, reviewOpen } = o.summary;
      return { orderId, outletId, grossPaise, fulfilment, expiresAt: quote.expiresAt,
        outstandingOnly: status !== 'AWAITING_FUNDING' || reviewOpen || !!o.obligationId ||
          store.time() >= Date.parse(quote.expiresAt) };
    },
    async checkReplay(a: Authority, operation: string, value: unknown) {
      await store.current(a);
      if (a.role === 'visitor') {
        const resourceId = operation === 'quoteFoodCart'
          ? domain.operations.quoteFoodCart.output.parse(value).cartId
          : domain.operations.placeFoodOrder.output.parse(value).orderId;
        return original(a, resourceId, operation);
      }
      store.outlet(a);
      if (a.role === 'outlet' && !a.shiftId) deny();
    },
    async dispatch(call: GatewayCall) {
      // The runtime may satisfy a replay without invoking the handler. Revalidate first.
      const parsed = authority.safeParse(call?.authority);
      if (parsed.success) {
        const a = parsed.data;
        if (a.tenant !== call.tenant || a.campus !== call.campus) deny();
        await store.current(a);
        if (!state && a.role === 'visitor' && call.operation === 'quoteFoodCart') {
          const input = domain.operations.quoteFoodCart.input.safeParse(call.input);
          if (input.success) await visitor.active(a, input.data.id);
        }
        if (!state && a.role === 'visitor' && call.operation === 'placeFoodOrder') {
          const input = domain.operations.placeFoodOrder.input.safeParse(call.input);
          if (input.success) await visitor.original(a, input.data.cartId, 'cart');
        }
      }
      return service.dispatch(call);
    },
    resolveOutstanding: visitor.resolveOutstanding,
    listVisitOrders: visitor.listVisitOrders,
    lookupGuestOrder: visitor.lookupGuestOrder,
    // A simulated counter has a fixed allocation. Reconfirm the same menu on
    // restart without replacing depleted stock, quote versions or held units.
    async revalidateMenu(actor: Authority) {
      const permission = domain.operations.syncOutletMenu.permission;
      if (state?.permission !== permission || !actor.permissions.includes('food-ordering.menu') ||
          !actor.permissions.includes(drainPermission)) deny();
      const a = await store.worker(actor, permission);
      const shop = store.outlet(a);
      const current = shop.menu;
      if (!current || shop.route.environment !== 'SIMULATION') deny();
      store.sweep(a);
      const elapsed = store.time() - Date.parse(current.asOf);
      if (elapsed < 0) unavailable();
      if (elapsed < store.policy.menuAgeMs / 2) return;
      const reply = await read(() => shop.provider.menu({
        authority: a, correlationId: randomUUID(), operationId: randomUUID(),
      }, shop.route));
      if (!reply.ok) unavailable();
      const menu = pos.menu.output.safeParse(reply.value);
      if (!menu.success || !isDeepStrictEqual(menu.data.route, shop.route)) unavailable();
      await store.current(a);
      const { version, asOf, items } = menu.data;
      const age = store.time() - Date.parse(asOf);
      if (version !== current.version || age < 0 || age > store.policy.menuAgeMs ||
          Date.parse(asOf) <= Date.parse(current.asOf) || current.items.length !== items.length ||
          !current.items.every(saved => items.some(row => row.sku === saved.sku && row.name === saved.name &&
            row.pricePaise === saved.pricePaise && row.stock >= saved.stock))) conflict();
      store.sql!.refresh(shop, asOf);
      current.asOf = asOf;
    },
    consume: workflow.consume,
    claim: workflow.claim,
    finish: workflow.finish,
    async pending(actor: Authority) {
      const a = await store.worker(actor, 'food-ordering.drainEffects');
      store.sweep(a);
      return store.within(a).filter(o => o.effect || o.summary.reviewOpen ||
        ['POS_PENDING','ACCEPTED','PREPARING'].includes(o.summary.status)).map(o => ({
        orderId: o.summary.orderId, version: o.summary.version, action: o.summary.reviewOpen ? 'REVIEW' :
          o.effect && !o.effect.claimed ? 'DRAIN' : 'LOOKUP',
      }));
    },
    async outbox(actor: Authority) {
      const a = await store.worker(actor, 'food-ordering.publishReadiness', 'outbox-publisher');
      return structuredClone(store.outbox.filter(e => e.tenantid === a.tenant && e.campusid === a.campus && e.data.outletId === a.resource));
    },
    async readAudit(actor: Authority) {
      const a = await store.worker(actor, 'food-ordering.readFoodAudit');
      return structuredClone(store.audit.filter(e => scope(e.area) === scope(area(a))));
    },
    async guestPickup(orderId: string, actor: Authority) {
      const a = await store.worker(actor, 'food-ordering.resolveGuestPickup', 'notifications');
      const o = store.find(a, orderId);
      if (o.cart.owner.role !== 'visitor' ||
        !await read(() => options.eligible?.({ ...area(a), orderId }, structuredClone(o.cart.owner)))) deny();
      await verifyPickup(a, o);
      return { orderId, code: store.code(a, o), expiresAt: o.pickupExpiresAt! };
    },
    async loadOrder(query: OrderRef & { version: number }, actor: Authority) {
      const a = await store.worker(actor, 'food-ordering.loadOrder', 'delivery-worker');
      if (scope(query) !== scope(area(a))) deny();
      const o = store.find(a, query.orderId);
      if (!o.destinationId || o.summary.status !== 'READY' || o.summary.reviewOpen || !o.acknowledged) return null;
      const f = await workflow.funding(a, o);
      await store.current(a);
      if (o.summary.version !== query.version || f.status !== 'COMMITTED' || o.summary.reviewOpen) return null;
      return { ...area(a), orderId: query.orderId, version: o.summary.version, customerId: o.cart.owner.principal,
        destinationId: o.destinationId, fulfilment: o.summary.fulfilment, status: o.summary.status, funded: true };
    },
  };
}

export function createPostgresService(options: Options, persistence: PersistenceOptions) {
  return postgresService(options, persistence, createService);
}
