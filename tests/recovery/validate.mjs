import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { commonTables, fixtures, seed } from './fixtures.mjs';

const file = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const matrix = JSON.parse(file('../../specs/platform/platform.json'));
const common = file('../../packages/db-core/migrations/000.sql');
const probe = file('./probe.sql');
const domains = new URL('../../specs/services/', import.meta.url);
const names = readdirSync(domains).filter(name => existsSync(new URL(name + '/001.sql', domains))).sort();
assert.equal(names.length, 13);
assert.deepEqual(names, Object.keys(fixtures).sort());
assert.deepEqual(names, matrix.services.map(s => s.name).sort());
const services = matrix.services.map(({ name, database }) => {
  assert.match(database, /^[a-z][a-z_]+$/);
  return {
    name, db: 'svc_' + database, runtime: 'app_' + database, owner: 'ddl_' + database,
    fixture: fixtures[name], ddl: file('../../specs/services/' + name + '/001.sql'),
  };
});

const bin = process.env.RMZ_PG_BIN ?? [
  '/opt/homebrew/opt/postgresql@16/bin', '/usr/local/opt/postgresql@16/bin', '/usr/lib/postgresql/16/bin',
].find(dir => existsSync(join(dir, 'postgres')));
assert.ok(bin && isAbsolute(bin), 'Set RMZ_PG_BIN to the absolute PostgreSQL 16.14 bin directory');
assert.notEqual(process.getuid(), 0, 'Run as a local unprivileged OS user');
process.umask(0o077);
const scratch = mkdtempSync('/tmp/rmz-recovery-');
const admin = 'scratch_admin';
const clusters = [];
const digest = value => createHash('sha256').update(value).digest('hex');

