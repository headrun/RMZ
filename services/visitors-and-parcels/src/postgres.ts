import { createHash, randomUUID } from 'node:crypto';
import { authority, revision, type Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/visitors-and-parcels';
import { UnknownCommitError, withScope } from '@rmz/db-core';
import { createEventStore, EventStoreError, parseEvent, type Verify } from '@rmz/event-store';
import { ServiceError, type GatewayCall } from '@rmz/service-runtime';
import { DatabaseError, type Pool, type PoolClient } from 'pg';
import { ensure, scope, version, type Input, type Output, type Scope, type Validation } from './common.ts';

type Host = { host_id: string; employment_id: string; host_grant_id: string };
type Member = Host & {
  state: string; version: string; guest_id: string; entitlement_id: string;
  arrival_confirmation_mode: string; started: boolean; expired: boolean;
};
type Arrival = Host & {
  id: string; visit_id: string; member_id: string; version: string; confirmed_at: Date; state: string;
};
type CheckIn = Input<'checkInVisitor'>;
const checkIn = domain.operations.checkInVisitor;
const status = domain.operations.getVisitorOperationStatus;
const eventType = 'visitor.arrival-confirmed';

export interface PostgresReceptionOptions {
  pool: Pool;
  digestKey: Uint8Array;
  verify: Verify;
  // Read-only authoritative lookups. No pass redemption, partner calls or delivery inside the transaction.
  resolveVisitorValidation: (request: Scope & { authority: Authority; validationId: string }) =>
    Validation | undefined | Promise<Validation | undefined>;
  resolveHostGrantVersion: (host: Scope & {
    resource: string; hostId: string; employmentId: string; grantId: string;
  }) => number | undefined | Promise<number | undefined>;
}

const lockMember = `SELECT m.state, m.version, m.guest_id, m.entitlement_id, m.arrival_confirmation_mode,
       v.host_id, v.employment_id, v.host_grant_id, v.starts_at <= clock_timestamp() AS started,
       v.ends_at <= clock_timestamp() AS expired
  FROM visit_members m JOIN visits v ON (v.tenant_id,v.campus_id,v.id)=(m.tenant_id,m.campus_id,m.visit_id)
 WHERE m.tenant_id=$1 AND m.campus_id=$2 AND m.resource_id=$3 AND m.visit_id=$4 AND m.id=$5
 FOR UPDATE OF m`;

// Read the immutable receipt in a new statement after acquiring the lock. A concurrent
// receptionist's insert can be invisible in the original statement's READ COMMITTED snapshot.
async function readArrival(client: PoolClient, actor: Authority, visitId: string, memberId: string) {
  const result = await client.query<Arrival>(`SELECT a.id, a.visit_id, a.member_id, a.confirmed_at, a.version,
       a.host_id, v.employment_id, v.host_grant_id, m.state
    FROM visit_arrivals a
    JOIN visit_members m ON (m.tenant_id,m.campus_id,m.id)=(a.tenant_id,a.campus_id,a.member_id)
    JOIN visits v ON (v.tenant_id,v.campus_id,v.id)=(a.tenant_id,a.campus_id,a.visit_id)
   WHERE a.tenant_id=$1 AND a.campus_id=$2 AND a.resource_id=$3
     AND a.visit_id=$4 AND a.member_id=$5 AND a.source='RECEPTION'`,
  [actor.tenant, actor.campus, actor.resource, visitId, memberId]);
  const row = result.rows[0];
  ensure(row && (row.state === 'ARRIVED' || row.state === 'CHECKED_OUT'));
  return row;
}

function output(receipt: Arrival): Output<'checkInVisitor'> {
  return checkIn.output.parse({
    id: receipt.visit_id, memberId: receipt.member_id, state: 'ARRIVED',
    arrivalId: receipt.id, version: Number(receipt.version), confirmedAt: receipt.confirmed_at.toISOString(),
  });
}

function translate(error: unknown): never {
  if (error instanceof ServiceError) throw error;
  if (error instanceof UnknownCommitError) throw new ServiceError('UNKNOWN_OUTCOME');
  if (error instanceof EventStoreError) {
    if (error.code === 'INVALID_INPUT' || error.code === 'FORBIDDEN' || error.code === 'IDEMPOTENCY_CONFLICT') {
      throw new ServiceError(error.code);
    }
    throw new ServiceError('CONFLICT');
  }
  if (error instanceof DatabaseError && ['23514', '23505'].includes(error.code ?? '')) throw new ServiceError('CONFLICT');
  throw new ServiceError('UNAVAILABLE');
}

/** Bind directly to a gateway operation. The event store is the only command journal for this path. */
export function createPostgresReception(options: PostgresReceptionOptions) {
  const { pool, verify, resolveHostGrantVersion, resolveVisitorValidation } = options;
  const store = createEventStore({ service: domain.name, pool, verify, digestKey: options.digestKey });

  async function current(actor: Authority, permission: string) {
    ensure(actor.permissions.includes(permission) && await verify(structuredClone(actor), permission) === true);
  }
  async function activeHost(actor: Authority, row: Host) {
    const grantVersion = await resolveHostGrantVersion({
      ...scope(actor), resource: actor.resource, hostId: row.host_id, employmentId: row.employment_id, grantId: row.host_grant_id,
    });
    ensure(grantVersion !== undefined && revision.safeParse(grantVersion).success);
    return grantVersion;
  }
  async function confirm(actor: Authority, input: CheckIn, operationId: string, correlationId: string) {
    const { id, memberId, validationId } = input;
    let committed: Output<'checkInVisitor'> | undefined;
    const result = await store.execute(actor, { operation: 'checkInVisitor', operationId, correlationId, input },
      async client => {
        const args = [actor.tenant, actor.campus, actor.resource, id, memberId];
        const member = (await client.query<Member>(lockMember, args)).rows[0];
        ensure(member && member.arrival_confirmation_mode === 'RECEPTION_REQUIRED');
        ensure(member.state === 'EXPECTED' || member.state === 'ARRIVED');
        ensure(member.started);
        ensure(!member.expired, 'EXPIRED');
        await current(actor, checkIn.permission);
        const hostVersion = await activeHost(actor, member);
        const scan = await resolveVisitorValidation({ ...scope(actor), authority: structuredClone(actor), validationId });
        ensure(scan && scan.kind === 'VISITOR' && scan.purpose === 'RECEPTION' && scan.readerId === actor.resource
          && scan.memberId === memberId && scan.entitlementId === member.entitlement_id && scan.scanId);
        if (member.state === 'ARRIVED') {
          committed = output(await readArrival(client, actor, id, memberId));
          return { receipt: { resultId: committed.arrivalId, state: committed.state, version: committed.version }, events: [] };
        }
        const previous = Number(member.version);
        version(previous, input.expectedVersion);
        version(previous, scan.version);
        const arrivalId = randomUUID();
        // The migration's trigger advances exactly one EXPECTED member or aborts this transaction.
        const insert = await client.query<{ confirmed_at: Date }>(`INSERT INTO visit_arrivals
          (tenant_id,campus_id,resource_id,visit_id,member_id,id,guest_id,host_id,arrival_confirmation_mode,
           source,validation_id,operator_id,shift_id,confirmed_at,version)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'RECEPTION',$10,$11,$12,clock_timestamp(),$13)
          RETURNING confirmed_at`,
        [...args, arrivalId, member.guest_id, member.host_id, member.arrival_confirmation_mode,
          validationId, actor.principal, actor.shiftId, previous + 1]);
        const visit = await client.query(`UPDATE visits SET version=version+1
          WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3 AND id=$4`, args.slice(0, 4));
        ensure(visit.rowCount === 1, 'CONFLICT');
        // Updating shared group progress can wait behind another guest. Fence host turnover as well as desk turnover.
        ensure(await activeHost(actor, member) === hostVersion);
        committed = checkIn.output.parse({
          id, memberId, arrivalId, state: 'ARRIVED', version: previous + 1,
          confirmedAt: insert.rows[0].confirmed_at.toISOString(),
        });
        const businessKey = createHash('sha256').update(JSON.stringify([id, member.guest_id, member.host_id])).digest('hex');
        return {
          receipt: { resultId: arrivalId, state: committed.state, version: committed.version },
          events: [{
            type: eventType, subject: memberId, entityVersion: committed.version, businessKey,
            data: { visitId: id, memberId, hostId: member.host_id, arrivalId },
          }],
        };
      });
    if (committed) return committed;

    // Same authenticated operation after restart. Do not replay a proof or mint another event.
    return withScope(pool, actor, async client => {
      const row = await readArrival(client, actor, id, memberId);
      ensure(row.state === 'ARRIVED' && row.id === result.receipt.resultId && Number(row.version) === result.receipt.version);
      await activeHost(actor, row);
      await current(actor, checkIn.permission);
      return output(row);
    });
  }

  async function dispatch(call: GatewayCall) {
    try {
      ensure(call.domain === domain.name, 'NOT_FOUND');
      const parsed = authority.safeParse(call.authority);
      ensure(parsed.success, 'UNAUTHENTICATED');
      const actor = parsed.data;
      ensure(actor.tenant === call.tenant && actor.campus === call.campus && actor.role === 'reception' && actor.shiftId);
      if (call.operation === 'checkInVisitor') {
        const command = checkIn.input.safeParse(call.input);
        ensure(command.success && call.operationId, 'INVALID_INPUT');
        return await confirm(actor, command.data, call.operationId, call.correlationId);
      }
      ensure(call.operation === 'getVisitorOperationStatus', 'NOT_FOUND');
      const request = status.input.safeParse(call.input);
      ensure(request.success, 'INVALID_INPUT');
      await current(actor, status.permission);
      const record = await store.lookup(actor, {
        operation: 'checkInVisitor', operationId: request.data.id, correlationId: call.correlationId,
      });
      // A hidden or absent row is not evidence that a command never reached ingress.
      ensure(record, 'UNKNOWN_OUTCOME');
      await current(actor, status.permission);
      return status.output.parse({ outcome: {
        state: 'COMMITTED', resultId: record.receipt.resultId, version: record.receipt.version,
      } });
    } catch (error) {
      translate(error);
    }
  }

  /** Private S02 handoff. Its subscriber authenticates the envelope's transport before this lookup. */
  async function confirmArrival(raw: unknown, worker: Authority) {
    try {
      const parsed = authority.safeParse(worker);
      ensure(parsed.success && parsed.data.role === 'visit-worker');
      const actor = parsed.data;
      await current(actor, 'events.consume');
      const event = parseEvent(domain.name, actor, raw);
      ensure(event.type === eventType && event.subject === event.data.memberId);
      const { memberId, visitId, hostId, arrivalId } = event.data;
      return await withScope(pool, actor, async client => {
        const row = await readArrival(client, actor, visitId, memberId);
        ensure(row.id === arrivalId && row.host_id === hostId && Number(row.version) === event.entityversion);
        const grantVersion = await activeHost(actor, row);
        await current(actor, 'events.consume');
        return {
          ...scope(actor), resource: actor.resource, visitId, memberId, hostId, arrivalId,
          checkpoint: 'RECEPTION' as const, version: event.entityversion, grantId: row.host_grant_id, grantVersion,
        };
      });
    } catch (error) {
      translate(error);
    }
  }
  return { dispatch, confirmArrival };
}
