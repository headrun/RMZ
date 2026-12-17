import type { Input, Output } from '@rmz/contracts';
import { authority, commandHeaders, id, type Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/runner-delivery';
import {
  definePostgresService, defineService, ServiceError, type Context, type DurableContext,
  type GatewayCall, type Handlers, type PersistenceOptions,
} from '@rmz/service-runtime';
import { confirmProof, ownProgress } from './postgres.ts';
import { createConsumer } from './events.ts';
import {
  area, conflict, createStore, deny, duty, expectVersion, inArea, invalid,
  lookup, matches, progress, type Area, type Job, type Options,
} from './model.ts';

export type { Options } from './model.ts';

export function createService(options: Options = {}, state?: DurableContext) {
  const store = createStore(options, state);

  function held(actor: Authority, deliveryId: string) {
    const job = store.find(actor, deliveryId);
    if (!matches(job.holder, duty(actor))) deny();
    return job;
  }

  function ownedCommand(actor: Authority, input: Input<'pickUpDelivery'>) {
    const job = held(actor, input.id);
    expectVersion(job, input.expectedVersion);
    return job;
  }

  async function offer(job: Job, input: Input<'offerDeliveryTransfer'>, context: Context) {
    if (job.state !== 'PICKED_UP' && job.state !== 'HANDOVER_FAILED') conflict();
    const actor = context.authority;
    const pending = actor.role === 'runner' ? store.reserve(job, context) : undefined;
    try {
      const candidate = authority.safeParse(await lookup(() => options.loadShift?.({
        ...area(actor), shiftId: input.incomingShiftId,
      }, structuredClone(actor))));
      if (!candidate.success) deny();
      const incoming = duty(candidate.data);
      if (!inArea(job, candidate.data) || incoming.shiftId !== input.incomingShiftId ||
        !candidate.data.permissions.includes(domain.operations.acceptDeliveryTransfer.permission)) deny();
      if (incoming.principal === job.holder?.principal || incoming.shiftId === job.holder?.shiftId) conflict();
      await Promise.all([store.refresh(actor), store.refresh(candidate.data, actor)]);
      store.check(candidate.data);
      if (store.active.has(incoming.principal)) conflict();
      return progress(await store.commit(job, { state: 'TRANSFER_PENDING', incoming }, context, pending));
    } catch (error) {
      if (pending) {
        const k = store.receiptKey(job, context.operationId!);
        const remaining = store.receipts.get(k)?.filter(item => item !== pending);
        if (remaining?.length) store.receipts.set(k, remaining);
        else store.receipts.delete(k);
      }
      throw error;
    }
  }

  const service = defineService(domain, {
    listDeliveryJobs({ cursor }, { authority: actor }) {
      const runner = duty(actor);
      const current = store.active.get(runner.principal);
      const result: Output<'listDeliveryJobs'> = { items: [] };
      if (current) {
        if (cursor) throw new ServiceError('CONFLICT');
        if (inArea(current, actor) && matches(current.holder, runner) && current.state !== 'DELIVERED' &&
          current.state !== 'AVAILABLE') {
          const { id, outletId, version, state } = current;
          result.items.push({ id, outletId, version, state, action: 'CONTINUE' });
        }
        return result;
      }
      const queue = [...store.jobs.values()].filter(job => inArea(job, actor) &&
        (job.state === 'AVAILABLE' || matches(job.incoming, runner)))
        .sort((a, b) => Number(!!b.incoming) - Number(!!a.incoming) ||
          a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      const start = cursor ? queue.findIndex(job => store.cursor(actor, job) === cursor) + 1 : 0;
      if (cursor && !start) invalid();
      const page = queue.slice(start, start + 50);
      for (const { id, outletId, version, state } of page) {
        if (state === 'AVAILABLE') result.items.push({ id, outletId, version, state, action: 'CLAIM' });
        if (state === 'TRANSFER_PENDING') result.items.push({ id, outletId, version, state, action: 'ACCEPT_CUSTODY' });
      }
      if (queue.length > start + page.length) result.nextCursor = store.cursor(actor, page.at(-1)!);
      return result;
    },
    async getDeliveryProgress({ id }, { authority: actor }) {
      if (actor.role === 'employee' && actor.resource !== id && options.mayTrackOrder) {
        if (actor.shiftId || await lookup(() => options.mayTrackOrder?.(structuredClone(actor), id)) !== true) deny();
        const job = store.forOrder(actor, id);
        const result = state ? await ownProgress(state.client, actor, id)
          : job && inArea(job, actor) && job.customerId === actor.principal ? progress(job) : deny();
        await store.refresh(actor);
        return result;
      }
      const job = store.forOrder(actor, id);
      if (!job) deny();
      const own = actor.role === 'employee' && actor.resource === id && actor.principal === job.customerId;
      if (!own && !(actor.role === 'outlet' && actor.shiftId && inArea(job, actor))) deny();
      return progress(job);
    },
    async claimDelivery(input, context) {
      const runner = duty(context.authority);
      const job = store.find(context.authority, input.id);
      expectVersion(job, input.expectedVersion);
      if (job.state !== 'AVAILABLE') conflict();
      return progress(await store.commit(job, { state: 'ASSIGNED', holder: runner }, context));
    },
    async releaseDelivery(input, context) {
      const job = ownedCommand(context.authority, input);
      if (job.state !== 'ASSIGNED') conflict();
      return progress(await store.commit(job, { state: 'AVAILABLE', holder: undefined }, context));
    },
    async getDeliveryDestination({ id }, { authority: actor, correlationId }) {
      const job = held(actor, id);
      if (job.state === 'DELIVERED') deny();
      const address = await lookup(() => options.loadDestination?.({
        ...area(actor), deliveryId: id, version: job.version,
        customerId: job.customerId, destinationId: job.destinationId,
      }, structuredClone(actor)));
      if (!address || address.tenant !== job.tenant || address.campus !== job.campus ||
        address.destinationId !== job.destinationId) deny();
      const { tower, floor, desk } = address;
      await store.refresh(actor);
      if (held(actor, id) !== job) deny();
      store.record(job, actor, 'getDeliveryDestination', correlationId);
      return { id, orderId: job.orderId, outletId: job.outletId, version: job.version, tower, floor, desk };
    },
    async pickUpDelivery(input, context) {
      const job = ownedCommand(context.authority, input);
      if (job.state !== 'ASSIGNED') conflict();
      return progress(await store.commit(job, { state: 'PICKED_UP' }, context));
    },
    async reportDeliveryFailure(input, context) {
      const job = ownedCommand(context.authority, input);
      if (job.state !== 'PICKED_UP' && job.state !== 'HANDOVER_FAILED' &&
        !(job.state === 'TRANSFER_PENDING' && input.reason === 'TRANSFER_FAILED')) conflict();
      const reason = input.reason;
      return { ...progress(await store.commit(job, { state: 'HANDOVER_FAILED', reason }, context)), reason };
    },
    offerDeliveryTransfer(input, context) {
      return offer(ownedCommand(context.authority, input), input, context);
    },
    async acceptDeliveryTransfer(input, context) {
      const job = store.find(context.authority, input.id);
      const holder = duty(context.authority);
      if (job.state !== 'TRANSFER_PENDING' || !matches(job.incoming, holder)) deny();
      expectVersion(job, input.expectedVersion);
      return progress(await store.commit(job, { state: 'PICKED_UP', holder }, context));
    },
    async completeDelivery(input, context) {
      const job = ownedCommand(context.authority, input);
      if (job.state !== 'PICKED_UP' && job.state !== 'HANDOVER_FAILED') conflict();
      const after = await store.commit(job, { state: 'DELIVERED' }, context);
      return { ...progress(after), orderId: after.orderId, completedAt: after.updatedAt };
    },
    async getDeliveryOperation({ id, operationId }, { authority: actor, correlationId }) {
      const runner = duty(actor);
      if (!commandHeaders.shape['idempotency-key'].safeParse(operationId).success) invalid();
      const job = store.visible(actor, id);
      const k = store.receiptKey({ ...area(actor), id }, operationId);
      const own = store.receipts.get(k)?.some(entry => matches(entry.actor, runner));
      const eligible = job && (job.state === 'AVAILABLE' || matches(job.holder, runner) || matches(job.incoming, runner));
      if (!eligible || (!own && store.receipts.has(k))) {
        // An authorised successor may reconcile a scoped receipt without gaining row access.
        const prior = store.receipts.get(k)?.[0]?.result;
        if (!job && !prior) deny();
        if (!options.canReconcile || await lookup(() => options.canReconcile?.({
          ...area(actor), deliveryId: id, operationId,
        }, structuredClone(actor))) !== true) deny();
        await store.refresh(actor);
        if (store.visible(actor, id) !== job) deny();
        store.record(job ?? { ...area(actor), ...prior! }, actor, 'reconcileDeliveryOperation', correlationId);
      }
      const entries = store.receipts.get(k) ?? [];
      if (entries.length > 1) return { operationId, outcome: { status: 'REVIEW' } };
      const receipt = entries[0]?.result;
      return { operationId, outcome: receipt ? { status: 'COMMITTED', receipt } :
        { status: entries.length ? 'PENDING' : 'MISSING' } };
    },
  } satisfies Handlers<typeof domain>);

  return {
    async dispatch(call: GatewayCall) {
      // A replay can bypass handlers. Check revocations and changed custody before the runtime journal.
      const parsed = authority.safeParse(call?.authority);
      if (parsed.success) {
        const actor = parsed.data;
        // Freeze the verified request across the writer check, before any cached reply.
        call = { ...call, authority: actor, input: structuredClone(call.input) };
        await store.refresh(actor);
        await store.load(actor);
        const op = domain.operations[call.operation as keyof typeof domain.operations];
        if (actor.role === 'runner' && op?.method === 'POST' && typeof call.input?.id === 'string') {
          const runner = duty(actor);
          const job = store.find(actor, call.input.id);
          if (job.holder && !matches(job.holder, runner) && !matches(job.incoming, runner)) deny();
        }
      }
      return service.dispatch(call);
    },
    async checkReplay(call: GatewayCall) {
      const actor = call.authority;
      if (!actor || typeof call.input.id !== 'string') deny();
      await store.refresh(actor);
      await store.load(actor);
      const job = store.find(actor, call.input.id);
      if (call.operation === 'releaseDelivery') {
        if (job.state !== 'AVAILABLE' || job.version !== Number(call.input.expectedVersion) + 1) deny();
      } else if (!matches(job.holder, duty(actor))) deny();
    },
    consume: createConsumer(store, options, state),
    async verifyDelivery(ref: Area & { orderId: string }, deliveryId: string, completedAt: string, worker: Authority) {
      const actor = await store.worker(worker, 'verifyDelivery');
      if (!inArea(ref, actor)) deny();
      const job = store.forOrder(actor, ref.orderId);
      return !!job && inArea(job, actor) && job.state === 'DELIVERED' &&
        job.id === deliveryId && job.updatedAt === completedAt;
    },
    async recoverCustody(worker: Authority, caseId: string, proposed: Input<'offerDeliveryTransfer'>) {
      const actor = await store.worker(worker, 'recoverCustody');
      const parsed = domain.operations.offerDeliveryTransfer.input.safeParse(proposed);
      if (!parsed.success || !id.safeParse(caseId).success) invalid();
      const job = store.find(actor, parsed.data.id);
      expectVersion(job, parsed.data.expectedVersion);
      if (!job.holder || !store.revoked.has(store.grantKey(job, job.holder.principal, job.holder.grantId))) deny();
      return offer(job, parsed.data, {
        domain: domain.name, operation: 'recoverCustody', authority: actor,
        tenant: actor.tenant, campus: actor.campus, correlationId: caseId,
      });
    },
    async outbox(worker: Authority) {
      const actor = await store.worker(worker, 'publishCompletions', 'outbox-publisher');
      return store.outbox(actor);
    },
    async readAudit(worker: Authority) {
      const actor = await store.worker(worker, 'readDeliveryAudit');
      return structuredClone(store.audit.filter(entry => inArea(entry, actor)));
    },
  };
}

export function createPostgresService(options: Options, persistence: PersistenceOptions) {
  const service = definePostgresService(domain, persistence, state => createService(options, state), {
    checkReplay: (instance, call) => instance.checkReplay(call),
  });
  return {
    ...service,
    consume: (event: unknown, worker: Authority) =>
      service.run(worker, 'runner-delivery.consumeDeliveryEvent', instance => instance.consume(event, worker)),
    recoverCustody: (worker: Authority, caseId: string, proposal: Input<'offerDeliveryTransfer'>) =>
      service.run(worker, 'runner-delivery.recoverCustody', instance => instance.recoverCustody(worker, caseId, proposal)),
    verifyDelivery: (ref: Area & { orderId: string }, deliveryId: string, completedAt: string, worker: Authority) =>
      confirmProof(options, persistence, ref, deliveryId, completedAt, worker),
    outbox: (publisher: Authority) =>
      service.run(publisher, 'runner-delivery.publishCompletions', instance => instance.outbox(publisher)),
    readAudit: (worker: Authority) =>
      service.run(worker, 'runner-delivery.readDeliveryAudit', instance => instance.readAudit(worker)),
  };
}
