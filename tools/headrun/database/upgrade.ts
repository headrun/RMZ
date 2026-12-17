import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Client, DatabaseError } from 'pg';
import { connection, pilotHost, scratchSockets, type InstallConfig } from './config.ts';

type UpgradeConfig = Pick<InstallConfig, 'host' | 'port' | 'adminPassword'>;
type Operation = 'inspect' | 'upgrade';

// Exact installed-at fingerprints. The original installer comment remains
// unchanged on an upgraded database. Detect a rerun from the live catalog.
export const previousInstall = 'rmz-install-c94fded8c3c5471b47f048a3a2827732d809d996e52a5ca7348e6293cb4faae0';
const currentInstall = 'rmz-install-17e93f54653cefe3b217ef1baa039f6bffcecf7cfb74e621f11b459ff867aa66';
const previousSchema = '2a81f3055064ed219315b6cce2822668a28116bd0302738b61304d0e2db4692f';
const currentSchema = '18a57ff8fe0fb61fc89d046f05b871fb270fe48a986c6ef9944d6f93813f9b70';
const schemaSource = 'e59200e793133fb5e455b694ec53940da768f1701f9f098285e4942174c76f31';

const target = `
  SELECT shobj_description(d.oid, 'pg_database') AS marker
    FROM pg_database d
    JOIN pg_roles a ON a.rolname = current_user
    JOIN pg_roles o ON o.oid = d.datdba
    JOIN pg_roles r ON r.rolname = 'rmz_pilot_runtime'
   WHERE current_database() = 'pilot_auth' AND d.datname = current_database()
     AND current_setting('server_version_num')::integer / 10000 = 16
     AND NOT pg_is_in_recovery() AND current_setting('default_transaction_read_only') = 'off'
     AND session_user = 'postgres' AND current_user = session_user
     AND pg_has_role('cloudsqlsuperuser','USAGE') AND a.rolcreatedb AND a.rolcreaterole
     AND NOT (a.rolsuper OR a.rolbypassrls)
     AND o.rolname = 'owner_pilot_auth' AND NOT o.rolcanlogin AND pg_has_role(o.oid,'SET')
     AND r.rolcanlogin AND has_database_privilege(r.oid,d.oid,'CONNECT')
     AND NOT has_database_privilege(r.oid,d.oid,'CREATE,TEMP')
     AND NOT EXISTS (SELECT FROM pg_roles WHERE oid IN (o.oid,r.oid)
       AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication OR rolinherit))
     AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member IN (o.oid,r.oid)
       OR (roleid IN (o.oid,r.oid) AND member <> a.oid))
     AND NOT EXISTS (SELECT FROM aclexplode(d.datacl) WHERE grantee NOT IN (o.oid, r.oid) OR is_grantable)
     AND NOT EXISTS (SELECT FROM pg_database p WHERE p.datallowconn AND p.oid <> d.oid
       AND p.datname <> 'cloudsqladmin' AND has_database_privilege(r.oid,p.oid,'CONNECT,CREATE,TEMP'))`;

// Hash structural metadata only, never user records or role credentials. Both
// fingerprints are exercised against independently installed PG16 schemas in
// upgrade.spec.ts. Use role names and deterministic ordering rather than OIDs.
export async function authCatalog(db: Client) {
  const { rows } = await db.query(`
    WITH relations AS (
      SELECT * FROM pg_class WHERE relnamespace = 'pilot_auth'::regnamespace
    ), inventory AS (
      -- Both reviewed schemas contain only permanent ordinary tables and
      -- their indexes. No relation has rewrite rules, including view rules.
      SELECT NOT EXISTS (
        SELECT FROM relations r WHERE r.relkind NOT IN ('r','i') OR r.relpersistence <> 'p'
          OR r.relispartition OR EXISTS (SELECT FROM pg_rewrite WHERE ev_class = r.oid)
      ) AS expected
    ), tables AS (
      SELECT * FROM relations WHERE relkind = 'r'
    ), objects AS (
      SELECT jsonb_build_array('schema',nspowner::regrole::text,nspacl::text) AS item
        FROM pg_namespace WHERE nspname='pilot_auth'
      UNION ALL SELECT jsonb_build_array('table',relname,relowner::regrole::text,relacl::text,
        relkind,relrowsecurity,relforcerowsecurity) FROM tables
      UNION ALL SELECT jsonb_build_array('column',relname,attnum,attname,
        format_type(atttypid,atttypmod),attnotnull,attacl::text,pg_get_expr(adbin,adrelid))
        FROM tables t JOIN pg_attribute ON attrelid=t.oid
        LEFT JOIN pg_attrdef ON adrelid=t.oid AND adnum=attnum WHERE attnum>0 AND NOT attisdropped
      UNION ALL SELECT jsonb_build_array('constraint',relname,conname,convalidated,pg_get_constraintdef(c.oid))
        FROM tables t JOIN pg_constraint c ON conrelid=t.oid
      UNION ALL SELECT jsonb_build_array('index',relname,indisvalid,indisready,pg_get_indexdef(indexrelid))
        FROM tables t JOIN pg_index ON indrelid=t.oid
      UNION ALL SELECT jsonb_build_array('policy',tablename,policyname,permissive,roles,cmd,qual,with_check)
        FROM pg_policies WHERE schemaname='pilot_auth'
      UNION ALL SELECT jsonb_build_array('trigger',tgenabled,pg_get_triggerdef(g.oid))
        FROM tables t JOIN pg_trigger g ON tgrelid=t.oid
      UNION ALL SELECT jsonb_build_array('function',proowner::regrole::text,proacl::text,pg_get_functiondef(oid))
        FROM pg_proc WHERE pronamespace='pilot_auth'::regnamespace
    ) SELECT item::text AS definition, inventory.expected FROM objects CROSS JOIN inventory
      ORDER BY item::text COLLATE "C"`);
  if (rows[0]?.expected !== true) throw new Error('Unexpected auth relation or rewrite rule');
  return createHash('sha256').update(rows.map(row => row.definition).join('\n')).digest('hex');
}

