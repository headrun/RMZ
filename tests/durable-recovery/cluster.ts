import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempDisposableSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { Pool } from 'pg';

const bin = process.env.PG16_BIN ?? (process.platform === 'darwin'
  ? '/opt/homebrew/opt/postgresql@16/bin' : '/usr/lib/postgresql/16/bin');

function binary(tool: string, args: string[], input?: Buffer) {
  return execFileSync(join(bin, tool), args, {
    env: { LC_ALL: 'C', TZ: 'UTC' }, input, timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
  });
}

export function checkTools() {
  assert.ok(isAbsolute(bin) && process.getuid?.() !== 0);
  for (const tool of ['postgres', 'initdb', 'pg_ctl', 'pg_dump', 'pg_restore']) {
    assert.match(binary(tool, ['--version']).toString(), /\b16\.14(?:\s|$)/, tool);
  }
}

function open(host: string, user: string, database = 'domain') {
  return new Pool({
    user, database, host, port: 5432, password: 'unused-private-socket', ssl: false,
    max: 1, connectionTimeoutMillis: 5000, options: '-c statement_timeout=15000',
  });
}

export async function endpoint(pool: Pool): Promise<string> {
  const host = pool.options.host;
  assert.ok(host && /^\/tmp\/rmz-(?:pg|restore)-[a-zA-Z0-9]{6}$/.test(host), 'Expected private test socket');
  // Only scratch can inspect server settings. Do not expand runtime grants.
  const inspector = pool.options.user === 'scratch' ? pool : open(host, 'scratch');
  try {
    const result = await inspector.query<{ ok: boolean }>(`
      SELECT current_setting('server_version_num')='160014' AND inet_server_addr() IS NULL
        AND current_setting('listen_addresses')='' AND current_setting('unix_socket_directories')=$1
        AND current_database()=$2 AS ok`, [host, pool.options.database]);
    assert.equal(result.rows[0].ok, true);
  } finally { if (inspector !== pool) await inspector.end(); }
  return host;
}

export async function inspect<T>(runtime: Pool, fn: (admin: Pool) => Promise<T>) {
  const admin = open(await endpoint(runtime), 'scratch');
  try { return await fn(admin); } finally { await admin.end(); }
}

const connection = (host: string) => ['-w', '-h', host, '-p', '5432', '-U', 'scratch', '-d', 'domain'];

// Source migrations and grants come from tests/postgres/harness.ts. Recreate
// only cluster principals and database access here. The archive must supply
// schema, policies, table ownership, service binding, grants and every row.
export async function recover(source: Pool, verify: (runtime: Pool) => Promise<void>) {
  const sourceHost = await endpoint(source);
  const dir = mkdtempDisposableSync('/tmp/rmz-restore-');
  const target = dir.path;
  const data = join(target, 'data');
  const controls = ['-D', data, '-w'];
  try {
    assert.notEqual(sourceHost, target);
    binary('initdb', ['-D', data, '-U', 'scratch', '--auth-local=trust', '--auth-host=reject',
      '--locale=C', '-E', 'UTF8', '--no-sync']);
    binary('pg_ctl', [...controls, '-l', join(target, 'server.log'), '-o',
      "-c listen_addresses='' -c unix_socket_permissions=0700 -p 5432 -k " + target, 'start']);
    const bootstrap = open(target, 'scratch', 'postgres');
    try {
      await endpoint(bootstrap);
      await bootstrap.query(`
        CREATE ROLE rmz_owner LOGIN NOSUPERUSER NOBYPASSRLS;
        CREATE ROLE rmz_runtime LOGIN NOSUPERUSER NOBYPASSRLS;
        REVOKE ALL ON DATABASE postgres,template1 FROM PUBLIC`);
      await bootstrap.query('CREATE DATABASE domain OWNER rmz_owner TEMPLATE template0');
      await bootstrap.query('REVOKE ALL ON DATABASE domain FROM PUBLIC; GRANT CONNECT ON DATABASE domain TO rmz_runtime');
    } finally { await bootstrap.end(); }

    const archive = binary('pg_dump', ['-Fc', ...connection(sourceHost)]);
    try {
      assert.equal(archive.subarray(0, 5).toString(), 'PGDMP');
      binary('pg_restore', ['--single-transaction', '--exit-on-error', ...connection(target)], archive);
    } finally { archive.fill(0); }
    const restored = open(target, 'rmz_runtime');
    try { await verify(restored); } finally { await restored.end(); }
  } finally {
    const pid = join(data, 'postmaster.pid');
    if (existsSync(pid)) binary('pg_ctl', [...controls, '-m', 'fast', 'stop']);
    assert.ok(!existsSync(pid));
    dir.remove();
    assert.ok(!existsSync(target));
  }
}
