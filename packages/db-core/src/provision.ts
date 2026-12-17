import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { domains } from '@rmz/contracts';

// Offline only. All SQL inputs are the reviewed migrations in this checkout.
// This module deliberately has no SQL driver, environment or credential input.
export type ProvisionIdentity = { mode: 'direct' } | { mode: 'iam'; project: string };
type Primary = 'sql-a' | 'sql-b';
interface Target {
  service: string;
  primary: Primary;
  database: string;
  owner: string;
  runtime: string;
  login: string;
}
export interface DatabaseInstall extends Target {
  createDatabase: string;
  install: string;
  schemaSha256: string;
  sources: { path: string; sha256: string }[];
}
export interface PrimaryInstall {
  primary: Primary;
  bootstrap: string;
  databases: DatabaseInstall[];
  activate: string;
}

const root = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const primaries = ['sql-a', 'sql-b'] as const;
const withoutExtension = new Set(['access-and-safety', 'visitors-and-parcels']);

function requirePlan(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function targets(identity: ProvisionIdentity) {
  requirePlan(identity?.mode === 'direct' || (identity?.mode === 'iam' && typeof identity.project === 'string'
    && /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(identity.project)), 'Expected direct mode or an IAM workload project ID');
  const matrix = JSON.parse(read('specs/platform/platform.json'));
  const services = new Set<string>(domains.map(d => d.name));
  requirePlan(matrix.sql?.engine === 'POSTGRES_16' && matrix.sql.privateOnly === true
    && JSON.stringify(matrix.sql.primaries) === JSON.stringify(primaries) && services.size === 13
    && Array.isArray(matrix.services) && matrix.services.length === services.size, 'Unexpected private database matrix');
  const result: Target[] = [];
  for (const { name, database, primary } of matrix.services) {
    requirePlan(services.delete(name) && primaries.includes(primary) && /^[a-z][a-z0-9-]*$/.test(name)
      && database === name.replaceAll('-', '_'), 'Invalid or duplicate database assignment');
    const owner = 'owner_' + database;
    const runtime = 'app_' + database;
    const login = identity.mode === 'iam' ? `run-mum-${name}@${identity.project}.iam` : runtime;
    requirePlan(owner.length <= 63 && login.length <= 63, 'PostgreSQL role would be truncated');
    result.push({ service: name, database, primary, owner, runtime, login });
  }
  requirePlan(result.filter(t => t.primary === 'sql-a').length === 5, 'Unexpected writer placement');
  return result;
}

function guard(predicate: string, error: string) {
  return `DO $rmz_preflight$
BEGIN
  IF (${predicate}) IS NOT TRUE THEN RAISE EXCEPTION '${error}'; END IF;
END
$rmz_preflight$;`;
}

const begin = `BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL row_security = on;
${guard(`current_setting('server_version_num')::integer / 10000 = 16
    AND NOT pg_is_in_recovery() AND current_setting('transaction_read_only') = 'off'
    AND current_user = session_user`, 'Expected a PostgreSQL 16 writer and a direct migration session')}`;

const noPrivilege = 'NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication';

function bootstrap(group: Target[], other: Target[]) {
  const names = group.map(t => `'${t.database}'`).join(',');
  const foreign = other.map(t => `'${t.database}'`).join(',');
  const roles = group.flatMap(t => [t.owner, t.runtime, t.login]).map(role => `'${role}'`).join(',');
  return `${begin}
${guard(`current_database() = 'postgres'
    AND (SELECT count(*) FROM pg_database WHERE datname IN (${names}) AND datallowconn
         AND datdba = current_user::regrole AND encoding = pg_char_to_encoding('UTF8')
         AND shobj_description(oid, 'pg_database') IS NULL) = ${group.length}
    AND NOT EXISTS (SELECT FROM pg_database WHERE datname IN (${foreign}))
    AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN (${roles},'rmz_runtime'))
    AND NOT EXISTS (SELECT FROM pg_database d, LATERAL aclexplode(coalesce(d.datacl,acldefault('d',d.datdba))) a
      WHERE d.datallowconn AND d.datname NOT IN (${names}) AND a.grantee = 0)
    AND NOT EXISTS (SELECT FROM pg_database d, LATERAL aclexplode(d.datacl) a
      WHERE d.datname IN (${names}) AND a.grantee NOT IN (0,d.datdba))`,
    'Expected fresh owned databases, unused identities and isolated maintenance databases')}
${group.map(t => `CREATE ROLE ${t.owner} NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE ${t.runtime} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT ${t.owner} TO CURRENT_USER WITH SET TRUE, INHERIT TRUE;
REVOKE ALL ON DATABASE ${t.database} FROM PUBLIC;
ALTER DATABASE ${t.database} OWNER TO ${t.owner};`).join('\n')}
COMMIT;`;
}

