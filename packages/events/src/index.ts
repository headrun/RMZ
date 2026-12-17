import { createHmac } from 'node:crypto';
import { commandHeaders, type Authority, type Input } from '@rmz/contracts';
import { withScope } from '@rmz/db-core';
import type { PoolClient } from 'pg';
import {
  canonical, ensure, EventStoreError, parseEvent, payloadDigest, prepare, receipt, requireAccess, service,
  type CommandName, type Event, type Publication, type Receipt, type ServiceName,
} from './contracts.ts';
import { audit, bind, type Binding } from './scope.ts';

export { EventStoreError, parseEvent } from './contracts.ts';
export type { Event, Publication, Receipt, ServiceName, CommandName } from './contracts.ts';
export type { Binding, Verify } from './scope.ts';
export { createPublisher } from './publisher.ts';

export interface Command<K extends CommandName> {
  operation: K;
  operationId: string;
  correlationId: string;
  input: Input<K>;
}
export interface Commit {
  receipt: Receipt;
  events: readonly Publication[];
}
export type Mutation<K extends CommandName> = (client: PoolClient, input: Input<K>) => Promise<Commit>;
export interface Delivery {
  /** Set by the authenticated transport, independently of the message body. */
  producer: ServiceName;
  resource: string;
  event: unknown;
}
export type Consume = (client: PoolClient, event: Event) => Promise<'APPLIED' | 'STALE' | 'GAP'>;

/**
 * Callbacks use the supplied transaction client for domain writes. Never commit, release
 * or invoke a provider inside a callback. Publication and acknowledgement follow commit.
 */
export function createEventStore(options: Binding & { digestKey: Uint8Array; consumerRole?: string }) {
  const binding = { ...options };
  const owner = service(binding.service);
  ensure(binding.digestKey instanceof Uint8Array && binding.digestKey.length >= 32);
  const consumerRole = binding.consumerRole ?? 'event-consumer';
  ensure(/^[a-z][a-z-]*-(?:consumer|worker|recovery)$/.test(consumerRole));
  const secret = Buffer.from(binding.digestKey);
  const hmac = (value: unknown) => createHmac('sha256', secret).update(canonical(value)).digest('hex');

  async function command<K extends CommandName>(
    verified: Authority, request: Omit<Command<K>, 'input'> & { input?: Input<K> }, mutate?: Mutation<K>,
  ): Promise<{ receipt: Receipt; replayed: boolean } | undefined> {
    const { operation, operationId, correlationId } = request;
    ensure(Object.hasOwn(owner.operations, operation));
    const op = owner.operations[operation];
    ensure(op.method === 'POST' && op.permission === owner.name + '.' + operation);
    const { actor, check } = bind(binding, verified, op.permission);
    ensure(commandHeaders.safeParse({
      'x-tenant-id': actor.tenant, 'x-campus-id': actor.campus,
      'x-correlation-id': correlationId, 'idempotency-key': operationId,
    }).success);
    const input = mutate || request.input !== undefined ? op.input.safeParse(request.input) : undefined;
    ensure(!input || input.success);
    const key = [actor.tenant, actor.campus, actor.principal, actor.grantId, actor.role,
      actor.resource, operation, operationId];
    const digest = input && hmac(['request', key, input.data]);
    const session = hmac(['session', key, actor.sessionId]);
    await check();
    return withScope(binding.pool, actor, async client => {
      // A waiting transaction sees the winner in its next READ COMMITTED statement.
      // Serialize even a missing key, without committing an intermediate placeholder.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [canonical(key)]);
      const prior = await client.query<{ request_digest: string; outcome: { session: string; receipt: Receipt } }>(
        `SELECT request_digest, outcome FROM idempotency
          WHERE tenant_id=$1 AND campus_id=$2 AND actor_id=$3 AND grant_id=$4 AND role_id=$5
            AND resource_id=$6 AND operation=$7 AND operation_id=$8`, key);
      await check();
      const row = prior.rows[0];
      if (row) {
        requireAccess(row.outcome.session === session);
        if (digest && row.request_digest !== digest) throw new EventStoreError('IDEMPOTENCY_CONFLICT');
        return { replayed: true, receipt: receipt(row.outcome.receipt) };
      }
      if (!mutate || !input) return undefined;
      const result = await mutate(client, input.data as Input<K>);
      const outcome = { session, receipt: receipt(result.receipt) };
      const inserted = await client.query(`INSERT INTO idempotency(operation, operation_id, request_digest, outcome)
        VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [operation, operationId, digest, outcome]);
      // A changed grant version or duty can hide the old receipt under forced RLS.
      requireAccess(inserted.rowCount === 1);
      for (const item of result.events) {
        const event = prepare(binding.service, actor, item, correlationId, operationId);
        const written = await client.query(
          'INSERT INTO outbox_events(business_key, envelope) VALUES ($1,$2) ON CONFLICT DO NOTHING',
          [item.businessKey, event]);
        if (!written.rowCount) throw new EventStoreError('EVENT_CONFLICT');
      }
      await audit(client, binding.service, operation, operationId, outcome.receipt.state, outcome.receipt.resultId);
      await check();
      return { replayed: false, receipt: outcome.receipt };
    });
  }

  async function consume(verified: Authority, delivery: Delivery, apply: Consume) {
    const { actor, check } = bind(binding, verified, 'events.consume', consumerRole);
    requireAccess(delivery.resource === actor.resource);
    const event = parseEvent(delivery.producer, actor, delivery.event);
    requireAccess(owner.consumes.includes(event.type));
    const digest = payloadDigest(event);
    const identity = [owner.name, event.source, event.id];
    await check();
    return withScope(binding.pool, actor, async client => {
      const inserted = await client.query(`INSERT INTO processed_events(consumer, source, event_id, payload_digest)
        VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [...identity, digest]);
      await check();
      if (!inserted.rowCount) {
        const prior = await client.query<{payload_digest: string}>(`SELECT payload_digest FROM processed_events
          WHERE consumer=$1 AND source=$2 AND event_id=$3`, identity);
        // Never assume a hidden receipt from a different worker is a matching payload.
        if (!prior.rowCount) throw new EventStoreError('INBOX_RECONCILIATION');
        if (prior.rows[0].payload_digest !== digest) throw new EventStoreError('EVENT_CONFLICT');
        return 'DUPLICATE' as const;
      }
      const result = await apply(client, event);
      if (result === 'GAP') throw new EventStoreError('SEQUENCE_GAP');
      ensure(result === 'APPLIED' || result === 'STALE');
      await audit(client, binding.service, event.type, event.id, result, event.subject);
      await check();
      return result;
    });
  }
  return {
    async execute<K extends CommandName>(actor: Authority, request: Command<K>, mutate: Mutation<K>) {
      ensure(typeof mutate === 'function');
      const result = await command(actor, request, mutate);
      ensure(result);
      return result;
    },
    lookup: <K extends CommandName>(actor: Authority, request: Omit<Command<K>, 'input'> & { input?: Input<K> }) =>
      command(actor, request),
    consume,
  };
}
