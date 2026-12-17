import type { Pool } from '@rmz/db-core';
import type { ServiceName } from './registry.ts';

// Read only catalog and login metadata. Business rows always require db-core's
// transaction-local tenant, campus and actor context, including on replay.
const probe = `
  SELECT binding.service_id
    FROM public.rmz_repository_roles binding
    JOIN pg_catalog.pg_roles login ON login.rolname = binding.role_name
   WHERE login.rolname = current_user AND current_user = session_user
     AND binding.service_id = $1
     AND NOT login.rolsuper AND NOT login.rolbypassrls
     AND current_setting('server_version_num')::integer BETWEEN 160000 AND 169999
     AND NOT pg_is_in_recovery() AND current_setting('transaction_read_only') = 'off'
     AND NOT EXISTS (
       SELECT FROM pg_catalog.pg_database WHERE datname = current_database() AND pg_has_role(datdba, 'MEMBER')
     )
     AND NOT EXISTS (
       SELECT FROM pg_catalog.pg_class
       WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p')
         AND (NOT relrowsecurity OR NOT relforcerowsecurity OR pg_has_role(relowner, 'MEMBER'))
     )
     AND NOT has_table_privilege('public.rmz_repository_roles', 'INSERT,UPDATE,DELETE,TRUNCATE')
     AND NOT has_table_privilege('public.rmz_records', 'TRUNCATE')`;

/** Confirm the selected database belongs to this login and this service. */
export async function checkServicePool(pool: Pool, service: ServiceName): Promise<boolean> {
  const client = await pool.connect();
  let destroy = true;
  try {
    if (client.getTransactionStatus() !== 'I') return false;
    const result = await client.query<{ service_id: string }>(probe, [service]);
    destroy = false;
    return result.rowCount === 1 && result.rows[0]?.service_id === service;
  } finally {
    client.release(destroy);
  }
}
