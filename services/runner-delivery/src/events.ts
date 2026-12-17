import { createHash } from 'node:crypto';
import { envelope, id, type Authority } from '@rmz/contracts/core';
import { domain as food } from '@rmz/contracts/food-ordering';
import { domain as identity } from '@rmz/contracts/identity-and-tenancy';
import { domain } from '@rmz/contracts/runner-delivery';
import { ServiceError, type DurableContext } from '@rmz/service-runtime';
import { area, conflict, deny, inArea, invalid, key, lookup, type Options, type Store } from './model.ts';

function parse(raw: unknown) {
  const parsed = envelope.safeParse(raw);
  if (!parsed.success) invalid();
  const event = parsed.data;
  const type = event.type;
  if (!domain.consumes.some(topic => type === topic)) invalid();
  const source = type === 'order.ready' ? food : identity;
  if (event.source !== '/services/' + source.name) deny();
  if (type === 'order.ready') {
    const data = food.emits[type].safeParse(event.data);
    if (!data.success || data.data.orderId !== event.subject) invalid();
    return { ...event, type, data: data.data } as const;
  }
  if (type === 'identity.grant.revoked') {
    const data = identity.emits[type].safeParse(event.data);
    if (!data.success || data.data.grantId !== event.subject) invalid();
    return { ...event, type, data: data.data } as const;
  }
  const data = identity.emits['identity.employee.offboarded'].safeParse(event.data);
  if (!data.success || data.data.employmentId !== event.subject) invalid();
  return { ...event, type: 'identity.employee.offboarded', data: data.data } as const;
}

/** The transport authenticates the producer and worker before this private entrypoint. */
export function createConsumer(store: Store, options: Options, state?: DurableContext) {
  type Processed = { digest: string; deliveryId?: string };
  const processed = state?.map<string, Processed>('deliveryInbox') ?? new Map<string, Processed>();
  const processing = new Map<string, { digest: string; result: Promise<string | undefined> }>();
  return async function consume(raw: unknown, worker: Authority) {
    const event = parse(raw);
    const actor = await store.worker(worker, 'consumeDeliveryEvent');
    if (event.tenantid !== actor.tenant || event.campusid !== actor.campus) deny();
    const scope = area(actor);
    if (event.type === 'order.ready' && event.data.outletId !== scope.outletId) deny();
    const eventKey = key(scope.tenant, scope.campus, scope.outletId, event.source, event.id);
    const digest = createHash('sha256').update(JSON.stringify(event)).digest('hex');
    function prior() {
      const seen = processed.get(eventKey);
      if (seen && seen.digest !== digest) throw new ServiceError('IDEMPOTENCY_CONFLICT');
      return seen;
    }
    async function apply(write: () => Promise<string | undefined>) {
      const existing = prior();
      if (existing) return existing.deliveryId;
      const pending = processing.get(eventKey);
      if (pending) {
        if (pending.digest !== digest) throw new ServiceError('IDEMPOTENCY_CONFLICT');
        return pending.result;
      }
      const result = write();
      processing.set(eventKey, { digest, result });
      try {
        const deliveryId = await result;
        processed.set(eventKey, { digest, deliveryId });
        return deliveryId;
      } finally {
        processing.delete(eventKey);
      }
    }
    const seen = prior();
    if (seen) return seen.deliveryId;

    if (event.type !== 'order.ready') {
      const grants = event.type === 'identity.grant.revoked' ? [event.data.grantId]
        : await lookup(() => options.offboardedGrants?.({ ...scope, ...event.data }));
      await store.refresh(actor);
      return apply(async () => {
        await store.revoke(actor, event.data.principalId, grants, event.id);
        return undefined;
      });
    }

    const { orderId, fulfilment } = event.data;
    const existing = store.forOrder(scope, orderId);
    if (existing && (fulfilment !== 'DESK' || !inArea(existing, actor))) conflict();
    if (fulfilment === 'PICKUP' || existing) return apply(async () => existing?.id);
    const order = await lookup(() => options.loadOrder?.({
      ...scope, orderId, version: event.entityversion,
    }, structuredClone(actor)));
    if (!order || !inArea(order, actor) || order.orderId !== orderId) deny();
    if (order.version !== event.entityversion || order.status !== 'READY' || order.funded !== true ||
      order.fulfilment !== 'DESK' || !id.safeParse(order.customerId).success ||
      !id.safeParse(order.destinationId).success) conflict();
    const { customerId, destinationId } = order;
    await store.refresh(actor);
    return apply(async () => {
      const winner = store.forOrder(scope, orderId);
      if (winner && (!inArea(winner, actor) || winner.customerId !== customerId ||
        winner.destinationId !== destinationId)) conflict();
      return winner?.id ?? (await store.create(scope, orderId, customerId, destinationId, actor, event.id, event.entityversion)).id;
    });
  };
}
