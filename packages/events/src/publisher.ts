import { id, revision, type Authority } from '@rmz/contracts';
import { withScope } from '@rmz/db-core';
import { ensure, EventStoreError, parseEvent, service, type Event } from './contracts.ts';
import { audit, bind, type Binding } from './scope.ts';

type Lease = { event_id: string; envelope: unknown; version: string; attempts: number };
type Replay = { eventId: string; expectedVersion: number; caseId: string };
type Send = (event: Event, resource: string) => Promise<'ACK'>;
export type PublishResult = 'IDLE' | 'PUBLISHED' | 'RETRY' | 'DEAD_LETTER';

/**
 * Lease an immutable event with a version fence. Publish outside the database transaction.
 * A worker lost after the external ACK causes redelivery with the original event identity.
 */
export function createPublisher(options: Binding, policy: {
  maxAttempts?: number; leaseMs?: number; backoffMs?: number;
} = {}) {
  const binding = { ...options };
  const owner = service(binding.service);
  const source = '/services/' + owner.name;
  const { maxAttempts = 5, leaseMs = 30_000, backoffMs = 1_000 } = policy;
  ensure([maxAttempts, leaseMs, backoffMs].every(n => Number.isSafeInteger(n) && n >= 1)
    && maxAttempts <= 50 && leaseMs <= 600_000 && backoffMs <= 60_000);
  const publisher = (worker: Authority, permission: string) => bind(binding, worker, permission, 'outbox-publisher');

  async function publishNext(worker: Authority, send: Send): Promise<PublishResult> {
    const { actor, check } = publisher(worker, 'events.publish');
    await check();
    const lease = await withScope(binding.pool, actor, async client => {
      const row = await client.query<Lease>(`WITH due AS (
        SELECT event_id FROM outbox_events
        WHERE source=$1 AND published_at IS NULL AND attempts < $2 AND next_attempt_at <= clock_timestamp()
        ORDER BY next_attempt_at, event_id LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE outbox_events o SET attempts=o.attempts+1, version=o.version+1,
        next_attempt_at=clock_timestamp() + $3 * interval '1 millisecond'
      FROM due WHERE o.source=$1 AND o.event_id=due.event_id
      RETURNING o.event_id, o.envelope, o.version, o.attempts`, [source, maxAttempts, leaseMs]);
      await check();
      return row.rows[0];
    });
    if (!lease) return 'IDLE';
    await check();
    let ack = false;
    try {
      const event = parseEvent(binding.service, actor, lease.envelope);
      ack = await send(event, actor.resource) === 'ACK';
    } catch {
      // Never persist exception details or replace the event. Consumers deduplicate after an ambiguous send.
    }
    const terminal = lease.attempts >= maxAttempts;
    const delay = terminal ? 0 : Math.min(60_000, backoffMs * 2 ** (lease.attempts - 1));
    return withScope(binding.pool, actor, async client => {
      await check();
      const result = await client.query(`UPDATE outbox_events SET version=version+1,
        published_at=CASE WHEN $4::boolean THEN clock_timestamp() END,
        next_attempt_at=clock_timestamp() + $5 * interval '1 millisecond'
        WHERE source=$1 AND event_id=$2 AND version=$3 AND published_at IS NULL
          AND next_attempt_at > clock_timestamp()`, [source, lease.event_id, lease.version, ack, delay]);
      if (result.rowCount !== 1) throw new EventStoreError('STALE_LEASE');
      return ack ? 'PUBLISHED' : terminal ? 'DEAD_LETTER' : 'RETRY';
    });
  }

  async function deadLetters(worker: Authority) {
    const { actor, check } = publisher(worker, 'events.replay');
    await check();
    return withScope(binding.pool, actor, async client => {
      const result = await client.query<Pick<Lease, 'event_id' | 'attempts' | 'version'>>(
        `SELECT event_id, attempts, version FROM outbox_events WHERE source=$1 AND published_at IS NULL
          AND attempts >= $2 AND next_attempt_at <= clock_timestamp() ORDER BY next_attempt_at, event_id LIMIT 100`,
        [source, maxAttempts]);
      await check();
      return result.rows.map(row => ({ eventId: row.event_id, attempts: row.attempts, version: Number(row.version) }));
    });
  }

  async function replay(worker: Authority, request: Replay) {
    const { actor, check } = publisher(worker, 'events.replay');
    const { eventId, expectedVersion, caseId } = request;
    ensure(id.safeParse(eventId).success && revision.safeParse(expectedVersion).success && id.safeParse(caseId).success);
    await check();
    await withScope(binding.pool, actor, async client => {
      const result = await client.query(
        `UPDATE outbox_events SET attempts=0, version=version+1, next_attempt_at=clock_timestamp()
          WHERE source=$1 AND event_id=$2 AND version=$3 AND published_at IS NULL
            AND attempts >= $4 AND next_attempt_at <= clock_timestamp()`, [source, eventId, expectedVersion, maxAttempts]);
      if (result.rowCount !== 1) throw new EventStoreError('VERSION_CONFLICT');
      await audit(client, binding.service, 'events.replay', caseId, 'REQUEUED', eventId);
      await check();
    });
  }

  return { publishNext, deadLetters, replay };
}
