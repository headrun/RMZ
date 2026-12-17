import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { Pool } from 'pg';
import { connection, pilotRoles, scratchSockets, targets, type InstallConfig, type PilotConfig, type PilotService } from './config.ts';
import { installPilot } from './install.ts';
import { pilotPools } from './pools.ts';

type Inspect = (service: PilotService | 'postgres' | 'template1') => Pool;
type Cluster = ReturnType<typeof pilotPools> & { config: PilotConfig; inspect: Inspect };
const random = () => randomBytes(32).toString('base64url');

/** Synthetic PostgreSQL 16 with a restricted installer and real SCRAM login checks. */
export async function withEmptyCluster<T>(work: (config: InstallConfig, inspect: Inspect) => Promise<T>) {
  const bin = process.env.PG16_BIN ?? (process.platform === 'darwin'
    ? '/opt/homebrew/opt/postgresql@16/bin' : '/usr/lib/postgresql/16/bin');
  assert.ok(isAbsolute(bin) && process.getuid?.() !== 0);
  const pg = (tool: string, ...args: string[]) => execFileSync(join(bin, tool), args, {
    encoding: 'utf8', timeout: 60_000, env: { LC_ALL: 'C', TZ: 'UTC', NODE_ENV: 'test' },
  });
  assert.match(pg('postgres', '--version'), /^postgres \(PostgreSQL\) 16\./);
  const dir = mkdtempDisposableSync('/tmp/rmz-headrun-');
  const data = join(dir.path, 'pg');
  const config = {
    host: dir.path, port: 5432, adminPassword: random(),
    passwords: Object.fromEntries(pilotRoles.map(role => [role, random()])),
  };
  const inspectors = new Map<string, Pool>();
  const inspect: Inspect = service => {
    const database = targets.find(t => t.service === service)?.database ?? service;
    if (!inspectors.has(database)) inspectors.set(database, new Pool({
      ...connection(config, 'cloudsqladmin', database, random()), max: 1,
    }));
    return inspectors.get(database)!;
  };
  try {
    pg('initdb', '-D', data, '-U', 'cloudsqladmin', '--auth-local=trust', '--auth-host=reject',
      '--locale=C', '-E', 'UTF8', '--no-sync');
    writeFileSync(join(data, 'pg_hba.conf'), [
      'local all cloudsqladmin trust', 'local cloudsqladmin all reject', 'local all all scram-sha-256', '',
    ].join('\n'));
    pg('pg_ctl', '-D', data, '-w', '-l', join(dir.path, 'pg.log'), '-o',
      "-c listen_addresses='' -c unix_socket_permissions=0700 -c fsync=off -c synchronous_commit=off -p 5432 -k " + dir.path, 'start');
    const root = inspect('postgres');
    const { rows } = await root.query(`SELECT current_setting('listen_addresses')='' AND inet_server_addr() IS NULL
      AND current_setting('unix_socket_directories')=$1 AS local`, [dir.path]);
    assert.equal(rows[0].local, true);
    await root.query(`CREATE ROLE cloudsqlsuperuser NOLOGIN;
      CREATE ROLE postgres LOGIN CREATEDB CREATEROLE NOSUPERUSER NOBYPASSRLS IN ROLE cloudsqlsuperuser
        PASSWORD '${config.adminPassword}';
      ALTER DATABASE postgres OWNER TO cloudsqlsuperuser;
      ALTER DATABASE template1 OWNER TO cloudsqlsuperuser;`);
    await root.query('CREATE DATABASE cloudsqladmin TEMPLATE template0');
    scratchSockets.add(dir.path);
    return await work(config, inspect);
  } finally {
    scratchSockets.delete(dir.path);
    await Promise.all(Array.from(inspectors.values(), p => p.end()));
    if (existsSync(join(data, 'postmaster.pid'))) pg('pg_ctl', '-D', data, '-w', '-m', 'fast', 'stop');
    assert.ok(!existsSync(join(data, 'postmaster.pid')));
    dir.remove();
  }
}

/** All service and auth roles are live. The caller supplies the pilot's business seeds. */
export async function withPilotCluster<T>(work: (cluster: Cluster) => Promise<T>) {
  return withEmptyCluster(async (input, inspect) => {
    await installPilot(input);
    const config = { host: input.host, port: input.port, passwords: input.passwords };
    const pools = pilotPools(config);
    try { return await work({ ...pools, config, inspect }); }
    finally { await pools.close(); }
  });
}
