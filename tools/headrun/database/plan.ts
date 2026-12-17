import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { freshInstall, type DatabaseInstall } from '../../../packages/db-core/src/provision.ts';
import { targets } from './config.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const names = targets.map(t => `'${t.database}'`).join(',');
const maintenance = "'postgres','template0','template1','cloudsqladmin'";
const guard = (predicate: string, message: string) => `DO $pilot$
BEGIN
  IF (${predicate}) IS NOT TRUE THEN RAISE EXCEPTION '${message}'; END IF;
END
$pilot$;`;

const preflight = guard(`current_database() = 'postgres' AND current_user = 'postgres' AND session_user = current_user
  AND pg_has_role('cloudsqlsuperuser', 'USAGE')
  AND (SELECT rolcreatedb AND rolcreaterole AND NOT rolsuper AND NOT rolbypassrls FROM pg_roles WHERE rolname = current_user)
  AND current_setting('server_version_num')::integer / 10000 = 16
  AND NOT pg_is_in_recovery() AND current_setting('transaction_read_only') = 'off'
  AND NOT EXISTS (SELECT FROM pg_database WHERE datname NOT IN (${maintenance}))
  AND NOT EXISTS (SELECT FROM pg_database WHERE datname = 'cloudsqladmin' AND datdba <> 'cloudsqladmin'::regrole)
  AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname !~ '^pg_' AND rolname !~ '^cloudsql' AND rolname <> 'postgres')
  AND NOT EXISTS (SELECT FROM pg_database WHERE datname IN ('postgres','template1')
    AND datallowconn AND NOT pg_has_role(datdba, 'USAGE'))
  AND NOT EXISTS (SELECT FROM pg_database WHERE datname = 'template0' AND datallowconn)
  AND EXISTS (SELECT FROM pg_available_extensions WHERE name = 'btree_gist')`,
'Expected a fresh dedicated Cloud SQL PostgreSQL 16 writer');

const empty = guard(`NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN ('public','information_schema')
    AND nspname !~ '^pg_' AND nspname !~ '^cloudsql')
  AND NOT EXISTS (SELECT FROM pg_class c WHERE relnamespace = 'public'::regnamespace
    AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e'))
  AND NOT EXISTS (SELECT FROM pg_proc p WHERE pronamespace = 'public'::regnamespace
    AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e'))
  AND NOT EXISTS (SELECT FROM pg_type t WHERE typnamespace = 'public'::regnamespace
    AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_type'::regclass AND d.objid=t.oid AND d.deptype='e')
    AND typrelid=0 AND typelem=0)`, 'Expected an empty maintenance database');

const bootstrap = `BEGIN;
${preflight}
${empty}
REVOKE ALL ON DATABASE postgres FROM PUBLIC;
DO $pilot$ BEGIN
  IF EXISTS (SELECT FROM pg_database WHERE datname='template1' AND datallowconn) THEN
    REVOKE ALL ON DATABASE template1 FROM PUBLIC;
  END IF;
END $pilot$;
${targets.map(({ owner, runtime }) => `CREATE ROLE ${owner} NOLOGIN NOINHERIT;
CREATE ROLE ${runtime} NOLOGIN NOINHERIT;
GRANT ${owner} TO CURRENT_USER WITH SET TRUE, INHERIT TRUE;`).join('\n')}
COMMIT;`;

function authSchema() {
  const source = readFileSync(new URL('../auth/schema.sql', import.meta.url), 'utf8');
  const schema = `BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL row_security = on;
SET LOCAL ROLE owner_pilot_auth;
${guard(`current_database()='pilot_auth' AND current_user='owner_pilot_auth'
  AND (SELECT datdba = current_user::regrole FROM pg_database WHERE datname=current_database())
  AND NOT has_database_privilege('rmz_pilot_runtime', current_database(), 'CONNECT,CREATE,TEMP')
  AND NOT (SELECT rolcanlogin FROM pg_roles WHERE rolname='rmz_pilot_runtime')`, 'Expected private auth database')}
${empty}
REVOKE ALL ON SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
${source}
${guard(`(SELECT count(*)=7 AND bool_and(relrowsecurity AND relforcerowsecurity AND relowner=current_user::regrole
    AND NOT has_table_privilege('rmz_pilot_runtime', oid, 'TRUNCATE,TRIGGER,REFERENCES'))
    FROM pg_class WHERE relnamespace='pilot_auth'::regnamespace AND relkind IN ('r','p'))
  AND NOT has_schema_privilege('rmz_pilot_runtime','pilot_auth','CREATE')
  AND NOT has_table_privilege('rmz_pilot_runtime','pilot_auth.staff_assignments','UPDATE,DELETE')
  AND NOT has_any_column_privilege('rmz_pilot_runtime','pilot_auth.staff_assignments','UPDATE')
  AND NOT has_column_privilege('rmz_pilot_runtime','pilot_auth.staff_assignments','changed_at','INSERT')
  AND NOT has_table_privilege('rmz_pilot_runtime','pilot_auth.guest_links','DELETE')
  AND NOT has_column_privilege('rmz_pilot_runtime','pilot_auth.guest_links','subject','UPDATE')
  AND NOT has_any_column_privilege('rmz_pilot_runtime','pilot_auth.repair_photos','UPDATE')
  AND NOT has_column_privilege('rmz_pilot_runtime','pilot_auth.repair_photos','expires_at','INSERT')
  AND NOT has_table_privilege('rmz_pilot_runtime','pilot_auth.accounts','DELETE')
  AND NOT has_column_privilege('rmz_pilot_runtime','pilot_auth.accounts','disabled','UPDATE')
  AND NOT has_column_privilege('rmz_pilot_runtime','pilot_auth.accounts','revision','UPDATE')`, 'Unsafe auth permissions')}`;
  return finalized('pilot_auth', schema, [{ path: 'tools/headrun/auth/schema.sql', sha256: sha(source) }]);
}

