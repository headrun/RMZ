import { isDeepStrictEqual } from 'node:util';
import type { Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/food-ordering';
import { definePostgresService, type PersistenceOptions } from '@rmz/service-runtime';
import type { createService } from './index.ts';
import { area, deny, unavailable, type Options, type OrderRef } from './model.ts';
import { drainPermission, type Claim } from './workflow.ts';
import { listVisitPermission, outstandingPermission, quotePermission, type OutstandingOrderRequest,
  type GuestOrderRequest, type VisitOrderRequest } from './guest.ts';

export function postgresService(options: Options, persistence: PersistenceOptions, build: typeof createService) {
  const service = definePostgresService(domain, persistence, state => build(options, state), {
    checkReplay: (instance, call, value, state) => instance.checkReplay(state.actor, call.operation, value),
    // A wrong proof increments the order-bound rate limit. Other denied transitions roll back.
    keepRefusal: (call, code) => call.operation === 'redeemFoodPickup' && code === 'FORBIDDEN',
  });

  // Only operations committed by the claiming transaction may leave this process.
  // A lost response leaves an original reference for lookup, never a second unguarded call.
  async function send(a: Authority, orderId: string, claim: Claim) {
    if (await persistence.verify(structuredClone(a), drainPermission) !== true ||
        await options.isCurrent?.(structuredClone(a)) !== true) deny();
    const shop = options.outlets?.find(o => o.route.tenantId === a.tenant &&
      o.route.campusId === a.campus && o.route.outletId === a.resource);
    if (!shop) unavailable();
    if (claim.kind === 'DECISION') {
      if (!options.recordFundingDecision) unavailable();
      try { await options.recordFundingDecision({ ...area(a), orderId }, claim.input); }
      catch { /* Resolve through the verified funding read in finish. */ }
      return;
    }
    if (!isDeepStrictEqual(shop.route, claim.input.route)) deny();
    try {
      const reply = await shop.provider.submit({
        authority: a, correlationId: claim.correlationId, operationId: claim.operationId,
      }, claim.input);
      return reply.ok ? reply.value : undefined;
    } catch { return undefined; }
  }

  async function drain(actor: Authority, orderId: string) {
    // A single dispatch can produce one Finance decision. Never loop on an unknown outcome.
    const a = structuredClone(actor);
    for (let i = 0; i < 2; i++) {
      const claim = await service.run(a, drainPermission, s => s.claim(a, orderId));
      if (!claim) break;
      const result = await send(a, orderId, claim);
      await service.run(a, drainPermission, s => s.finish(a, orderId, claim, result));
      if (claim.kind === 'DECISION') break;
    }
  }
  return {
    ...service,
    drain,
    listVisitOrders: (request: Readonly<VisitOrderRequest>, a: Authority) =>
      service.run(a, listVisitPermission, s => s.listVisitOrders(request, a)),
    resolveOutstanding: (request: Readonly<OutstandingOrderRequest>, a: Authority) =>
      service.run(a, outstandingPermission, s => s.resolveOutstanding(request, a)),
    lookupGuestOrder: (request: GuestOrderRequest, a: Authority) =>
      service.run(a, quotePermission, s => s.lookupGuestOrder(request, a)),
    pending: (a: Authority) => service.run(a, drainPermission, s => s.pending(a)),
    consume: (raw: unknown, a: Authority) => service.run(a, 'food-ordering.consumeFoodEvent', s => s.consume(raw, a)),
    outbox: (a: Authority) => service.run(a, 'food-ordering.publishReadiness', s => s.outbox(a)),
    readAudit: (a: Authority) => service.run(a, 'food-ordering.readFoodAudit', s => s.readAudit(a)),
    guestPickup: (id: string, a: Authority) =>
      service.run(a, 'food-ordering.resolveGuestPickup', s => s.guestPickup(id, a)),
    loadOrder: (query: OrderRef & { version: number }, a: Authority) =>
      service.run(a, 'food-ordering.loadOrder', s => s.loadOrder(query, a)),
  };
}