// Never inherit PGHOST, PGSERVICE, PGPASSWORD, PGOPTIONS, a startup file or HOME.
// Every client uses an explicit, newly created Unix socket path. No TCP listener.
function run(tool, args, input) {
  const result = spawnSync(join(bin, tool), args, {
    input, cwd: scratch, timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
    env: { PATH: bin + ':/usr/bin:/bin', HOME: scratch, TMPDIR: scratch, LC_ALL: 'C', TZ: 'UTC' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${tool} ${result.status ?? result.signal}: ${result.stderr}`);
  return result.stdout;
}

const connect = (cluster, database, user) => ['-w','-h',cluster,'-p','5432','-U',user,'-d',database];
function sql(cluster, database, user, text, params = {}) {
  const args = ['-X','-qAt','-v','ON_ERROR_STOP=1', ...connect(cluster, database, user)];
  for (const [key, value] of Object.entries(params)) args.push('-v', key + '=' + value);
  return run('psql', args, text).toString().trim();
}

function start(label) {
  const dir = join(scratch, label);
  run('initdb', ['-D',dir,'-U',admin,'--auth-local=trust','--auth-host=reject','--no-locale','-E','UTF8','--no-sync']);
  appendFileSync(join(dir, 'postgresql.conf'), `
listen_addresses = ''
unix_socket_directories = '${dir}'
unix_socket_permissions = 0700
port = 5432
timezone = 'UTC'
`);
  clusters.push(dir);
  run('pg_ctl', ['-D', dir, '-l', join(dir, 'server.log'), '-w', 'start']);
  assert.equal(sql(dir, 'postgres', admin, `
    SELECT current_setting('server_version_num') = '160014'
       AND current_setting('listen_addresses') = '' AND inet_server_addr() IS NULL
       AND current_setting('unix_socket_directories') = '${dir}';`), 't');
  sql(dir, 'postgres', admin, services.map(({ db, owner, runtime }) => `
    CREATE ROLE ${owner} LOGIN NOSUPERUSER NOBYPASSRLS;
    CREATE ROLE ${runtime} LOGIN NOSUPERUSER NOBYPASSRLS;
    CREATE DATABASE ${db} OWNER ${owner} TEMPLATE template0;
    REVOKE ALL ON DATABASE ${db} FROM PUBLIC;
    GRANT CONNECT, TEMPORARY ON DATABASE ${db} TO ${runtime};
  `).join('\n'));
  return dir;
}

function cleanup() {
  for (const dir of clusters.reverse()) {
    if (existsSync(join(dir, 'postmaster.pid'))) run('pg_ctl', ['-D',dir,'-m','fast','-w','stop']);
    assert.ok(!existsSync(join(dir, 'postmaster.pid')), 'Scratch server still running');
  }
  rmSync(scratch, { recursive: true });
  assert.ok(!existsSync(scratch));
  console.log('Cleanup verified. Local servers stopped and all scratch data removed.');
}

function verify(cluster, { db, runtime, owner, fixture, ddl }) {
  const metadata = JSON.parse(sql(cluster, db, admin, `
    -- pg_dump expands tuple equality to equality terms and the parser can
    -- flatten their AND grouping. Reparse both sides through PostgreSQL's own
    -- temporary view deparser. Keep every term, qualifier and WITH CHECK.
    CREATE FUNCTION pg_temp.canonical(tbl text, predicate text)
    RETURNS text STRICT LANGUAGE plpgsql AS $$
    DECLARE definition text;
    BEGIN
      EXECUTE format('CREATE TEMP VIEW predicate_probe AS SELECT (%s) AS expression FROM public.%I',predicate,tbl);
      definition := pg_get_viewdef('pg_temp.predicate_probe'::regclass, false);
      DROP VIEW pg_temp.predicate_probe;
      RETURN definition;
    END
    $$;
    SELECT json_agg(json_build_object(
      'name',c.relname, 'owner',pg_get_userbyid(c.relowner),
      'enabled',c.relrowsecurity, 'forced',c.relforcerowsecurity,
      'policies',(SELECT json_agg(to_jsonb(p) || jsonb_build_object(
                     'qual',pg_temp.canonical(p.tablename,p.qual),
                     'with_check',pg_temp.canonical(p.tablename,p.with_check)
                   ) ORDER BY policyname) FROM pg_policies p
                   WHERE p.tablename=c.relname AND p.schemaname='public')
    ) ORDER BY c.relname)
    FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p');`));
  const domainTables = Array.from(ddl.matchAll(/^CREATE TABLE ([a-z][a-z0-9_]+)\s*\(/gim), m => m[1]);
  assert.ok(domainTables.length > 0);
  assert.deepEqual(metadata.map(t => t.name), [...commonTables, ...domainTables].sort());
  assert.ok(metadata.every(t => t.owner === owner), 'Unexpected migration owner in ' + db);
  for (const table of metadata) {
    assert.match(table.name, /^[a-z][a-z0-9_]+$/);
    assert.ok(table.enabled && table.forced && table.policies?.length, db + '.' + table.name);
  }
  const rows = sql(cluster, db, admin, metadata.map(({ name }) =>
    `SELECT '${name}',coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)), '[]'::jsonb)
       FROM public.${name} t;`).join('\n'));
  const expected = new Map([...commonTables, fixture.table].map(name => [name, name === 'audit' ? 3 : 1]));
  for (const line of rows.split('\n')) {
    const i = line.indexOf('|');
    const name = line.slice(0, i);
    assert.equal(JSON.parse(line.slice(i + 1)).length, expected.get(name) ?? 0, db + '.' + name);
    expected.delete(name);
  }
  assert.equal(expected.size, 0, 'A fixture table disappeared');
  sql(cluster, db, runtime, probe, {
    sample: fixture.table, role: fixture.role, resource: fixture.resource ?? 'resource-a',
  });
  return {
    tables: metadata.length, policies: metadata.reduce((n, t) => n + t.policies.length, 0),
    fingerprint: digest(JSON.stringify(metadata) + '\n' + rows),
  };
}

function rehearse() {
  for (const tool of ['postgres', 'initdb', 'pg_ctl', 'psql', 'pg_dump', 'pg_restore']) {
    assert.match(run(tool, ['--version']).toString(), /\b16\.14(?:\s|$)/, tool);
  }
  const source = start('source');
  const restore = start('restore');
  const proofs = new Map();
  for (const service of services) {
    const { db, owner, runtime, ddl, fixture } = service;
    // Explicit test-only grants make an empty read meaningful. Production ACLs
    // are narrower and must be verified separately by the deployment owner.
    sql(source, db, owner, `BEGIN;\n${common}\n${ddl}
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${runtime};
      GRANT INSERT ON audit TO ${runtime};
      ${fixture.table === 'workplace_maps' ? 'GRANT EXECUTE ON FUNCTION workplace_scope(text,text,text) TO ' + runtime + ';' : ''}
      COMMIT;`);
    sql(source, db, admin, seed(fixture, db));
    proofs.set(db, verify(source, service));
  }
  let tables = 0, policies = 0;
  for (const service of services) {
    const { db } = service;
    // Only the new scratch administrator can read every scoped row. Custom
    // archives flow through memory directly into a second isolated cluster.
    const archive = run('pg_dump', ['-Fc', ...connect(source, db, admin)]);
    assert.equal(archive.subarray(0, 5).toString(), 'PGDMP');
    try {
      run('pg_restore', ['--exit-on-error','--single-transaction', ...connect(restore, db, admin)], archive);
    } finally {
      archive.fill(0);
    }
    const before = proofs.get(db);
    assert.deepEqual(verify(restore, service), before, 'Restored data or policies changed for ' + db);
    tables += before.tables;
    policies += before.policies;
    console.log(`${service.name}: ${before.tables} forced tables, ${before.policies} policies, SHA-256 ${before.fingerprint}`);
  }
  for (const service of services) assert.deepEqual(verify(source, service), proofs.get(service.db));
  const shared = commonTables.length * services.length;
  console.log(`PostgreSQL 16.14: ${services.length} private databases restored. ${tables - shared} domain + ${shared} common = ${tables} tables with enabled and forced RLS, ${policies} policies. Source unchanged.`);
}

// Do not let a terminal signal bypass the finally block during a synchronous
// client process. The current command may fail or complete before shutdown.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.once(signal, () => { process.exitCode = 1; });
}
try {
  rehearse();
} finally {
  cleanup();
}