function finalized(database: string, schema: string, sources: DatabaseInstall['sources']) {
  const schemaSha256 = sha(schema);
  const install = `${schema}
COMMENT ON DATABASE ${database} IS 'rmz-install-${schemaSha256}';
COMMIT;`;
  return { install, schemaSha256, sources };
}

function serviceSchema(t: DatabaseInstall) {
  const { install, schemaSha256, sources } = t;
  if (t.service !== 'bookings') return { install, schemaSha256, sources };
  // Cloud SQL requires cloudsqlsuperuser for extension creation. Do not grant
  // that role to the owner. Preserve the original SQL and all checks around it.
  const suffix = `\nCOMMENT ON DATABASE bookings IS 'rmz-install-${schemaSha256}';\nCOMMIT;`;
  const schema = install.slice(0, -suffix.length);
  const extension = 'CREATE EXTENSION IF NOT EXISTS btree_gist;';
  if (!install.endsWith(suffix) || sha(schema) !== schemaSha256 || schema.split(extension).length !== 2) {
    throw new Error('Review changed Bookings installation');
  }
  return finalized('bookings', schema.replace(extension, `SET LOCAL ROLE NONE;
${extension}
SET LOCAL ROLE owner_bookings;`), sources);
}

/** Offline and credential-free. No production IAM plans or source migrations are modified. */
export function pilotPlan() {
  const reviewed = freshInstall({ mode: 'direct' }).flatMap(p => p.databases);
  const databases = targets.map(t => {
    const original = reviewed.find(d => d.service === t.service);
    if (t.service !== 'pilot_auth' && (!original || original.runtime !== t.runtime ||
        original.database !== t.database || original.owner !== t.owner || original.login !== t.runtime)) {
      throw new Error('Unexpected pilot database assignment');
    }
    const create = original?.createDatabase ?? "CREATE DATABASE pilot_auth TEMPLATE template0 ENCODING 'UTF8';";
    if (create !== `CREATE DATABASE ${t.database} TEMPLATE template0 ENCODING 'UTF8';`) {
      throw new Error('Review changed database creation');
    }
    return {
      ...t, ...(original ? serviceSchema(original) : authSchema()),
      create: create.slice(0, -1) + ' ALLOW_CONNECTIONS false;',
      secure: `BEGIN;
REVOKE ALL ON DATABASE ${t.database} FROM PUBLIC;
ALTER DATABASE ${t.database} OWNER TO ${t.owner};
ALTER DATABASE ${t.database} ALLOW_CONNECTIONS true;
COMMIT;`,
    };
  });
  // The provider's internal cloudsqladmin database is fenced separately by
  // an actual connection denial. Never alter its owner, ACL or system roles.
  const verify = guard(`current_database()='postgres' AND current_user='postgres' AND session_user=current_user
    AND NOT EXISTS (SELECT FROM pg_database WHERE datname NOT IN (${maintenance},${names}))
    AND NOT EXISTS (SELECT FROM pg_database d, LATERAL aclexplode(coalesce(d.datacl,acldefault('d',d.datdba))) a
      WHERE d.datallowconn AND datname <> 'cloudsqladmin' AND a.grantee=0)
    AND NOT EXISTS (SELECT FROM (VALUES
      ${databases.map(t => `('${t.database}', '${t.owner}', '${t.runtime}', 'rmz-install-${t.schemaSha256}')`).join(',\n      ')}
    ) AS t(db,own,app,marker)
    LEFT JOIN pg_database d ON d.datname=t.db LEFT JOIN pg_roles o ON o.rolname=t.own LEFT JOIN pg_roles r ON r.rolname=t.app
    WHERE d.oid IS NULL OR o.oid IS NULL OR r.oid IS NULL OR NOT d.datallowconn OR d.datdba<>o.oid
      OR shobj_description(d.oid, 'pg_database') IS DISTINCT FROM t.marker
      OR EXISTS (SELECT FROM pg_roles WHERE oid IN (o.oid,r.oid)
        AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication OR rolcanlogin))
      OR EXISTS (SELECT FROM pg_auth_members WHERE member IN (o.oid,r.oid)
        OR (roleid IN (o.oid,r.oid) AND member <> current_user::regrole))
      OR EXISTS (SELECT FROM aclexplode(d.datacl) a WHERE a.grantee <> d.datdba)
      OR EXISTS (SELECT FROM pg_database p WHERE p.datallowconn AND p.datname <> 'cloudsqladmin'
          AND has_database_privilege(r.oid,p.oid,'CONNECT,CREATE,TEMP')))`, 'Unsafe pilot activation');
  const activate = databases.map(t => `GRANT CONNECT ON DATABASE ${t.database} TO ${t.runtime};
ALTER ROLE ${t.runtime} LOGIN;`).join('\n');
  return { preflight, empty, bootstrap, databases, verify, activate };
}
