import { createHash } from 'node:crypto';
import { id } from '@rmz/contracts/core';
import { domain as identity } from '@rmz/contracts/identity-and-tenancy';
import { domain as payments } from '@rmz/contracts/payments-and-finance';
import { ServiceError, type DurableContext } from '@rmz/service-runtime';
import type { createService } from './index.ts';

type Local = ReturnType<typeof createService>;
type Notice = Parameters<Local['onFunding']>[1] | Parameters<Local['onDeparture']>[1];

// The trusted transport supplies a verified producer and tower. Each affected tower
// and both owners must independently observe an offboarding event exactly once.
export async function firstDelivery(state: DurableContext, notice: Notice) {
  // A direct lookup by booking ID may also be requested without a transport receipt.
  if (notice.eventId === undefined) return true;
  if (!id.safeParse(notice.eventId).success) throw new ServiceError('INVALID_INPUT');
  const type = notice.type;
  const source = type === 'funding.confirmed' || type === 'funding.reversed' ? payments : identity;
  const parsed = type === 'funding.confirmed' || type === 'funding.reversed'
    ? payments.emits[type].safeParse(notice.data)
    : type === 'identity.grant.revoked' || type === 'identity.employee.offboarded'
    ? identity.emits[type].safeParse(notice.data) : undefined;
  if (!parsed?.success) throw new ServiceError('INVALID_INPUT');
  const { client, actor } = state;
  const reference = [actor.role + '/' + actor.resource, '/services/' + source.name, notice.eventId];
  const digest = createHash('sha256').update(JSON.stringify([type, parsed.data])).digest('hex');
  const result = await client.query(`INSERT INTO processed_events(consumer,source,event_id,payload_digest)
    VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [...reference, digest]);
  if (result.rowCount === 1) return true;
  const prior = await client.query(`SELECT payload_digest FROM processed_events
    WHERE consumer=$1 AND source=$2 AND event_id=$3`, reference);
  if (prior.rowCount !== 1 || prior.rows[0].payload_digest !== digest) throw new ServiceError('CONFLICT');
  return false;
}
