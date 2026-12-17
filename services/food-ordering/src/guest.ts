import { isDeepStrictEqual } from 'node:util';
import { authority, id, instant, type Authority } from '@rmz/contracts/core';
import type { Output } from '@rmz/contracts';
import { area, deny, read, scoped, type GuestOrigin, type Order, type Store } from './model.ts';

export interface GuestGrant {
  authority: Authority; kind: string; memberId: string; visitId: string; entitlementId: string;
  towerId: string; version: number; resourceId?: string;
  sessionActive: boolean; grantActive: boolean; grantStartsAtMs: number;
  grantEndsAtMs?: number; sessionExpiresAtMs: number;
  services?: readonly string[]; outletIds?: readonly string[];
  eligibilityVersion?: number; eligibilityExpiresAtMs?: number;
}

export interface OutstandingOrderRequest {
  tenant: string; campus: string; resource: string; id: string; memberId: string; guestId: string;
  entitlementId: string; kind: string; resourceId: string; checkedOutAt: string;
}
export interface GuestOrderRequest {
  authority: Authority; orderId: string; purpose?: 'STATUS' | 'PAYMENT';
}
export type VisitOrderRequest = Pick<OutstandingOrderRequest,
  'tenant' | 'campus' | 'resource' | 'memberId' | 'guestId' | 'entitlementId'> & { visitId: string };

export const outstandingPermission = 'food-ordering.resolveOutstanding';
export const quotePermission = 'food-ordering.lookupGuestOrder';
export const listVisitPermission = 'food-ordering.listVisitOrders';
type Grant = GuestGrant & { grantEndsAtMs: number };
type Funding = (a: Authority, o: Order) => Promise<Output<'getPaymentIntent'>>;

function match(owner: GuestOrigin, grant: Grant) {
  return owner.role === 'visitor' && owner.principal === grant.authority.principal &&
    owner.visitId === grant.visitId && owner.memberId === grant.memberId &&
    owner.entitlementId === grant.entitlementId && owner.towerId === grant.towerId;
}

