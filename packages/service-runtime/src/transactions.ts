import { createHmac, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { envelope, failure, id, type Domain, type ErrorCode, type Operation } from '@rmz/contracts/core';
import { discardChanges, getRecord, putRecord, type Records } from '@rmz/db-core';
import { canonical, singleUse } from './dispatch.ts';
import type { DurableContext, PostgresServiceOptions } from './durable.ts';
import { ServiceError, type GatewayCall, type Service } from './index.ts';

export type Outcome<T> = { ok: true; value: T } | { ok: false; code: ErrorCode };
export type TransactionWork<T> = (state: DurableContext, records: Records, discard: () => void) => Promise<Outcome<T>>;
type Wakeup = () => void | Promise<void>;
type Publication = { event: unknown; businessKey: string };

async function publish(domain: Domain, records: Records, item: Publication) {
  const { actor, client } = records;
  const parsed = envelope.safeParse(item.event);
  if (!parsed.success || !id.safeParse(item.businessKey).success) throw new ServiceError('INTERNAL');
  const event = parsed.data;
  if (event.source !== '/services/' + domain.name || event.tenantid !== actor.tenant
    || event.campusid !== actor.campus || !Object.hasOwn(domain.emits, event.type)) throw new ServiceError('FORBIDDEN');
  const payload = domain.emits[event.type].strict().safeParse(event.data);
  if (!payload.success) throw new ServiceError('INTERNAL');
  const encoded = JSON.stringify({ ...event, data: payload.data });
  const inserted = await client.query(
    'INSERT INTO outbox_events (business_key, envelope) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING',
    [item.businessKey, encoded],
  );
  if (inserted.rowCount === 1) return;
  // Never silently accept a different publication for the same identity or business effect.
  const duplicate = await client.query(
    'SELECT 1 FROM outbox_events WHERE business_key = $1 AND envelope = $2::jsonb',
    [item.businessKey, encoded],
  );
  if (duplicate.rowCount !== 1) throw new ServiceError('CONFLICT');
}

export async function transaction<T>(
  domain: Domain, records: Records, correlationId: string, permission: string, wakeups: Wakeup[],
  work: TransactionWork<T>,
): Promise<Outcome<T>> {
  const events: Publication[] = [];
  const projections: (() => Promise<void>)[] = [];
  const state: DurableContext = {
    get client() { return records.client; },
    service: records.service, actor: records.actor, permission,
    list: records.list.bind(records), set: records.set.bind(records), map: records.map.bind(records),
    open: records.open.bind(records), seal: records.seal.bind(records), secret: records.secret.bind(records),
    publish(event, businessKey) { events.push({ event: structuredClone(event), businessKey }); },
    beforeCommit(effect) { projections.push(effect); },
    afterCommit(effect) { wakeups.push(effect); },
  };
  function discard() {
    discardChanges(records);
    projections.length = events.length = wakeups.length = 0;
  }
  const outcome = await work(Object.freeze(state), records, discard);
  for (const project of projections) await project();
  for (const event of events) await publish(domain, records, event);
  const audit = await records.client.query(
    'INSERT INTO audit (event_id, request_id, app, action, outcome, reason) VALUES ($1,$2,$3,$4,$5,$6)',
    [randomUUID(), correlationId, domain.name, permission, outcome.ok ? 'ALLOWED' : 'DENIED',
      outcome.ok ? 'ACCEPTED' : outcome.code],
  );
  if (audit.rowCount !== 1) throw new ServiceError('UNAVAILABLE');
  return outcome;
}

const receipt = z.strictObject({
  key: z.string(), binding: z.string(), digest: z.string(),
  outcome: z.discriminatedUnion('ok', [
    z.strictObject({ ok: z.literal(false), code: failure.shape.code }),
    z.strictObject({ ok: z.literal(true), value: z.unknown() }),
  ]),
});
const sealed = z.strictObject({ v: z.literal(1), ciphertext: z.string().min(1) });

const bindingCollection = 'rmzRuntimeReceiptBindings';

function receiptHash(state: Records, data: unknown) {
  const secret = state.secret('service-runtime-v1');
  try { return createHmac('sha256', secret).update(canonical(data)).digest('hex'); }
  finally { secret.fill(0); }
}

async function readReceipt(state: Records, operation: string, operationId: string, purpose: 'dispatch' | 'status') {
  const { tenant, campus, principal, grantId, role, resource, sessionId, shiftId, grantVersion } = state.actor;
  const key = receiptHash(state, [state.service, tenant, campus, principal, grantId, role, resource, operation, operationId]);
  const binding = receiptHash(state, [key, sessionId, shiftId, grantVersion]);
  // RLS deliberately hides receipts written under a previous shift or grant version.
  // This private keyed index prevents a hidden row from looking like a new operation.
  const known = await getRecord<string>(state, bindingCollection, key);
  if (purpose === 'dispatch' && known !== undefined && known !== binding) throw new ServiceError('FORBIDDEN');
  const row = await state.client.query<{ request_digest: string; outcome: unknown }>(
    `SELECT request_digest, outcome FROM idempotency
       WHERE tenant_id=$1 AND campus_id=$2 AND actor_id=$3 AND grant_id=$4
         AND role_id=$5 AND resource_id=$6 AND operation=$7 AND operation_id=$8
         AND grant_version=$9 AND shift_id IS NOT DISTINCT FROM $10`,
    [tenant, campus, principal, grantId, role, resource, operation, operationId, grantVersion, shiftId ?? null],
  );
  if (row.rowCount === 1) {
    const found = row.rows[0];
    const encrypted = sealed.parse(found.outcome);
    const prior = receipt.parse(state.open('service-runtime-v1', encrypted.ciphertext));
    // A renewed session may confirm status only. The original session binding
    // must still authenticate against the immutable index for both paths.
    if (prior.key !== key || prior.digest !== found.request_digest || !known || prior.binding !== known) {
      throw new ServiceError('UNAVAILABLE');
    }
    return { key, binding, prior };
  }
  if ((purpose === 'dispatch' && known) || row.rowCount !== 0) throw new ServiceError('UNAVAILABLE');
  return { key, binding };
}

// Only persisted domain decisions can resolve a failed command. For example, a
// refused pickup proof is terminal for that attempt. A failed verifier, a stale
// session or a key collision cannot establish what happened to the command.
const terminalRefusals = new Set<ErrorCode>([
  'INVALID_INPUT', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'VERSION_CONFLICT', 'EXPIRED', 'RATE_LIMITED',
]);
export type ReceiptStatus = 'CONFIRMED' | 'REJECTED' | 'PENDING';

export async function committedReceipt(
  state: Records, operation: string, operationId: string, op: Operation,
  validate?: (value: unknown) => boolean,
): Promise<ReceiptStatus> {
  if (op.method !== 'POST' || op.permission !== state.service + '.' + operation ||
      !state.actor.permissions.includes(op.permission)) throw new ServiceError('FORBIDDEN');
  const { prior } = await readReceipt(state, operation, operationId, 'status');
  if (!prior || singleUse.has(op.permission)) return 'PENDING';
  if (!prior.outcome.ok) return terminalRefusals.has(prior.outcome.code) ? 'REJECTED' : 'PENDING';
  const value = op.output.strict().parse(prior.outcome.value);
  // A service reconciling its own records under this same lease may require
  // the original result reference to agree with the current domain record.
  if (validate && validate(value) !== true) throw new ServiceError('UNAVAILABLE');
  return 'CONFIRMED';
}

async function journal(state: Records, call: GatewayCall, op: Operation) {
  const { operation, operationId } = call;
  const { key, binding, prior } = await readReceipt(state, operation, operationId!, 'dispatch');
  const digest = receiptHash(state, [key, op.path, call.input]);
  if (prior) {
    if (digest !== prior.digest) throw new ServiceError('IDEMPOTENCY_CONFLICT');
    return { prior: prior.outcome };
  }

  return {
    async save(outcome: Outcome<unknown>) {
      const stored: Outcome<unknown> = outcome.ok && singleUse.has(call.domain + '.' + operation)
        ? { ok: false, code: 'UNKNOWN_OUTCOME' } : outcome;
      const ciphertext = state.seal('service-runtime-v1', { key, binding, digest, outcome: stored });
      const saved = await state.client.query(
        `INSERT INTO idempotency (operation, operation_id, request_digest, outcome)
           VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT DO NOTHING`,
        [operation, operationId, digest, JSON.stringify({ v: 1, ciphertext })],
      );
      if (saved.rowCount !== 1) throw new ServiceError('FORBIDDEN');
      await putRecord(state, bindingCollection, key, binding);
    },
  };
}

// Only deliberate business decisions may retain attempt counters, lockouts and expiries.
// Adapter faults, uncertain effects, malformed output and transaction errors must roll back.
const refusals = new Set<ErrorCode>([...terminalRefusals, 'UNAUTHENTICATED', 'IDEMPOTENCY_CONFLICT']);

export async function execute<S extends Service>(
  state: DurableContext, records: Records, discard: () => void, call: GatewayCall, op: Operation, command: boolean,
  build: (state: DurableContext) => S, options: PostgresServiceOptions<S>,
): Promise<Outcome<unknown>> {
  const entry = command ? await journal(records, call, op) : undefined;
  if (entry?.prior) {
    if (!entry.prior.ok) return entry.prior;
    if (singleUse.has(call.domain + '.' + call.operation)) throw new ServiceError('UNKNOWN_OUTCOME');
    const value = op.output.strict().parse(entry.prior.value);
    if (options.checkReplay) {
      await options.checkReplay(build(state), structuredClone(call), structuredClone(value), state);
    }
    return { ok: true, value };
  }
  // Preserve the outer lock and caller binding while undoing an incomplete business action.
  await records.client.query('SAVEPOINT rmz_domain_action');
  const instance = build(state);
  let result: Outcome<unknown>;
  try {
    const raw = await instance.dispatch(structuredClone(call));
    const output = op.output.strict().safeParse(raw);
    if (!output.success) throw new ServiceError(command ? 'UNKNOWN_OUTCOME' : 'INTERNAL');
    result = { ok: true, value: output.data };
  } catch (error) {
    if (!(error instanceof ServiceError) || !refusals.has(error.code)) throw error;
    if (!command || options.keepRefusal?.(structuredClone(call), error.code) !== true) {
      await records.client.query('ROLLBACK TO SAVEPOINT rmz_domain_action');
      discard();
    }
    result = { ok: false, code: error.code };
  }
  await records.client.query('RELEASE SAVEPOINT rmz_domain_action');
  await entry?.save(result);
  return result;
}
