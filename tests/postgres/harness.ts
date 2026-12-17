import { restoreAndFence } from './reopen.ts';
import { execFileSync } from 'node:child_process';
import { mkdtempDisposableSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import { domains } from '@rmz/contracts';

// Every service has its own private socket and cluster, even in cross-service tests.
// No inherited database URL, remote server, shell interpolation, or shared instance.
const bin = process.env.PG16_BIN ?? (process.platform === 'darwin'
  ? '/opt/homebrew/opt/postgresql@16/bin' : '/usr/lib/postgresql/16/bin');
const pg = (tool: string, ...args: string[]) => execFileSync(join(bin, tool), args, {
  encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC', NODE_ENV: 'test' }, timeout: 60_000,
});
const sql = (file: string) => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
type Database = { readonly pool: Pool; restart(): Promise<Pool> };
type Work = (db: Record<string, Database>) => Promise<void>;

async function install(pool: Pool, service: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(sql('packages/db-core/migrations/000.sql'));
    await client.query(sql('specs/services/' + service + '/001.sql'));
    await client.query(sql('packages/db-core/migrations/002.sql'));
    await client.query("INSERT INTO rmz_repository_roles(role_name, service_id) VALUES ('rmz_runtime',$1)", [service]);
    await client.query(`GRANT USAGE ON SCHEMA public TO rmz_runtime;
      GRANT SELECT ON rmz_repository_roles TO rmz_runtime;
      GRANT SELECT,INSERT,UPDATE,DELETE ON rmz_records TO rmz_runtime;
      GRANT SELECT,INSERT ON idempotency,audit,processed_events,outbox_events TO rmz_runtime;
      GRANT UPDATE(published_at,attempts,next_attempt_at,version) ON outbox_events TO rmz_runtime;`);
    const extension = 'services/' + service + '/migrations/003.sql';
    if (existsSync(new URL('../../' + extension, import.meta.url))) await client.query(sql(extension));
    const unsafe = await client.query(`SELECT relname FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','p')
      AND NOT (relrowsecurity AND relforcerowsecurity)`);
    if (unsafe.rowCount) throw new Error('Missing forced RLS: ' + unsafe.rows.map(r => r.relname).join(', '));
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

async function provision(service: string, work: (db: Database) => Promise<void>, inspect?: (actions: readonly string[]) => void,
  mode: 'reconnect' | 'restore' = 'reconnect') {
  if (!domains.some(d => d.name === service)) throw new Error('Unknown private service');
  if (process.getuid?.() === 0 || !/^postgres \(PostgreSQL\) 16\./.test(pg('postgres', '--version'))) {
    throw new Error('Run with a local unprivileged PostgreSQL 16 installation');
  }
  const dir = mkdtempDisposableSync('/tmp/rmz-pg-');
  const data = join(dir.path, 'db');
  let current = 'domain';
  const open = (user: string, database = current) => new Pool({
    user, database, host: dir.path, port: 5432, password: 'unused-private-socket', ssl: false,
    max: 8, connectionTimeoutMillis: 10000, idleTimeoutMillis: 5000,
    application_name: 'rmz-isolated-' + service,
    options: '-c statement_timeout=15000 -c idle_in_transaction_session_timeout=30000',
  });
  try {
    pg('initdb', '-D', data, '-U', 'scratch', '--auth-local=trust', '--auth-host=reject', '--locale=C', '-E', 'UTF8');
    pg('pg_ctl', '-D', data, '-w', '-l', join(dir.path, 'pg.log'), '-o',
      "-c listen_addresses='' -p 5432 -k " + dir.path, 'start');
    try {
      const admin = open('scratch', 'postgres');
      try {
        const check = await admin.query('SELECT current_setting(\'listen_addresses\') AS addr, current_setting(\'unix_socket_directories\') AS dir');
        if (check.rows[0].addr !== '' || check.rows[0].dir !== dir.path) throw new Error('Wrong PostgreSQL endpoint');
        await admin.query(`CREATE ROLE rmz_owner LOGIN NOSUPERUSER NOBYPASSRLS;
          CREATE ROLE rmz_runtime LOGIN NOSUPERUSER NOBYPASSRLS;
          REVOKE ALL ON DATABASE postgres,template1 FROM PUBLIC`);
        await admin.query('CREATE DATABASE domain OWNER rmz_owner');
        await admin.query('REVOKE ALL ON DATABASE domain FROM PUBLIC; GRANT CONNECT ON DATABASE domain TO rmz_runtime');
      } finally { await admin.end(); }
      const owner = open('rmz_owner');
      try { await install(owner, service); } finally { await owner.end(); }
      let runtime = open('rmz_runtime');
      try {
        await work({ get pool() { return runtime; }, async restart() {
          await runtime.end();
          if (mode === 'restore' && current === 'domain') {
            await restoreAndFence(service, dir.path, pg, open);
            current = 'recovered';
          }
          runtime = open('rmz_runtime');
          return runtime;
        } });
        if (mode === 'restore' && current !== 'recovered') throw new Error('Domain never reopened the restored database');
        // Observe committed action names only after the runtime has finished. The
        // fixture owner never exposes this connection to domain code or test cases.
        if (inspect) {
          const observer = open('scratch');
          try {
            const { rows } = await observer.query<{action: string}>(
              "SELECT DISTINCT action FROM audit WHERE app=$1 AND outcome='ALLOWED' ORDER BY action", [service]);
            inspect(rows.map(r => r.action));
          } finally { await observer.end(); }
        }
      } finally { if (!runtime.ended) await runtime.end(); }
    } finally { pg('pg_ctl', '-D', data, '-w', '-m', 'fast', 'stop'); }
  } finally { dir.remove(); }
}

export function withDatabase(service: string, work: (pool: Pool, restart: () => Promise<Pool>) => Promise<void>) {
  return provision(service, db => work(db.pool, db.restart));
}

export function exerciseDomain(service: string, work: (pool: Pool, restart: () => Promise<Pool>) => Promise<void>,
  mode: 'reconnect' | 'restore' = 'reconnect') {
  return provision(service, db => work(db.pool, db.restart), actions => {
    const domain = domains.find(d => d.name === service)!;
    const expected = new Set(Object.values(domain.operations).map(o => o.permission));
    const missing = [...expected].filter(permission => !actions.includes(permission));
    if (missing.length) throw new Error('Missing successful durable permission(s): ' + missing.join(', '));
    console.log(service + ' committed ' + (expected.size - missing.length) + '/' + expected.size +
      ' public permissions');
  }, mode);
}

export function withDatabases(services: string[], work: Work) {
  if (!services.length || new Set(services).size !== services.length) throw new Error('Expected distinct services');
  const db: Record<string, Database> = {};
  const next = async (i: number): Promise<void> => {
    if (i === services.length) return work(db);
    await provision(services[i], async link => { db[services[i]] = link; await next(i + 1); });
  };
  return next(0);
}