export function guestAccess(store: Store, funding: Funding) {
  const { options, state } = store;
  async function grant(a: Authority, orderId?: string): Promise<Grant> {
    if (await read(() => options.isCurrent?.(structuredClone(a))) !== true) deny();
    const g = await read(() => options.visit?.(structuredClone(a), orderId));
    const now = store.time();
    if (!g || a.role !== 'visitor' || a.shiftId || !isDeepStrictEqual(g.authority, a) ||
        g.sessionActive !== true || g.grantActive !== true || !Number.isSafeInteger(g.version) || g.version < 1 ||
        ![g.visitId, g.memberId, g.entitlementId, g.towerId].every(v => id.safeParse(v).success) ||
        ![g.grantStartsAtMs, g.grantEndsAtMs, g.sessionExpiresAtMs].every(Number.isSafeInteger) ||
        g.grantEndsAtMs === undefined || !(g.grantStartsAtMs <= now && now < g.grantEndsAtMs && now < g.sessionExpiresAtMs)) deny();
    if (g.kind === 'ORDER') {
      if (!orderId || a.resource !== orderId || g.resourceId !== orderId) deny();
    } else if (g.kind !== 'VISIT' || g.resourceId !== undefined || a.resource !== g.memberId || !Array.isArray(g.services) ||
        !g.services.includes('FOOD') || !Number.isSafeInteger(g.eligibilityVersion) || !(g.eligibilityVersion! > 0) ||
        !Number.isSafeInteger(g.eligibilityExpiresAtMs) || !(g.eligibilityExpiresAtMs! > now) ||
        !Array.isArray(g.outletIds) || !g.outletIds.length || new Set(g.outletIds).size !== g.outletIds.length ||
        !g.outletIds.every(v => id.safeParse(v).success &&
          ![a.tenant, a.campus, 'identity-vault', 'bootstrap'].includes(v))) deny();
    return { ...g, grantEndsAtMs: g.grantEndsAtMs };
  }

  function route(a: Authority, g: Grant, outletId: string, payment = false) {
    if (g.kind !== 'VISIT' || !g.outletIds?.includes(outletId) ||
        payment && !g.services?.includes('FOOD_PAYMENT')) deny();
    const scope = { ...a, resource: outletId };
    const shop = store.outlet(scope);
    store.check(scope);
    const owner: GuestOrigin = {
      principal: a.principal, role: a.role, grantId: a.grantId, grantVersion: a.grantVersion,
      visitId: g.visitId, memberId: g.memberId, entitlementId: g.entitlementId, towerId: g.towerId,
      sessionId: a.sessionId, eligibilityVersion: g.eligibilityVersion!,
      startsAt: store.iso(g.grantStartsAtMs), expiresAt: store.iso(Math.min(g.grantEndsAtMs, g.eligibilityExpiresAtMs!)),
    };
    return { scope, shop, owner };
  }
  async function active(a: Authority, outletId: string, payment = false) {
    const selected = route(a, await grant(a), outletId, payment);
    state?.beforeCommit(async () => {
      const live = route(a, await grant(a), outletId, payment);
      if (!isDeepStrictEqual(live.owner, selected.owner)) deny();
    });
    return selected;
  }

  // IDs locate a candidate inside the authenticated tenant and campus. They never supply its binding.
  function locate(a: Authority, key: string, kind: 'order' | 'cart') {
    const candidates = [...store.carts.values()].filter(c =>
      (kind === 'order' ? c.orderId : c.quote.cartId) === key &&
      store.carts.get(scoped({ ...a, resource: c.quote.outletId }, c.quote.cartId)) === c &&
      c.owner.role === 'visitor' && c.owner.principal === a.principal && 'memberId' in c.owner);
    if (candidates.length !== 1) deny();
    return candidates[0];
  }
  async function original(a: Authority, key: string, kind: 'order' | 'cart', payment = false) {
    const cart = locate(a, key, kind);
    const selected = await active(a, cart.quote.outletId, payment);
    if (!isDeepStrictEqual(selected.owner, cart.owner)) deny();
    return { ...selected, cart };
  }

  async function live(a: Authority, o: Order, checkout: number) {
    const { summary: s, cart: { owner } } = o;
    if (!('memberId' in owner) || owner.role !== 'visitor' || s.fulfilment !== 'PICKUP' ||
        !o.obligationId || !o.fundedAt || s.reviewOpen || o.failures >= 5 ||
        !['POS_PENDING','ACCEPTED','PREPARING','READY'].includes(s.status) ||
        store.revoked.has(store.grantKey(a, owner))) return;
    const opened = Date.parse(s.createdAt);
    const bound = Date.parse(o.fundedAt);
    const deadline = s.status === 'READY' ? Date.parse(o.pickupExpiresAt ?? '') :
      s.status === 'POS_PENDING' ? o.reviewAt : Date.parse(owner.expiresAt);
    const end = Math.min(deadline ?? NaN, Date.parse(owner.expiresAt));
    if (!(Date.parse(owner.startsAt) <= opened && opened <= bound && bound <= checkout &&
      checkout <= store.time() && store.time() < end)) return;
    const proof = await funding(a, o);
    const funded = s.status === 'POS_PENDING' ? proof.status === 'CONFIRMED' :
      proof.status === 'COMMITTED' && o.acknowledged && o.decision?.decision === 'POS_ACCEPTED';
    if (!funded) return;
    if (store.time() >= end || s !== o.summary) return;
    state?.beforeCommit(async () => { if (store.time() >= end) deny(); });
    return store.iso(end);
  }

  async function own(a: Authority, orderId: string) {
    const g = await grant(a, orderId);
    const cart = locate(a, orderId, 'order');
    const scope = { ...a, resource: cart.quote.outletId };
    const o = store.find(scope, orderId);
    if (o.cart !== cart || !('memberId' in cart.owner) || !match(cart.owner, g)) deny();
    if (g.kind === 'VISIT') {
      const selected = await active(a, cart.quote.outletId);
      // Reauthentication can recover a settled order under the same live
      // visit grant. Never apply this to a pickup code, a replay or a payment.
      if (!isDeepStrictEqual(selected.owner, cart.owner)) {
        if (state?.permission !== 'food-ordering.getFoodOrder' ||
            options.allowGuestStatusRecovery?.(structuredClone(a), orderId) !== true ||
            !isDeepStrictEqual(selected.owner, { ...cart.owner, sessionId: a.sessionId }) ||
            o.summary.fulfilment !== 'PICKUP' || o.summary.reviewOpen || !o.obligationId ||
            !o.fundedAt || !o.acknowledged || o.decision?.decision !== 'POS_ACCEPTED' ||
            (await funding(scope, o)).status !== 'COMMITTED') deny();
      }
    } else {
      if (g.version !== o.summary.version || !await live(scope, o, g.grantStartsAtMs)) deny();
      state?.beforeCommit(async () => {
        const latest = await grant(a, orderId);
        if (latest.kind !== 'ORDER' || latest.version !== o.summary.version ||
            !('memberId' in cart.owner) || !match(cart.owner, latest)) deny();
      });
    }
    await store.current(a);
    return o;
  }

  async function worker(a: Authority, permission: string, role: string) {
    if (!state || state.permission !== permission) deny();
    return store.worker(a, permission, role);
  }

  // Candidate references only. Visitors must still obtain a fresh, expiring
  // proof for each order before issuing an outstanding entitlement.
  async function listVisitOrders(request: Readonly<VisitOrderRequest>, actor: Authority) {
    const r = structuredClone(request);
    const a = await worker(actor, listVisitPermission, 'visitors-and-parcels');
    if (r.tenant !== a.tenant || r.campus !== a.campus || r.resource !== a.resource ||
        ![r.visitId, r.memberId, r.entitlementId, r.guestId].every(v => id.safeParse(v).success)) deny();
    const matches = [...store.orders.values()].filter(o => {
      const { owner } = o.cart;
      const scope = { ...a, resource: o.summary.outletId };
      return 'memberId' in owner && owner.role === 'visitor' && owner.principal === r.guestId &&
        owner.towerId === a.resource && owner.visitId === r.visitId && owner.memberId === r.memberId &&
        owner.entitlementId === r.entitlementId && o.summary.fulfilment === 'PICKUP' &&
        store.orders.get(scoped(scope, o.summary.orderId)) === o;
    });
    await store.current(a);
    return { orderIds: matches.sort((x, y) => y.summary.createdAt.localeCompare(x.summary.createdAt) ||
      y.summary.orderId.localeCompare(x.summary.orderId)).map(o => o.summary.orderId) };
  }

  async function resolveOutstanding(request: Readonly<OutstandingOrderRequest>, actor: Authority) {
    const r = structuredClone(request);
    const a = await worker(actor, outstandingPermission, 'visitors-and-parcels');
    if (r.tenant !== a.tenant || r.campus !== a.campus || r.resource !== a.resource) deny();
    if (r.kind !== 'ORDER' || !instant.safeParse(r.checkedOutAt).success ||
        ![r.id,r.memberId,r.entitlementId,r.guestId,r.resourceId].every(v => id.safeParse(v).success)) return;
    const found = [...store.orders.values()].filter(o => o.summary.orderId === r.resourceId);
    if (found.length !== 1) return;
    const o = found[0];
    const { owner } = o.cart;
    const scope = { ...a, resource: o.summary.outletId };
    if (store.orders.get(scoped(scope, r.resourceId)) !== o ||
        !('memberId' in owner) || owner.role !== 'visitor' || owner.principal !== r.guestId ||
        owner.memberId !== r.memberId || owner.visitId !== r.id || owner.towerId !== a.resource ||
        owner.entitlementId !== r.entitlementId) return;
    const expiresAt = await live(scope, o, Date.parse(r.checkedOutAt));
    if (!expiresAt) return;
    await store.current(a);
    return {
      tenant: a.tenant, campus: a.campus, resource: owner.towerId, id: owner.visitId,
      guestId: owner.principal, memberId: owner.memberId, entitlementId: owner.entitlementId,
      kind: 'ORDER' as const, resourceId: o.summary.orderId, checkedOutAt: r.checkedOutAt,
      open: true as const, openedAt: o.summary.createdAt, expiresAt, version: o.summary.version,
    };
  }

  async function lookupGuestOrder(request: GuestOrderRequest, actor: Authority) {
    const { orderId, authority: user, purpose = 'PAYMENT' } = structuredClone(request);
    const a = await worker(actor, quotePermission, 'payments-and-finance');
    const guest = authority.safeParse(user);
    if (!guest.success || guest.data.role !== 'visitor' || a.tenant !== user.tenant ||
        a.campus !== user.campus || a.resource !== orderId || !['STATUS','PAYMENT'].includes(purpose)) deny();
    const { cart, scope, shop, owner } = await original(guest.data, orderId, 'order', true);
    const o = store.find(scope, orderId);
    if (o.cart !== cart || o.summary.fulfilment !== 'PICKUP') deny();
    if (purpose === 'PAYMENT') {
      if (!shop.open || shop.menu?.version !== cart.quote.menuVersion || o.obligationId ||
          o.summary.status !== 'AWAITING_FUNDING' || o.summary.reviewOpen ||
          !await read(() => options.eligible?.({ ...area(scope), orderId }, structuredClone(owner)))) deny();
      store.stock(scope, shop);
      const checkHold = () => { if (store.time() >= Date.parse(cart.quote.expiresAt)) deny(); };
      checkHold();
      state?.beforeCommit(async () => checkHold());
    }
    await store.current(a);
    const { memberId, visitId, entitlementId, towerId, principal: guestId } = owner;
    return { ...area(scope), memberId, visitId, entitlementId, towerId, guestId, orderId,
      grossPaise: o.summary.grossPaise, expiresAt: cart.quote.expiresAt, version: o.summary.version,
      status: o.summary.status, ...(o.obligationId && { obligationId: o.obligationId }) };
  }

  return { active, original, own, resolveOutstanding, lookupGuestOrder, listVisitOrders };
}
