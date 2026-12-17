import type { Authority } from '@rmz/contracts/core';
import { withRecordsOnClient, withScope, type PoolClient } from '@rmz/db-core';
import { ServiceError, type PersistenceOptions } from '@rmz/service-runtime';
import { parkingHistory } from './records.ts';

// S04 uses an encrypted record store. Bound hydration before loading any
// ciphertext, under the same lock and login as the owner repository.
async function boundStore(client: PoolClient, worker: Authority) {
  const scope = ['mobility', worker.tenant, worker.campus];
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(scope)]);
  await client.query('SAVEPOINT report_size');
  const binding = await client.query(`
    SELECT set_config('app.service_id',service_id,true),set_config('app.repository',current_user,true)
    FROM rmz_repository_roles WHERE role_name=current_user AND current_user=session_user AND service_id=$1`, [scope[0]]);
  if (binding.rowCount !== 1) throw new ServiceError('FORBIDDEN');
  const { rows: [size] } = await client.query<{ exceeded: boolean }>(
    `SELECT count(*) > 4096 OR coalesce(sum(bytes),0) > 16777216 AS exceeded FROM (
       SELECT octet_length(ciphertext) AS bytes FROM rmz_records
        WHERE service_id=$1 AND tenant_id=$2 AND campus_id=$3 AND collection <> 'rmzRuntimeReceiptBindings'
        LIMIT 4097) AS domain_rows`, scope);
  if (size.exceeded) throw new ServiceError('RATE_LIMITED');
  // Restore the original context for db-core to independently verify the
  // login, grant and key. The outer transaction still owns the lock.
  await client.query('ROLLBACK TO SAVEPOINT report_size');
}

// Count distinct bays occupied during the interval, including stays spanning
// midnight. An old exited stay cannot safely inherit a later reallocation.
export async function usedBays(persistence: Pick<PersistenceOptions, 'pool' | 'key'>,
  worker: Authority, from: Date, until: Date) {
  if (worker.role !== 'mobility-worker' || !worker.permissions.includes('mobility.worker')) {
    throw new ServiceError('FORBIDDEN');
  }
  return withScope(persistence.pool, worker, async client => {
    await boundStore(client, worker);
    return withRecordsOnClient(client, worker, 'mobility', persistence.key, async db => {
      const { parking, bays } = parkingHistory(db);
      if (parking.size > 1000) throw new ServiceError('RATE_LIMITED');
      const used = { FIXED: new Set<string>(), FLEXIBLE: new Set<string>() };
      for (const { view, poolAtEntry } of parking.values()) {
        if (Date.parse(view.enteredAt) >= until.getTime() || view.exitedAt && Date.parse(view.exitedAt) <= from.getTime()) continue;
        const bay = bays.get(view.bayId);
        const pool = poolAtEntry ?? (view.state !== 'EXITED' || bay?.version === 1 ? bay?.pool : undefined);
        if (pool !== 'FIXED' && pool !== 'FLEXIBLE') throw new ServiceError('UNAVAILABLE');
        used[pool].add(view.bayId);
      }
      return { fixedBaysUsed: used.FIXED.size, flexibleBaysUsed: used.FLEXIBLE.size };
    });
  });
}