function inventory(path: string, expected: string[]) {
  const directory = new URL(path, root);
  const files = existsSync(directory) ? readdirSync(directory).filter(f => f.endsWith('.sql')).sort() : [];
  requirePlan(files.join(',') === expected.join(','), 'Review migration inventory for ' + path);
}

function migrations(target: Target) {
  const directory = `services/${target.service}/migrations/`;
  const extension = !withoutExtension.has(target.service);
  inventory(`specs/services/${target.service}/`, ['001.sql']);
  inventory(directory, extension ? ['003.sql'] : []);
  const paths = ['packages/db-core/migrations/000.sql', `specs/services/${target.service}/001.sql`,
    'packages/db-core/migrations/002.sql', ...(extension ? [directory + '003.sql'] : [])];
  return paths.map(path => {
    const source = read(path);
    requirePlan(source.trim() && !source.includes('\0'), 'Empty or invalid migration ' + path);
    // The reviewed 003 files include policy templates inside format() and DO.
    // Restrict substitutions to the entire grantee after TO / FROM. Runtime
    // identifiers are derived from validated service names, never IAM logins.
    const sql = path.endsWith('/003.sql') ? source.replace(
      /\b(TO|FROM)(\s+)rmz_runtime(?=\s*(?:;|USING\b|WITH\s+CHECK\b))/g,
      (_, verb, space) => verb + space + target.runtime,
    ) : source;
    requirePlan(!/\brmz_runtime\b/i.test(sql) && (!path.endsWith('/003.sql') || sql !== source),
      'Unrecognised runtime role binding in ' + path);
    return { path, sha256: sha256(source), sql };
  });
}

function database(t: Target): DatabaseInstall {
  const files = migrations(t);
  const { service, owner, runtime, login, database } = t;
  const schema = `${begin}
SET LOCAL ROLE ${owner};
${guard(`current_database() = '${database}' AND current_user = '${owner}'
    AND (SELECT datdba = current_user::regrole FROM pg_database WHERE datname = current_database())
    AND (SELECT ${noPrivilege} AND NOT rolcanlogin FROM pg_roles WHERE rolname = '${runtime}')
    AND NOT has_database_privilege('${runtime}', current_database(), 'CONNECT,CREATE,TEMP')
    AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN ('public','information_schema') AND nspname !~ '^pg_')
    AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace)
    AND NOT EXISTS (SELECT FROM pg_proc WHERE pronamespace = 'public'::regnamespace)
    AND NOT EXISTS (SELECT FROM pg_type WHERE typnamespace = 'public'::regnamespace)`,
    'Expected the named empty private database and disabled runtime')}
REVOKE ALL ON SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
SET LOCAL search_path = public, pg_temp;
${files.slice(0, 3).map(f => f.sql).join('\n')}
INSERT INTO rmz_repository_roles(role_name, service_id) VALUES ('${login}', '${service}');
GRANT USAGE ON SCHEMA public TO ${runtime};
GRANT SELECT ON rmz_repository_roles TO ${runtime};
GRANT SELECT, INSERT, UPDATE, DELETE ON rmz_records TO ${runtime};
GRANT SELECT, INSERT ON audit, idempotency, processed_events, outbox_events TO ${runtime};
GRANT UPDATE (published_at, attempts, next_attempt_at, version) ON outbox_events TO ${runtime};
${files[3]?.sql ?? ''}
${guard(`(SELECT count(*) = 1 AND bool_and(role_name = '${login}' AND service_id = '${service}') FROM rmz_repository_roles)
    AND NOT has_schema_privilege('${runtime}', 'public', 'CREATE')
    AND NOT has_table_privilege('${runtime}', 'rmz_repository_roles', 'INSERT,UPDATE,DELETE,TRUNCATE')
    AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','p')
      AND (NOT relrowsecurity OR NOT relforcerowsecurity OR relowner <> current_user::regrole
        OR has_table_privilege('${runtime}', oid, 'TRUNCATE,TRIGGER,REFERENCES')))`,
    'Unsafe ownership, grants, repository binding or row security')}`;
  // A non-secret completion fingerprint lets the final cluster transaction
  // verify each database without cross-database data access or extensions.
  const schemaSha256 = sha256(schema);
  const install = `${schema}
COMMENT ON DATABASE ${database} IS 'rmz-install-${schemaSha256}';
COMMIT;`;
  return { ...t, createDatabase: `CREATE DATABASE ${database} TEMPLATE template0 ENCODING 'UTF8';`,
    install, schemaSha256, sources: files.map(({ path, sha256 }) => ({ path, sha256 })) };
}

