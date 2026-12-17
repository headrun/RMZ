import { createHash, randomUUID } from 'node:crypto';
import { authority, id, instant, revision, type Authority, type Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/notifications';
import { withRecords, withRecordsOnClient, type Records } from '@rmz/db-core';
import {
  createEventStore, EventStoreError, parseEvent, type Delivery, type Event, type Verify,
} from '@rmz/event-store';
import type { Pool } from 'pg';
import { arrivalStatus, importArrival } from './delivery.ts';

type Arrival = Extract<Event, { type: 'visitor.arrival-confirmed' }>;
export type ReceptionProof = Arrival['data'] & {
  tenant: string;
  campus: string;
  resource: string;
  checkpoint: 'RECEPTION';
  version: number;
  grantId: string;
  grantVersion: number;
};

export interface PostgresArrivalOptions {
  pool: Pool;
  digestKey: Uint8Array;
  verify: Verify;
  /** Read the committed receipt via Visitors under independent service authority. */
  confirmArrival: (event: Arrival) => Promise<ReceptionProof | null>;
  /** Resolve current host grant, purpose and notification deadline on the writer. */
  eligibleUntil: (proof: Readonly<ReceptionProof>) => Promise<string | null>;
}

const producer = 'visitors-and-parcels';
const role = 'notification-worker';
const permission = 'events.consume';

function requireAccess(allowed: unknown): asserts allowed {
  if (allowed !== true) throw new EventStoreError('FORBIDDEN');
}

function identity(proof: ReceptionProof) {
  const { tenant, campus, resource, visitId, memberId, hostId } = proof;
  const business = createHash('sha256').update(JSON.stringify([visitId, memberId, hostId])).digest('hex');
  return [tenant, campus, resource, visitId, memberId, hostId, business];
}

async function readIntent(records: Records, proof: ReceptionProof) {
  const result = await records.client.query<{
    id: string; provider_key: string; origin_grant_id: string; origin_grant_version: string;
  }>(`SELECT id, provider_key, origin_grant_id, origin_grant_version FROM notification_messages
      WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3 AND visit_id=$4 AND member_id=$5
        AND recipient_id=$6 AND business_key=$7 AND recipient_role='employee'
        AND source_service='visitors-and-parcels' AND purpose='HOST_ARRIVAL'`, identity(proof));
  const row = result.rows[0];
  if (!row) return undefined;
  if (row.id !== proof.arrivalId) throw new EventStoreError('EVENT_CONFLICT');
  requireAccess(row.origin_grant_id === proof.grantId && Number(row.origin_grant_version) === proof.grantVersion);
  return domain.operations.getNotificationStatus.output.parse(
    arrivalStatus(records, proof, identity(proof)[6], row.provider_key));
}

/** Only the intent, inbox receipt and audit are committed here. A provider can run after commit. */
export function createPostgresArrivalConsumer(options: PostgresArrivalOptions) {
  const { pool, verify, confirmArrival, eligibleUntil } = options;
  const digestKey = Buffer.from(options.digestKey);

  async function prepare(verified: Authority, delivery: Delivery) {
    const actor = authority.parse(verified);
    requireAccess(delivery.producer === producer && delivery.resource === actor.resource &&
      actor.role === role && actor.permissions.includes(permission));
    const event = parseEvent(producer, actor, delivery.event);
    requireAccess(event.type === 'visitor.arrival-confirmed' && event.subject === event.data.memberId);
    requireAccess(await verify(structuredClone(actor), permission));
    const receipt = structuredClone(await confirmArrival(structuredClone(event)));
    const { arrivalId, visitId, memberId, hostId } = event.data;
    requireAccess(receipt && receipt.tenant === actor.tenant && receipt.campus === actor.campus &&
      receipt.resource === actor.resource && receipt.checkpoint === 'RECEPTION' &&
      receipt.arrivalId === arrivalId && receipt.visitId === visitId && receipt.memberId === memberId &&
      receipt.hostId === hostId && receipt.version === event.entityversion &&
      id.safeParse(receipt.grantId).success && revision.safeParse(receipt.grantVersion).success);

    // Project only the opaque references needed for a later, independently authorised claim.
    const proof: ReceptionProof = {
      tenant: actor.tenant, campus: actor.campus, resource: actor.resource,
      arrivalId, visitId, memberId, hostId, checkpoint: 'RECEPTION', version: event.entityversion,
      grantId: receipt.grantId, grantVersion: receipt.grantVersion,
    };

    // The store invokes this before checkout, after any inbox lock wait and before commit.
    // A shortened deadline or lost eligibility rolls back the full transaction.
    let deadline: string | undefined;
    const check: Verify = async (worker, requested) => {
      if (await verify(worker, requested) !== true) return false;
      const expiry = await eligibleUntil(structuredClone(proof));
      if (!expiry || !instant.safeParse(expiry).success || Date.parse(expiry) <= Date.now()) return false;
      deadline ??= expiry;
      return Date.parse(deadline) <= Date.parse(expiry) && Date.parse(deadline) > Date.now();
    };
    return { actor, event, proof, check, expiresAt: () => deadline };
  }

  async function consume(worker: Authority, delivery: Delivery) {
    const { actor, event, proof, check, expiresAt } = await prepare(worker, delivery);
    const inbox = createEventStore({
      service: domain.name, consumerRole: role, pool, digestKey, verify: check,
    });
    const result = await inbox.consume(actor, { producer, resource: actor.resource, event }, client =>
      withRecordsOnClient(client, actor, domain.name, digestKey, async records => {
        const providerKey = randomUUID();
        const deadline = expiresAt();
        requireAccess(deadline !== undefined);
        const inserted = await client.query<{ recorded_at: Date }>(
          `INSERT INTO notification_messages
            (tenant_id, campus_id, resource_id, visit_id, member_id, recipient_id, business_key,
             id, provider_key, origin_grant_id, origin_grant_version, expires_at,
             source_service, purpose, recipient_role, state)
           SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::timestamptz,
             'visitors-and-parcels','HOST_ARRIVAL','employee','QUEUED'
           WHERE $12::timestamptz > clock_timestamp()
           ON CONFLICT DO NOTHING RETURNING recorded_at`,
          [...identity(proof), proof.arrivalId, providerKey, proof.grantId, proof.grantVersion, deadline]);
        if (inserted.rowCount === 1) {
          importArrival(records, proof, {
            id: proof.arrivalId, state: 'QUEUED', version: 1, recordedAt: inserted.rows[0].recorded_at.toISOString(),
          }, identity(proof)[6], providerKey, deadline);
          return 'APPLIED' as const;
        }
        // New event IDs can refer to an existing arrival. A different tuple, hidden row
        // or colliding notification ID cannot be acknowledged as an equivalent effect.
        if (!await readIntent(records, proof)) throw new EventStoreError('EVENT_CONFLICT');
        return 'STALE' as const;
      }));
    // The inbox skips the effect on redelivery. Acknowledge it only if the original
    // grant and the canonical lifecycle row are still present and consistent.
    if (result === 'DUPLICATE' && !await read(actor, proof, check)) throw new EventStoreError('EVENT_CONFLICT');
    return result;
  }

  async function read(actor: Authority, proof: ReceptionProof, check: Verify) {
    return withRecords(pool, actor, domain.name, digestKey, async records => {
      const result = await readIntent(records, proof);
      requireAccess(await check(structuredClone(actor), permission));
      return result;
    });
  }

  /** Check the scoped business result after an uncertain commit. Redeliver the original event for ACK. */
  async function lookup(worker: Authority, delivery: Delivery): Promise<Output<'getNotificationStatus'> | undefined> {
    const { actor, proof, check } = await prepare(worker, delivery);
    requireAccess(await check(structuredClone(actor), permission));
    return read(actor, proof, check);
  }

  return { consume, lookup };
}
