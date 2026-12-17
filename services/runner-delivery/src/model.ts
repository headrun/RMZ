import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Input, Output } from '@rmz/contracts';
import { authority, envelope, id, instant, version, type Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/runner-delivery';
import { ServiceError, type Context, type DurableContext } from '@rmz/service-runtime';
import { insertJob, loadJobs, updateJob } from './postgres.ts';

export type Progress = Output<'getDeliveryProgress'>;
export type Duty = Required<Pick<Authority, 'principal' | 'grantId' | 'grantVersion' | 'shiftId'>>;
export type Area = { tenant: string; campus: string; outletId: string };
export type Job = Area & Progress & {
  orderId: string;
  customerId: string;
  destinationId: string;
  createdAt: string;
  holder?: Duty;
  incoming?: Duty;
  pickedUpAt?: string;
  reason?: Input<'reportDeliveryFailure'>['reason'];
};
type Maybe<T> = T | Promise<T>;
export interface Options {
  clock?: () => string;
  /** The second argument is supplied only when validating a proposed recipient, never on dispatch. */
  isCurrent?: (actor: Authority, proposedBy?: Authority) => Maybe<boolean>;
  /** Resolve an authenticated outlet grant against the employee's exact desk order. */
  mayTrackOrder?: (actor: Authority, orderId: string) => Maybe<boolean>;
  loadOrder?: (query: Area & { orderId: string; version: number }, worker: Authority) => Maybe<
    (Area & {
      orderId: string; version: number; customerId: string; destinationId: string;
      fulfilment: string; status: string; funded: boolean;
    }) | null>;
  loadDestination?: (query: Area & {
    customerId: string; destinationId: string; deliveryId: string; version: number;
  }, runner: Authority) => Maybe<{
    tenant: string; campus: string; destinationId: string; tower: string; floor: string; desk: string;
  } | null>;
  /** Active, authorised incoming runner only. Null means the duty is ineligible. */
  loadShift?: (query: Area & { shiftId: string }, proposedBy: Authority) => Maybe<Authority | null>;
  offboardedGrants?: (query: Area & { employmentId: string; principalId: string }) => Maybe<string[]>;
  canReconcile?: (query: Area & { deliveryId: string; operationId: string }, runner: Authority) => Maybe<boolean>;
}

export function deny(): never { throw new ServiceError('FORBIDDEN'); }
export function conflict(): never { throw new ServiceError('CONFLICT'); }
export function invalid(): never { throw new ServiceError('INVALID_INPUT'); }
export function unavailable(): never { throw new ServiceError('UNAVAILABLE'); }

export async function lookup<T>(read: () => Maybe<T> | undefined): Promise<T> {
  try {
    const result = await read();
    return result === undefined ? unavailable() : result;
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    return unavailable();
  }
}

export function duty(actor: Authority): Duty {
  if (actor.role !== 'runner' || !actor.shiftId) deny();
  const { principal, grantId, grantVersion, shiftId } = actor;
  return { principal, grantId, grantVersion, shiftId };
}

export function matches(a: Duty | undefined, b: Duty): boolean {
  return !!a && a.principal === b.principal && a.grantId === b.grantId &&
    a.grantVersion === b.grantVersion && a.shiftId === b.shiftId;
}

export function area(actor: Authority): Area {
  return { tenant: actor.tenant, campus: actor.campus, outletId: actor.resource };
}

export function inArea(item: Area, actor: Authority): boolean {
  return item.tenant === actor.tenant && item.campus === actor.campus && item.outletId === actor.resource;
}

export function progress({ id, state, version, updatedAt }: Job): Progress {
  return { id, state, version, updatedAt };
}

export function expectVersion(job: Job, expected: number) {
  if (job.version !== expected) throw new ServiceError('VERSION_CONFLICT');
}

type Receipt = { actor: Duty; result?: Progress };
type Audit = Area & {
  deliveryId: string; operation: string; reference: string; actor: string;
  state: Progress['state']; version: number; at: string;
  holder?: Duty; incoming?: Duty; reason?: Job['reason'];
};
const completion = envelope.extend({ data: domain.emits['delivery.completed'] });

export const key = (...parts: (string | number)[]) => JSON.stringify(parts);
const scoped = (scope: Pick<Area, 'tenant' | 'campus'>, id: string) => key(scope.tenant, scope.campus, id);

/** One service instance per scoped transaction, or one isolated in-memory fixture. */
export function createStore(options: Options, state?: DurableContext) {
  const jobs = new Map<string, Job>();
  const orders = new Map<string, string>();
  const active = new Map<string, Job>();
  const revoked = state?.set<string>('revokedGrants') ?? new Set<string>();
  const receipts = state?.map<string, Receipt[]>('deliveryReceipts') ?? new Map<string, Receipt[]>();
  const audit = state?.list<Audit>('deliveryAudit') ?? [];
  const events: { scope: Area; event: ReturnType<typeof completion.parse> }[] = [];
  const cursorKey = state?.secret('delivery-cursor') ?? randomBytes(32);
  let loaded = false;
  async function load(actor: Authority) {
    if (!state) return;
    const bound = state.actor;
    if (state.service !== domain.name || actor.tenant !== bound.tenant || actor.campus !== bound.campus ||
      actor.resource !== bound.resource || actor.role !== bound.role || actor.principal !== bound.principal ||
      actor.grantId !== bound.grantId || actor.grantVersion !== bound.grantVersion ||
      actor.sessionId !== bound.sessionId || actor.shiftId !== bound.shiftId ||
      actor.permissions.some(permission => !bound.permissions.includes(permission))) deny();
    if (loaded) return;
    for (const row of await loadJobs(state.client, actor)) {
      jobs.set(scoped(row, row.id), row);
      orders.set(scoped(row, row.orderId), row.id);
      if (row.holder && row.state !== 'DELIVERED') active.set(row.holder.principal, row);
    }
    loaded = true;
  }
  const now = () => instant.parse(options.clock?.() ?? new Date().toISOString());

  const grantKey = (scope: Area, principal: string, grant: string) =>
    key(scope.tenant, scope.campus, scope.outletId, principal, grant);
  function check(actor: Authority) {
    if (revoked.has(grantKey(area(actor), actor.principal, actor.grantId))) deny();
  }
  async function refresh(actor: Authority, proposedBy?: Authority) {
    if (await lookup(() => options.isCurrent?.(structuredClone(actor), structuredClone(proposedBy))) !== true) deny();
    check(actor);
  }
  async function worker(actor: Authority, operation: string, role = 'delivery-worker') {
    const parsed = authority.safeParse(actor);
    if (!parsed.success || parsed.data.role !== role ||
      !parsed.data.permissions.includes(domain.name + '.' + operation)) deny();
    await refresh(parsed.data);
    await load(parsed.data);
    return parsed.data;
  }
  function visible(actor: Authority, deliveryId: string) {
    const job = jobs.get(scoped(actor, deliveryId));
    return job && inArea(job, actor) ? job : undefined;
  }
  function find(actor: Authority, deliveryId: string): Job {
    return visible(actor, deliveryId) ?? deny();
  }
  function forOrder(scope: Pick<Area, 'tenant' | 'campus'>, orderId: string) {
    const deliveryId = orders.get(scoped(scope, orderId));
    return deliveryId ? jobs.get(scoped(scope, deliveryId)) : undefined;
  }
  function record(job: Area & Progress & Pick<Job, 'holder' | 'incoming' | 'reason'>,
    actor: Authority, operation: string, reference: string, at = now()) {
    audit.push({
      tenant: job.tenant, campus: job.campus, outletId: job.outletId, operation, reference,
      deliveryId: job.id, actor: actor.principal, state: job.state, version: job.version,
      at, holder: job.holder, incoming: job.incoming, reason: job.reason,
    });
  }
  async function create(scope: Area, orderId: string, customerId: string, destinationId: string,
    worker: Authority, eventId: string, foodVersion: number) {
    const updatedAt = now();
    let job: Job = {
      ...scope, id: randomUUID(), orderId, customerId, destinationId,
      state: 'AVAILABLE', version: 1, createdAt: updatedAt, updatedAt,
    };
    if (state) job = await insertJob(state.client, job, foodVersion);
    orders.set(scoped(scope, orderId), job.id);
    jobs.set(scoped(scope, job.id), job);
    record(job, worker, 'order.ready', eventId, job.updatedAt);
    return job;
  }
  function receiptKey(job: Area & { id: string }, operationId: string) {
    return key(job.tenant, job.campus, job.outletId, job.id, operationId);
  }
  function reserve(job: Job, context: Pick<Context, 'authority' | 'operationId'>) {
    if (!context.operationId) invalid();
    const k = receiptKey(job, context.operationId);
    const receipt: Receipt = { actor: duty(context.authority) };
    const entries = receipts.get(k) ?? [];
    entries.push(receipt);
    receipts.set(k, entries);
    return receipt;
  }
  async function commit(before: Job, changes: Pick<Job, 'state'> & Partial<Pick<Job, 'holder' | 'incoming' | 'reason'>>,
    context: Pick<Context, 'authority' | 'operation' | 'operationId' | 'correlationId'>,
    pending?: Receipt) {
    const { authority: actor, operation, operationId, correlationId } = context;
    check(actor);
    const resourceKey = scoped(before, before.id);
    if (jobs.get(resourceKey) !== before) throw new ServiceError('VERSION_CONFLICT');
    let after: Job = {
      ...before, incoming: undefined, reason: undefined, ...changes,
      version: before.version + 1, updatedAt: now(),
    };
    if (after.state === 'PICKED_UP') after.pickedUpAt ??= after.updatedAt;
    const owner = after.holder;
    if (owner) {
      const held = active.get(owner.principal);
      if (held && held !== before) conflict();
    }
    if (state) after = await updateJob(state.client, before, after);
    const event = after.state === 'DELIVERED' ? completion.parse({
      specversion: '1.0', id: randomUUID(), source: '/services/' + domain.name,
      type: 'delivery.completed', subject: after.id, time: after.updatedAt,
      datacontenttype: 'application/json', tenantid: after.tenant, campusid: after.campus,
      entityversion: after.version, correlationid: correlationId, causationid: operationId,
      schemaversion: version,
      data: { orderId: after.orderId, deliveryId: after.id, completedAt: after.updatedAt },
    }) : undefined;
    const receipt = pending ?? (actor.role === 'runner' ? reserve(before, context) : undefined);
    if (receipt) receipt.result = progress(after);
    if (before.holder) active.delete(before.holder.principal);
    if (owner && !event) active.set(owner.principal, after);
    jobs.set(resourceKey, after);
    record(after, actor, operation, operationId ?? correlationId, after.updatedAt);
    if (event) {
      if (state) state.publish(event, after.orderId);
      else events.push({ scope: area(actor), event });
    }
    return after;
  }
  async function outbox(actor: Authority) {
    if (!state) return structuredClone(events.filter(row => inArea(row.scope, actor)).map(row => row.event));
    const result = await state.client.query<{ envelope: unknown }>(`
      SELECT envelope FROM outbox_events
      WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3
        AND source='/services/runner-delivery' AND event_type='delivery.completed'
      ORDER BY created_at, event_id`, [actor.tenant, actor.campus, actor.resource]);
    return result.rows.map(row => completion.parse(row.envelope));
  }
  async function revoke(actor: Authority, principal: string, grants: string[], eventId: string) {
    const scope = area(actor);
    if (!Array.isArray(grants) || grants.some(grant => !id.safeParse(grant).success)) unavailable();
    const changed = grants.filter(grant => !revoked.has(grantKey(scope, principal, grant)));
    const affected = (target?: Duty) => target?.principal === principal && changed.includes(target.grantId);
    for (const job of jobs.values()) {
      if (!inArea(job, actor) || job.state === 'DELIVERED' || (!affected(job.holder) && !affected(job.incoming))) continue;
      await commit(job, job.state === 'ASSIGNED'
        ? { state: 'AVAILABLE', holder: undefined }
        : { state: 'HANDOVER_FAILED', reason: 'TRANSFER_FAILED' },
      { authority: actor, operation: 'revokeDeliveryDuty', correlationId: eventId });
    }
    for (const grant of changed) revoked.add(grantKey(scope, principal, grant));
  }
  function cursor(actor: Authority, job: Job) {
    return createHmac('sha256', cursorKey).update(key(actor.tenant, actor.campus, actor.resource,
      actor.principal, actor.grantId, actor.grantVersion, actor.shiftId!, job.id, job.version)).digest('hex');
  }
  return {
    jobs, active, revoked, grantKey, check, refresh, load, worker, visible, find, forOrder, create, commit,
    reserve, receiptKey, receipts, record, revoke, cursor, audit, outbox,
  };
}

export type Store = ReturnType<typeof createStore>;
