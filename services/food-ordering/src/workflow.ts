import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { pos, type OutletPosProvider } from '@rmz/connector-commerce';
import type { Input } from '@rmz/contracts';
import { envelope, type Authority } from '@rmz/contracts/core';
import { domain as payments } from '@rmz/contracts/payments-and-finance';
import { domain as delivery } from '@rmz/contracts/runner-delivery';
import { domain as identity } from '@rmz/contracts/identity-and-tenancy';
import { ServiceError, type Context } from '@rmz/service-runtime';
import {
  area, checkVersion, conflict, deny, invalid, key, read, role, scoped, unavailable,
  type Order, type Store, type Ticket,
} from './model.ts';

type Action = Pick<Context, 'authority' | 'correlationId'>;
export type Claim = { operationId: string; correlationId: string } & (
  | { kind: 'POS'; input: Parameters<OutletPosProvider['submit']>[1]; fundingVersion: number }
  | { kind: 'DECISION'; input: Input<'recordFundingDecision'> }
);
export const drainPermission = 'food-ordering.drainEffects';
const ref = (a: Authority, o: Order) => ({ ...area(a), orderId: o.summary.orderId });
const connector = ({ authority, correlationId }: Action) => ({ authority, correlationId, operationId: randomUUID() });
function parseEvent(raw: unknown) {
  const parsed = envelope.safeParse(raw);
  if (!parsed.success) invalid();
  const event = parsed.data;
  const type = event.type;
  if (type === 'funding.confirmed' || type === 'funding.reversed') {
    if (event.source !== '/services/' + payments.name) deny();
    const data = payments.emits[type].safeParse(event.data);
    if (!data.success || data.data.obligationId !== event.subject || data.data.sourceType !== 'FOOD') invalid();
    return { ...event, type, data: data.data } as const;
  }
  if (type === 'delivery.completed') {
    if (event.source !== '/services/' + delivery.name) deny();
    const data = delivery.emits[type].safeParse(event.data);
    if (!data.success || data.data.deliveryId !== event.subject) invalid();
    return { ...event, type, data: data.data } as const;
  }
  if (type !== 'identity.grant.revoked' && type !== 'identity.employee.offboarded') invalid();
  if (event.source !== '/services/' + identity.name) deny();
  const data = identity.emits[type].safeParse(event.data);
  if (!data.success || ('grantId' in data.data ? data.data.grantId : data.data.employmentId) !== event.subject) invalid();
  return { ...event, type, data: data.data } as const;
}

