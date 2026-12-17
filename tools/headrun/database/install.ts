import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { Client, DatabaseError } from 'pg';
import { connection, pilotHost, pilotRoles, validated, type InstallConfig, type PilotConfig } from './config.ts';
import { pilotPlan } from './plan.ts';
import { pilotPools } from './pools.ts';

// ALTER ROLE doesn't accept bind parameters. Send only a salted PostgreSQL
// SCRAM verifier, never a cleartext password in SQL or a plan. Input is ASCII.
function verifier(password: string) {
  const salt = randomBytes(16);
  const key = pbkdf2Sync(password, salt, 4096, 32, 'sha256');
  const sign = (label: string) => createHmac('sha256', key).update(label).digest();
  const stored = createHash('sha256').update(sign('Client Key')).digest('base64');
  return `SCRAM-SHA-256$4096:${salt.toString('base64')}$${stored}:${sign('Server Key').toString('base64')}`;
}

async function denied(config: PilotConfig, user: string, password: string) {
  const client = new Client(connection(config, user, 'cloudsqladmin', password));
  try {
    await client.connect();
    throw new Error('Provider database was accessible');
  } catch (error) {
    if (!(error instanceof DatabaseError && (error.code === '42501' || error.code === '28000'))) throw error;
  } finally {
    await client.end();
  }
}

export class InstallFailure extends Error {
  constructor(stage: string, error: unknown) {
    const state = error instanceof DatabaseError && /^[0-9A-Z]{5}$/.test(error.code ?? '') ? ' (' + error.code + ')' : '';
    super(`Headrun installation stopped at ${stage}${state}. Inspect committed phases before any further action.`);
  }
}

/** One attempt on a new, dedicated writer. Connection loss never triggers a retry or cleanup DDL. */
export async function installPilot(input: InstallConfig) {
  const config = validated(input);
  const { adminPassword } = input;
  if (typeof adminPassword !== 'string' || adminPassword.length < 32 || Object.values(config.passwords).includes(adminPassword)) {
    throw new Error('Expected a separate pilot migration credential');
  }
  const plan = pilotPlan();
  let stage = 'preflight';
  const admin = (database: string) => new Client({
    ...connection(config, 'postgres', database, adminPassword),
    options: '-c search_path=pg_catalog -c row_security=on', statement_timeout: 120_000,
  });
  async function run(database: string, sql: string) {
    const db = admin(database);
    try {
      await db.connect();
      await db.query(sql);
    } finally { await db.end(); }
  }
  const control = admin('postgres');
  // An idle socket error is surfaced on the next command. No new maintenance
  // connection can silently take over this session's advisory lock.
  control.on('error', () => {});
  try {
    await control.connect();
    if (config.host !== pilotHost) {
      // The scratch administrator has already checked unix_socket_directories,
      // which the restricted postgres login is not permitted to inspect.
      const { rows } = await control.query(`SELECT inet_server_addr() IS NULL AND current_setting('listen_addresses')='' AS ok`);
      if (!rows[0]?.ok) throw new Error('Expected isolated fixture');
    }
    if (!(await control.query('SELECT pg_try_advisory_lock(724819, 160014) AS ok')).rows[0]?.ok) {
      throw new Error('Concurrent installation');
    }
    await control.query(plan.preflight);
    await control.query(plan.empty);
    const { rows } = await control.query(`SELECT
      EXISTS (SELECT FROM pg_database WHERE datname='template1' AND datallowconn) AS template,
      EXISTS (SELECT FROM pg_database WHERE datname='cloudsqladmin' AND datallowconn) AS managed`);
    if (rows[0].template) await run('template1', plan.empty);
    if (rows[0].managed) {
      stage = 'provider database isolation';
      await denied(config, 'postgres', adminPassword);
    }
    stage = 'private roles';
    await control.query(plan.bootstrap);
    for (const t of plan.databases) {
      stage = 'create ' + t.database;
      await control.query(t.create);
      await control.query(t.secure);
      stage = 'migrate ' + t.database;
      await run(t.database, t.install);
    }
    stage = 'activation';
    await control.query('BEGIN');
    await control.query(plan.verify);
    for (const role of pilotRoles) {
      await control.query(`ALTER ROLE ${role} PASSWORD '${verifier(config.passwords[role])}'`);
    }
    await control.query(plan.activate);
    stage = 'activation commit';
    await control.query('COMMIT');
    stage = 'runtime verification';
    const pools = pilotPools(config);
    try {
      for (const t of plan.databases) {
        const pool = t.service === 'pilot_auth' ? pools.auth : pools.pool(t.service);
        await pool.query('SELECT 1');
        if (rows[0].managed) await denied(config, t.runtime, config.passwords[t.runtime]);
      }
    } finally { await pools.close(); }
    return { databases: plan.databases.length, roles: pilotRoles.length };
  } catch (error) {
    throw new InstallFailure(stage, error);
  } finally {
    await control.end();
  }
}
