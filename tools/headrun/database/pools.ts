import { Pool } from 'pg';
import { connection, targets, validated, type PilotConfig, type PilotService, type ServiceName } from './config.ts';

const probe = `
  SELECT current_user = session_user AND current_user = $1 AND current_database() = $2
    AND current_setting('server_version_num')::integer / 10000 = 16
    AND NOT pg_is_in_recovery() AND current_setting('transaction_read_only') = 'off'
    AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
    AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
    AND NOT has_database_privilege(current_database(), 'CREATE,TEMP')
    AND NOT EXISTS (SELECT FROM pg_database WHERE datallowconn AND datname <> current_database()
      AND datname <> 'cloudsqladmin' AND has_database_privilege(oid, 'CONNECT,CREATE,TEMP'))
    AND EXISTS (SELECT FROM pg_database WHERE datname = current_database() AND datdba = $3::regrole
      AND shobj_description(oid, 'pg_database') ~ '^rmz-install-[a-f0-9]{64}$')
    AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = $4::regnamespace AND relkind IN ('r','p')
      AND (NOT relrowsecurity OR NOT relforcerowsecurity OR relowner <> $3::regrole)) AS ok
  FROM pg_roles r WHERE rolname = current_user`;

export function pilotPools(input: PilotConfig) {
  if ('adminPassword' in input) throw new Error('Migration credentials cannot enter pilot pools');
  const config = validated(input);
  const all = new Map<PilotService, Pool>();
  for (const { service, runtime, database, owner } of targets) {
    const pool = new Pool({
      ...connection(config, runtime, database, config.passwords[runtime]),
      min: 0, max: 2, idleTimeoutMillis: 10_000,
      async onConnect(client) {
        const schema = service === 'pilot_auth' ? service : 'public';
        const result = await client.query(probe, [runtime, database, owner, schema]);
        if (result.rows[0]?.ok !== true) throw new Error('Unsafe pilot database connection');
        const binding = service === 'pilot_auth'
          ? await client.query("SELECT has_table_privilege('pilot_auth.accounts', 'SELECT') AS ok")
          : await client.query('SELECT service_id=$1 AS ok FROM public.rmz_repository_roles WHERE role_name=current_user', [service]);
        if (binding.rowCount !== 1 || !binding.rows[0].ok) throw new Error('Invalid pilot login binding');
      },
    });
    pool.on('error', () => console.error('Headrun idle database connection lost', service));
    all.set(service, pool);
  }
  let closing: Promise<void> | undefined;
  return {
    auth: all.get('pilot_auth')!,
    pool(service: ServiceName) {
      if (!all.has(service) || String(service) === 'pilot_auth') throw new Error('Unknown pilot service');
      return all.get(service)!;
    },
    // Campus runtime may already have closed one or more of its service pools.
    close: () => closing ??= Promise.all(Array.from(all.values(), p => {
      if (!p.ended && !p.ending) return p.end();
    })).then(() => undefined),
  };
}
