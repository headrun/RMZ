import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempDisposableSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { Pool } from 'pg';

/** Synthetic, socket-only, disposable database. Never uses an external URL. */
export async function withPilotDatabase<T>(
  work: (pool: Pool, inspect: Pool, reopen: () => Promise<Pool>) => Promise<T>,
) {
  const bin = process.env.PG16_BIN ?? (process.platform === 'darwin'
    ? '/opt/homebrew/opt/postgresql@16/bin' : '/usr/lib/postgresql/16/bin');
  assert.ok(isAbsolute(bin) && process.getuid?.() !== 0);
  const pg = (tool: string, ...args: string[]) => execFileSync(join(bin, tool), args, {
    encoding: 'utf8', timeout: 60_000, env: { LC_ALL: 'C', TZ: 'UTC', NODE_ENV: 'test' },
  });
  assert.match(pg('postgres', '--version'), /^postgres \(PostgreSQL\) 16\./);
  const dir = mkdtempDisposableSync('/tmp/rmz-pilot-');
  const data = join(dir.path, 'pg');
  const open = (user: string, database = 'pilot') => new Pool({
    user, host: dir.path, database, port: 5432, password: 'unused-private-socket', ssl: false,
    max: 4, connectionTimeoutMillis: 5000, options: '-c statement_timeout=15000',
  });
  try {
    pg('initdb', '-D', data, '-U', 'scratch', '--auth-local=trust', '--auth-host=reject',
      '--locale=C', '-E', 'UTF8', '--no-sync');
    pg('pg_ctl', '-D', data, '-w', '-l', join(dir.path, 'pg.log'), '-o',
      "-c listen_addresses='' -c unix_socket_permissions=0700 -p 5432 -k " + dir.path, 'start');
    const admin = open('scratch', 'postgres');
    try {
      const { rows } = await admin.query(`SELECT current_setting('listen_addresses')='' AND inet_server_addr() IS NULL
        AND current_setting('unix_socket_directories')=$1 AS local`, [dir.path]);
      assert.equal(rows[0].local, true);
      await admin.query(`CREATE ROLE pilot_owner LOGIN NOSUPERUSER NOBYPASSRLS;
        CREATE ROLE rmz_pilot_runtime LOGIN NOSUPERUSER NOBYPASSRLS;
        REVOKE ALL ON DATABASE postgres,template1 FROM PUBLIC`);
      await admin.query('CREATE DATABASE pilot OWNER pilot_owner');
      await admin.query('REVOKE ALL ON DATABASE pilot FROM PUBLIC; GRANT CONNECT ON DATABASE pilot TO rmz_pilot_runtime');
    } finally { await admin.end(); }
    const owner = open('pilot_owner');
    try { await owner.query(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8')); }
    finally { await owner.end(); }
    let runtime = open('rmz_pilot_runtime');
    const inspector = open('scratch');
    try {
      return await work(runtime, inspector, async () => {
        await runtime.end();
        runtime = open('rmz_pilot_runtime');
        return runtime;
      });
    } finally { await Promise.all([runtime.end(), inspector.end()]); }
  } finally {
    if (existsSync(join(data, 'postmaster.pid'))) pg('pg_ctl', '-D', data, '-w', '-m', 'fast', 'stop');
    assert.ok(!existsSync(join(data, 'postmaster.pid')));
    dir.remove();
  }
}