// One transaction, no data copy, no CASCADE and no DML. Existing locks and
// policies stay in force. The old runtime uses untargeted ON CONFLICT DO NOTHING.
function migration() {
  const source = readFileSync(new URL('../auth/schema.sql', import.meta.url), 'utf8');
  const sections = source.split('-- Wave 3A additions. Also applied by the in-place upgrade job.');
  if (createHash('sha256').update(source).digest('hex') !== schemaSource || sections.length !== 2) {
    throw new Error('Unreviewed Headrun auth schema bundle');
  }
  return `
  ALTER TABLE pilot_auth.accounts
    DROP CONSTRAINT accounts_pkey,
    ADD PRIMARY KEY (tenant, campus, subject);
  ${sections[1]}`;
}

export class UpgradeFailure extends Error {
  constructor(stage: string, error: unknown) {
    const code = error instanceof DatabaseError && /^[0-9A-Z]{5}$/.test(error.code ?? '') ? ' (' + error.code + ')' : '';
    super(`Headrun auth upgrade stopped at ${stage}${code}. Inspect the writer before any further action.`);
  }
}

export function upgradeInput(env: Readonly<Record<string, string | undefined>>) {
  const project = 'rmz-headrun-pilot';
  const operation = env.HEADRUN_DATABASE_OPERATION;
  if (env.HEADRUN_DATABASE_PROJECT !== project ||
      [env.GOOGLE_CLOUD_PROJECT, env.GCLOUD_PROJECT].some(value => value !== undefined && value !== project) ||
      (operation !== 'inspect' && operation !== 'upgrade') || !env.HEADRUN_DATABASE_ADMIN_PASSWORD) {
    throw new Error('Invalid Headrun auth upgrade job input');
  }
  return {
    config: { host: pilotHost, port: 5432, adminPassword: env.HEADRUN_DATABASE_ADMIN_PASSWORD },
    operation: operation as Operation,
  };
}

/** One attempt on the dedicated writer. A lost commit acknowledgement needs a separate inspection. */
export async function upgradePilotAuth(input: UpgradeConfig, operation: Operation) {
  if (!input || (input.host !== pilotHost && !scratchSockets.has(input.host)) || input.port !== 5432 ||
      typeof input.adminPassword !== 'string' || input.adminPassword.length < 32 ||
      (operation !== 'inspect' && operation !== 'upgrade')) throw new Error('Invalid Headrun auth upgrade target');
  const sql = migration();
  const db = new Client({
    ...connection(input, 'postgres', 'pilot_auth', input.adminPassword),
    options: '-c search_path=pg_catalog -c row_security=on -c lock_timeout=3000 -c intervalstyle=postgres',
    application_name: 'headrun-auth-upgrade',
  });
  db.on('error', () => {}); // The current or next command fails. Never reconnect.
  let stage = 'connection';
  try {
    await db.connect();
    stage = 'writer preflight';
    await db.query(operation === 'inspect' ? 'BEGIN READ ONLY' : 'BEGIN');
    // Only a scratch server sees the direct socket. The dedicated Cloud SQL
    // proxy terminates our pinned Unix socket and owns its database transport.
    if (input.host !== pilotHost && !(await db.query(
      "SELECT inet_server_addr() IS NULL AND current_setting('listen_addresses')='' AS ok")).rows[0].ok)
      throw new Error('Expected an isolated scratch database');
    const { rows: [identity] } = await db.query(target);
    if (!identity || ![previousInstall, currentInstall].includes(identity.marker)) throw new Error('Unexpected installation');
    stage = 'migration lock';
    if (!(await db.query('SELECT pg_try_advisory_xact_lock(724819,160015) AS ok')).rows[0].ok)
      throw new Error('Concurrent migration');
    await db.query('SET LOCAL ROLE owner_pilot_auth');
    stage = 'catalog preflight';
    const schema = await authCatalog(db);
    if (schema === currentSchema) {
      await db.query('ROLLBACK');
      return { status: 'current' };
    }
    if (schema !== previousSchema || identity.marker !== previousInstall) throw new Error('Unrecognised schema');
    if (operation === 'inspect') {
      await db.query('ROLLBACK');
      return { status: 'pending' };
    }
    stage = 'account lock';
    await db.query('LOCK TABLE ONLY pilot_auth.accounts IN ACCESS EXCLUSIVE MODE');
    if (await authCatalog(db) !== previousSchema) throw new Error('Schema changed during upgrade');
    stage = 'account migration';
    await db.query(sql);
    stage = 'catalog verification';
    if (await authCatalog(db) !== currentSchema) throw new Error('Unexpected migrated schema');
    stage = 'commit acknowledgement';
    if ((await db.query('COMMIT')).command !== 'COMMIT') throw new Error('Commit failed');
    return { status: 'upgraded' };
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw new UpgradeFailure(stage, error);
  } finally {
    await db.end();
  }
}