export function createWorkflow(store: Store) {
  const { options } = store;
  const processed = new Map<string, { digest: string; outcome: Promise<void> }>();
  const applied = store.state?.map<string, string>('foodInbox');
  const tickets = store.state?.map<string, string>('foodTickets') ?? new Map<string, string>();
  const obligations = store.state?.map<string, string>('foodObligations') ?? new Map<string, string>();
  const deliveries = store.state?.map<string, string>('foodDeliveries') ?? new Map<string, string>();
  function review(a: Authority, o: Order) {
    if (!o.summary.reviewOpen) store.move(a, o, o.summary.status, true);
  }
  async function locked<T>(o: Order, work: () => Promise<T>) {
    if (o.busy) conflict();
    o.busy = true;
    try { return await work(); } finally { o.busy = false; }
  }
  async function funding(a: Authority, o: Order, obligationId = o.obligationId) {
    const result = await read(() => options.getFunding?.(ref(a, o)));
    const parsed = payments.operations.getPaymentIntent.output.safeParse(result);
    if (!parsed.success) unavailable();
    const f = parsed.data;
    if (f.sourceType !== 'FOOD' || f.sourceId !== o.summary.orderId || f.obligationId !== obligationId
        || f.grossPaise !== o.summary.grossPaise || f.discountPaise + f.benefitPaise + f.cashDuePaise !== f.grossPaise) conflict();
    return f;
  }
  async function eligible(a: Authority, o: Order) {
    const buyer = o.cart.owner;
    const ok = await read(() => options.eligible?.(ref(a, o), structuredClone(buyer), o.destinationId));
    await store.current(a);
    return ok && !store.revoked.has(store.grantKey(a, buyer));
  }
  async function decide(a: Authority, o: Order, version: number, decision: 'POS_ACCEPTED' | 'POS_REJECTED' | 'EXPIRED' | 'CANCELLED') {
    if (o.decision) return;
    o.decision = { id: o.obligationId!, expectedVersion: version, decisionId: o.summary.orderId, decision };
    if (store.state) {
      o.effect = { kind: 'DECISION', operationId: randomUUID(), correlationId: randomUUID(), claimed: false };
      return;
    }
    // Reserve one outcome before I/O. A lost reply is recovered by looking up the same obligation.
    try {
      const d = payments.operations.recordFundingDecision.output.parse(
        await read(() => options.recordFundingDecision?.(ref(a, o), { ...o.decision! })),
      );
      if (d.sourceType !== 'FOOD' || d.sourceId !== o.summary.orderId || d.obligationId !== o.obligationId
        || !(decision === 'POS_ACCEPTED' ? d.status === 'COMMITTED' :
          ['REVERSING', 'REVERSED', 'EXPIRED', 'REJECTED'].includes(d.status))) conflict();
      o.acknowledged = true;
    } catch { review(a, o); }
  }
  function submission(a: Authority, o: Order) {
    const { route } = store.outlet(a);
    const { lines, menuVersion, grossPaise } = o.cart.quote;
    return pos.submit.input.parse({
      orderId: o.summary.orderId, posReference: o.summary.orderId, route, obligationId: o.obligationId!,
      menuVersion, lines, grossPaise, currency: 'INR', funding: 'CONFIRMED',
      fulfilment: o.summary.fulfilment, channel: o.cart.owner.role === 'visitor' ? 'VISITOR_WEB' : 'EMPLOYEE',
    });
  }
  async function submit(ctx: Action, o: Order) {
    const a = ctx.authority;
    const shop = store.outlet(a);
    o.attempts++;
    if (store.state) {
      o.effect = { kind: 'POS', operationId: randomUUID(), correlationId: ctx.correlationId, claimed: false };
      store.sql!.dispatch(o, shop);
      return;
    }
    try {
      const reply = await shop.provider.submit(connector(ctx), submission(a, o));
      if (reply.ok) return pos.submit.output.parse(reply.value);
    } catch { /* A failed response cannot distinguish acceptance from non-receipt. */ }
    return undefined;
  }
  async function observe(ctx: Action, o: Order, result: Ticket | undefined, fundingVersion: number) {
    const { authority: a } = ctx;
    const { orderId, status } = o.summary;
    const shop = store.outlet(a);
    if (o.effect?.kind === 'POS' && !o.effect.claimed) return;
    if (o.summary.reviewOpen || store.revoked.has(store.grantKey(a, o.cart.owner))) return review(a, o);
    if (!result || result.status === 'UNKNOWN') {
      if (o.policy!.lookup === 'UNAVAILABLE' || store.time() >= o.reviewAt!) review(a, o);
      return;
    }
    if (!isDeepStrictEqual(result.route, shop.route) || result.orderId !== orderId || result.posReference !== orderId
      || (o.posOrderId && result.posOrderId !== o.posOrderId)) return review(a, o);
    if (result.posOrderId) {
      const k = scoped(a, result.posOrderId);
      if (tickets.has(k) && tickets.get(k) !== orderId) return review(a, o);
      tickets.set(k, orderId);
      o.posOrderId = result.posOrderId;
    }
    if (result.status === 'REJECTED' || result.status === 'CANCELLED') {
      if (status !== 'POS_PENDING') return review(a, o);
      store.move(a, o, 'REJECTED');
      return decide(a, o, fundingVersion, 'POS_REJECTED');
    }
    if (result.status === 'PICKED_UP') return review(a, o);
    if (status === 'POS_PENDING') {
      for (const line of o.cart.quote.lines) {
        const item = shop.menu!.items.find(i => i.sku === line.sku);
        if (item) item.stock = Math.max(0, item.stock - line.quantity);
      }
      store.move(a, o, 'ACCEPTED');
      await decide(a, o, fundingVersion, 'POS_ACCEPTED');
      if (store.state && result.status === 'READY') {
        o.pendingReady = { correlationId: ctx.correlationId, causationId: result.eventId };
      }
      if (!o.acknowledged) return;
    }
    if (result.status === 'PREPARING' && o.summary.status === 'ACCEPTED') store.move(a, o, 'PREPARING');
    if (result.status === 'READY') {
      await store.current(a);
      if (!o.acknowledged || o.summary.reviewOpen || store.revoked.has(store.grantKey(a, o.cart.owner))) return review(a, o);
      store.ready(a, o, ctx.correlationId, result.eventId);
    }
  }
  async function confirm(ctx: Action, o: Order, obligationId: string, version: number) {
    const a = ctx.authority;
    if (o.obligationId) {
      if (o.obligationId !== obligationId) conflict();
      return;
    }
    let f = await funding(a, o, obligationId);
    if (f.version < version || f.status !== 'CONFIRMED') conflict();
    const k = key(a.tenant, a.campus, obligationId);
    if (obligations.has(k) && obligations.get(k) !== o.summary.orderId) conflict();
    const shop = store.outlet(a);
    store.sweep(a);
    if (o.summary.status === 'AWAITING_FUNDING') {
      const caps = await read(() => shop.provider.capabilities(connector(ctx), shop.route));
      if (!caps.ok) unavailable();
      o.policy = pos.capabilities.output.parse(caps.value);
      const reply = await read(() => shop.provider.menu(connector(ctx), shop.route));
      if (!reply.ok) unavailable();
      const menu = pos.menu.output.safeParse(reply.value);
      if (!menu.success || !isDeepStrictEqual(menu.data.route, shop.route)) unavailable();
      const fresh = menu.data;
      const validLines = o.cart.quote.lines.every(line => fresh.items.some(item =>
        item.sku === line.sku && item.pricePaise === line.pricePaise && item.stock >= line.quantity));
      f = await funding(a, o, obligationId);
      if (f.status !== 'CONFIRMED' || f.version < version) conflict();
      const ok = await eligible(a, o);
      store.sweep(a);
      const age = store.time() - Date.parse(fresh.asOf);
      if (o.summary.status === 'AWAITING_FUNDING' && (!ok || !shop.open || !validLines ||
          shop.menu?.version !== o.cart.quote.menuVersion || fresh.version !== o.cart.quote.menuVersion ||
          age < 0 || age > store.policy.menuAgeMs)) {
        store.move(a, o, 'CANCELLED');
      }
    }
    if (obligations.has(k) && obligations.get(k) !== o.summary.orderId) conflict();
    o.obligationId = obligationId;
    obligations.set(k, o.summary.orderId);
    if (o.summary.status === 'EXPIRED' || o.summary.status === 'CANCELLED') return decide(a, o, f.version, o.summary.status);
    if (o.summary.status !== 'AWAITING_FUNDING') conflict();
    o.fundedAt = store.now();
    store.move(a, o, 'POS_PENDING');
    o.reviewAt = store.time() + o.policy!.reviewAfterMs;
    await observe(ctx, o, await submit(ctx, o), f.version);
  }
  async function reconcile(ctx: Context, orderId: string, expectedVersion: number) {
    const a = ctx.authority;
    role(a, 'food-ordering');
    const o = store.find(a, orderId);
    checkVersion(o.summary.version, expectedVersion);
    return locked(o, async () => {
      if (!o.obligationId) conflict();
      if (o.effect && !o.effect.claimed) conflict();
      const finish = store.reserve(ctx, orderId, expectedVersion);
      const f = await funding(a, o);
      await store.current(a);
      if (o.decision && !o.acknowledged) {
        const resolved = o.decision.decision === 'POS_ACCEPTED' ? f.status === 'COMMITTED' :
          ['REVERSED', 'REVERSING', 'REJECTED', 'EXPIRED'].includes(f.status);
        if (resolved) {
          o.effect = undefined;
          o.acknowledged = true;
          if (o.summary.reviewOpen) store.move(a, o, o.summary.status, false);
        } else if (o.effect?.claimed) {
          review(a, o);
        }
      }
      if (o.effect?.kind === 'POS') o.effect = undefined;
      const { status } = o.summary;
      if (!o.summary.reviewOpen && ['POS_PENDING', 'ACCEPTED', 'PREPARING'].includes(status)) {
        const shop = store.outlet(a);
        if (o.policy?.lookup !== 'ORIGINAL_REFERENCE' || f.status !== (status === 'POS_PENDING' ? 'CONFIRMED' : 'COMMITTED')) {
          review(a, o);
        } else {
          let result: Ticket | undefined;
          try {
            const reply = await shop.provider.lookup(connector(ctx),
              { route: shop.route, orderId, posReference: orderId });
            if (reply.ok) result = pos.lookup.output.parse(reply.value);
          } catch { /* An interrupted lookup is never permission to resubmit. */ }
          // A timeout alone never closes a funded order. A successful final
          // lookup that still cannot locate it after all safe attempts does
          // require review, even if the wall-clock deadline is later.
          if (result?.status === 'UNKNOWN' && status === 'POS_PENDING' && o.attempts > o.policy.retryLimit) {
            review(a, o);
          } else if (result?.status === 'UNKNOWN' && status === 'POS_PENDING' && o.policy.preventsDuplicates &&
              store.time() < o.reviewAt! && await eligible(a, o)
              && store.time() < o.reviewAt!) {
            result = await submit(ctx, o);
          }
          await observe(ctx, o, result, f.version);
        }
      }
      finish(o.summary.version, o.summary.reviewOpen ? 'REVIEW' : 'COMMITTED');
      return o.summary;
    });
  }

  async function consume(raw: unknown, actor: Authority) {
    const event = parseEvent(raw);
    const a = await store.worker(actor, 'food-ordering.consumeFoodEvent');
    if (event.tenantid !== a.tenant || event.campusid !== a.campus) deny();
    store.outlet(a);
    const eventKey = scoped(a, key(event.source, event.id));
    const digest = createHash('sha256').update(JSON.stringify(event)).digest('hex');
    const committed = applied?.get(eventKey);
    if (committed && committed !== digest) throw new ServiceError('IDEMPOTENCY_CONFLICT');
    if (committed) return;
    const seen = processed.get(eventKey);
    if (seen && seen.digest !== digest) throw new ServiceError('IDEMPOTENCY_CONFLICT');
    if (seen) return seen.outcome;
    // Coalesce concurrent delivery of an identical event. Reject a reused ID with different evidence.
    const outcome = Promise.resolve().then(() => apply(event, a));
    processed.set(eventKey, { digest, outcome });
    try {
      await outcome;
      applied?.set(eventKey, digest);
    } catch (error) {
      processed.delete(eventKey);
      throw error;
    }
  }
  async function apply(event: ReturnType<typeof parseEvent>, a: Authority) {
    if (event.type === 'delivery.completed') {
      const { orderId, deliveryId, completedAt } = event.data;
      const o = store.find(a, orderId);
      await locked(o, async () => {
        if (o.deliveryId === deliveryId) return;
        if (o.summary.status !== 'READY' || o.summary.fulfilment !== 'DESK' || o.summary.reviewOpen ||
          (await funding(a, o)).status !== 'COMMITTED' ||
          !await read(() => options.verifyDelivery?.(ref(a, o), deliveryId, completedAt))) conflict();
        await store.current(a);
        const k = key(a.tenant, a.campus, deliveryId);
        if (o.summary.reviewOpen || deliveries.has(k)) conflict();
        deliveries.set(k, orderId);
        o.deliveryId = deliveryId;
        o.completedAt = completedAt;
        store.move(a, o, 'DELIVERED');
      });
    } else if ('sourceId' in event.data) {
      const { sourceId, obligationId } = event.data;
      const o = store.find(a, sourceId);
      await locked(o, async () => {
        if (event.type === 'funding.confirmed') {
          return confirm({ authority: a, correlationId: event.correlationid }, o, obligationId, event.entityversion);
        }
        const f = await funding(a, o, obligationId);
        if (!['PARTIALLY_REVERSED', 'REVERSED'].includes(f.status) || f.version < event.entityversion
           || (o.obligationId && o.obligationId !== obligationId)) conflict();
        if (o.summary.status === 'AWAITING_FUNDING') store.move(a, o, 'CANCELLED');
        else if (['READY', 'POS_PENDING', 'ACCEPTED', 'PREPARING'].includes(o.summary.status)) review(a, o);
      });
    } else {
      const data = event.data;
      const grants = 'grantId' in data ? [data.grantId]
        : await read(() => options.offboardedGrants?.(area(a), data.principalId, data.employmentId));
      for (const grantId of grants) {
        store.revoked.add(store.grantKey(a, { principal: data.principalId, grantId, grantVersion: 0, role: 'employee' }));
      }
      for (const o of store.within(a)) {
        if (!store.revoked.has(store.grantKey(a, o.cart.owner))) continue;
        if (o.summary.status === 'AWAITING_FUNDING') store.move(a, o, 'CANCELLED');
        else if (['READY', 'POS_PENDING', 'ACCEPTED', 'PREPARING'].includes(o.summary.status)) review(a, o);
      }
    }
  }
  /** Persist the claim before leaving the transaction. A claimed command is never sent a second time. */
  async function claim(actor: Authority, orderId: string): Promise<Claim | null> {
    if (!store.state) unavailable();
    const a = await store.worker(actor, drainPermission);
    const o = store.find(a, orderId);
    const effect = o.effect;
    if (!effect || effect.claimed || o.summary.reviewOpen) return null;
    const f = await funding(a, o);
    if (f.status !== 'CONFIRMED') {
      review(a, o);
      return null;
    }
    if (effect.kind === 'POS') {
      if (o.summary.status !== 'POS_PENDING' || store.time() >= o.reviewAt! || !await eligible(a, o)) {
        review(a, o);
        return null;
      }
      effect.claimed = true;
      return { ...effect, kind: 'POS', input: submission(a, o), fundingVersion: f.version };
    }
    if (!o.decision || o.decision.expectedVersion !== f.version) conflict();
    effect.claimed = true;
    return { ...effect, kind: 'DECISION', input: o.decision };
  }
  async function finish(actor: Authority, orderId: string, claim: Claim, response: unknown) {
    if (!store.state) unavailable();
    const a = await store.worker(actor, drainPermission);
    const o = store.find(a, orderId);
    const effect = o.effect;
    if (!effect?.claimed || effect.kind !== claim.kind || effect.operationId !== claim.operationId) conflict();
    o.effect = undefined;
    const f = await funding(a, o);
    if (claim.kind === 'POS') {
      if (f.status !== 'CONFIRMED' || f.version !== claim.fundingVersion) return review(a, o);
      const parsed = pos.submit.output.safeParse(response);
      return observe({ authority: a, correlationId: effect.correlationId }, o, parsed.data, f.version);
    }
    const accepted = o.decision!.decision === 'POS_ACCEPTED';
    if (accepted ? f.status !== 'COMMITTED' : !['REVERSED','REVERSING','EXPIRED','REJECTED'].includes(f.status)) {
      return review(a, o);
    }
    o.acknowledged = true;
    if (accepted && o.pendingReady && !o.summary.reviewOpen) {
      store.ready(a, o, o.pendingReady.correlationId, o.pendingReady.causationId);
      o.pendingReady = undefined;
    }
  }
  return { consume, reconcile, funding, claim, finish };
}