function activate(group: DatabaseInstall[]) {
  // Direct logins remain disabled until every install on this primary commits.
  // IAM logins are attached externally to the NOLOGIN app roles by Terraform.
  const checks = group.map(({ runtime, login, database, owner, schemaSha256 }) => guard(`
    (SELECT ${noPrivilege} AND NOT rolcanlogin FROM pg_roles WHERE rolname = '${runtime}')
    AND (SELECT ${noPrivilege} AND NOT rolcanlogin FROM pg_roles WHERE rolname = '${owner}')
    AND (SELECT ${noPrivilege} AND rolcanlogin = ${login !== runtime} FROM pg_roles WHERE rolname = '${login}')
    AND (SELECT datdba = '${owner}'::regrole AND shobj_description(oid, 'pg_database') = 'rmz-install-${schemaSha256}'
      FROM pg_database WHERE datname = '${database}')
    AND pg_has_role('${login}', '${runtime}', 'USAGE')
    AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = '${runtime}'::regrole
      OR (member = '${owner}'::regrole)
      OR (member = '"${login}"'::regrole AND (roleid <> '${runtime}'::regrole OR admin_option))
      OR (roleid = '${owner}'::regrole AND member <> current_user::regrole)
      OR (roleid = '${runtime}'::regrole AND member NOT IN (current_user::regrole, '"${login}"'::regrole)))
    AND NOT EXISTS (SELECT FROM pg_database WHERE datallowconn
      AND has_database_privilege('${login}', oid, 'CONNECT,CREATE,TEMP'))`,
  'Incomplete or unsafe role isolation for ' + database));
  return `${begin}
${guard("current_database() = 'postgres'", 'Expected the maintenance database')}
${checks.join('\n')}
${group.map(t => `GRANT CONNECT ON DATABASE ${t.database} TO ${t.runtime};`).join('\n')}
${group.filter(t => t.runtime === t.login).map(t => `ALTER ROLE ${t.runtime} LOGIN;`).join('\n')}
COMMIT;`;
}

/** Generate SQL only. Review and execute each phase with a separate migration identity. */
export function freshInstall(identity: ProvisionIdentity): PrimaryInstall[] {
  const all = targets(identity);
  inventory('packages/db-core/migrations/', ['000.sql', '002.sql']);
  return primaries.map(primary => {
    const group = all.filter(t => t.primary === primary);
    const databases = group.map(database);
    const other = all.filter(t => t.primary !== primary);
    return { primary, bootstrap: bootstrap(group, other), databases, activate: activate(databases) };
  });
}
