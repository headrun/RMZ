import { authority, type Authority } from '@rmz/contracts/core';
import { withScope, type PoolClient } from '@rmz/db-core';
import { ServiceError, type PersistenceOptions } from '@rmz/service-runtime';
import { conflict, deny, inArea, lookup, type Area, type Job, type Options, type Progress } from './model.ts';

interface Row {
  tenant_id: string; campus_id: string; delivery_id: string; order_id: string; outlet_id: string;
  customer_id: string; destination_id: string; state: Job['state']; version: string;
  runner_id: string | null; runner_shift_id: string; runner_grant_id: string; runner_grant_version: string;
  incoming_runner_id: string | null; incoming_shift_id: string; incoming_grant_id: string; incoming_grant_version: string;
  failure_reason: Job['reason'] | null;
  created_at: Date; updated_at: Date; picked_up_at: Date | null;
}

// The SQL row and its server-generated timestamps are authoritative. Rebuild indexes
// from these same objects so capacity and version comparisons survive a restart.
function job(row: Row): Job {
  return {
    tenant: row.tenant_id, campus: row.campus_id, outletId: row.outlet_id,
    id: row.delivery_id, orderId: row.order_id, customerId: row.customer_id, destinationId: row.destination_id,
    state: row.state, version: Number(row.version), reason: row.failure_reason ?? undefined,
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    pickedUpAt: row.picked_up_at?.toISOString(),
    holder: row.runner_id ? {
      principal: row.runner_id, shiftId: row.runner_shift_id,
      grantId: row.runner_grant_id, grantVersion: Number(row.runner_grant_version),
    } : undefined,
    incoming: row.incoming_runner_id ? {
      principal: row.incoming_runner_id, shiftId: row.incoming_shift_id,
      grantId: row.incoming_grant_id, grantVersion: Number(row.incoming_grant_version),
    } : undefined,
  };
}

export async function loadJobs(client: PoolClient, actor: Authority) {
  const rows = await client.query<Row>(
    'SELECT * FROM delivery_jobs WHERE tenant_id=$1 AND campus_id=$2',
    [actor.tenant, actor.campus],
  );
  return rows.rows.map(job);
}

// The caller has checked ownership with Food. Bind just this read to the
// verified order so delivery_scope independently checks the same customer.
// Never project a runner, a destination or a new role onto the employee.
export async function ownProgress(client: PoolClient, actor: Authority, orderId: string): Promise<Progress> {
  const bind = (resource: string) => client.query("SELECT set_config('app.resource_id', $1, true)", [resource]);
  await bind(orderId);
  try {
    const result = await client.query<Pick<Row, 'delivery_id' | 'state' | 'version' | 'updated_at'>>(`
      SELECT delivery_id, state, version, updated_at FROM delivery_jobs
       WHERE tenant_id=$1 AND campus_id=$2 AND outlet_id=$3 AND order_id=$4 AND customer_id=$5`,
    [actor.tenant, actor.campus, actor.resource, orderId, actor.principal]);
    if (result.rowCount !== 1) deny();
    const row = result.rows[0];
    return { id: row.delivery_id, state: row.state, version: Number(row.version), updatedAt: row.updated_at.toISOString() };
  } finally { await bind(actor.resource); }
}

export async function insertJob(client: PoolClient, entry: Job, foodVersion: number) {
  const result = await client.query<Row>(`
    INSERT INTO delivery_jobs (tenant_id,campus_id,delivery_id,order_id,outlet_id,customer_id,destination_id,food_version)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING *`,
  [entry.tenant, entry.campus, entry.id, entry.orderId, entry.outletId, entry.customerId, entry.destinationId, foodVersion]);
  if (result.rowCount !== 1) conflict();
  return job(result.rows[0]);
}

export async function updateJob(client: PoolClient, previous: Job, entry: Job) {
  const { holder, incoming } = entry;
  // A grant at a different campus cannot see the competing row through RLS. The
  // global unique index arbitrates that race and this savepoint keeps refusals usable.
  await client.query('SAVEPOINT delivery_transition');
  try {
    const result = await client.query<Row>(`
      UPDATE delivery_jobs SET state=$5, version=version+1, runner_id=$6,
        runner_shift_id=$7, runner_grant_id=$8, runner_grant_version=$9,
        incoming_runner_id=$10, incoming_shift_id=$11, incoming_grant_id=$12,
        incoming_grant_version=$13, failure_reason=$14
      WHERE tenant_id=$1 AND campus_id=$2 AND delivery_id=$3 AND version=$4
      RETURNING *`, [
      entry.tenant, entry.campus, entry.id, previous.version, entry.state,
      holder?.principal, holder?.shiftId, holder?.grantId, holder?.grantVersion,
      incoming?.principal, incoming?.shiftId, incoming?.grantId, incoming?.grantVersion, entry.reason,
    ]);
    if (result.rowCount !== 1) throw new ServiceError('VERSION_CONFLICT');
    const updated = job(result.rows[0]);
    await client.query('RELEASE SAVEPOINT delivery_transition');
    return updated;
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT delivery_transition');
    await client.query('RELEASE SAVEPOINT delivery_transition');
    if (error && typeof error === 'object' && 'code' in error && error.code === '23505') conflict();
    throw error;
  }
}

// Food can call this while holding its own service lock. Read only the immutable
// proof and avoid taking Delivery's lock in reverse order to order.ready ingestion.
export async function confirmProof(options: Options, persistence: PersistenceOptions,
  ref: Area & { orderId: string }, deliveryId: string, completedAt: string, worker: Authority) {
  const parsed = authority.safeParse(worker);
  const permission = 'runner-delivery.verifyDelivery';
  if (!parsed.success || parsed.data.role !== 'delivery-worker' || !parsed.data.permissions.includes(permission)
    || !inArea(ref, parsed.data) || ref.tenant === 'identity-vault' || ref.campus === 'identity-vault') deny();
  const actor = parsed.data;
  const orderId = ref.orderId;
  async function verify() {
    if (await lookup(() => persistence.verify(structuredClone(actor), permission)) !== true ||
      await lookup(() => options.isCurrent?.(structuredClone(actor))) !== true) deny();
  }
  await verify();
  return withScope(persistence.pool, actor, async client => {
    await verify();
    const result = await client.query<{ completed_at: Date }>(`
      SELECT completed_at FROM delivery_jobs
      WHERE tenant_id=$1 AND campus_id=$2 AND outlet_id=$3 AND order_id=$4 AND delivery_id=$5 AND state='DELIVERED'`,
    [actor.tenant, actor.campus, actor.resource, orderId, deliveryId]);
    await verify();
    return result.rowCount === 1 && result.rows[0].completed_at.toISOString() === completedAt;
  });
}
