import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { Pool } from 'pg';

type Connect = (user: string, database: string) => Pool;
type Command = (tool: string, ...args: string[]) => string;

// Run only after closing the synthetic service pool. All callers own a fresh
// socket directory, a new cluster and disposable fixture roles. No DSN input.
export async function restoreAndFence(service: string, socket: string, pg: Command, connect: Connect) {
  async function inventory(database: string) {
    const observer = connect('scratch', database);
    try {
      const { rows: tables } = await observer.query<{ name: string; enabled: boolean; forced: boolean }>(
        "SELECT relname AS name, relrowsecurity AS enabled, relforcerowsecurity AS forced FROM pg_class " +
        "WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p') ORDER BY relname");
      const counts = new Map<string, number>();
      const fingerprints = new Map<string, string>();
      for (const { name, enabled, forced } of tables) {
        assert.match(name, /^[a-z][a-z0-9_]*$/);
        assert.ok(enabled && forced, 'Expected forced RLS on ' + name);
        // The only data leaving the database are row counts and hashes. Sorting
        // the hashes makes the comparison independent of physical tuple order.
        const { rows: [result] } = await observer.query<{ size: number; digest: string }>(
          'SELECT count(*)::int AS size, encode(sha256(convert_to(coalesce(string_agg(value, \'\' ORDER BY value), \'\'), \'UTF8\')), \'hex\') AS digest ' +
          'FROM (SELECT encode(sha256(convert_to(to_jsonb(r)::text, \'UTF8\')), \'hex\') value FROM public."' + name + '" r) snapshots');
        counts.set(name, result!.size);
        fingerprints.set(name, result!.digest);
      }
      return { counts, fingerprints };
    } finally { await observer.end(); }
  }

  const before = await inventory('domain');
  assert.ok((before.counts.get('rmz_records') ?? 0) > 0, service + ' needs a committed record before restore');
  const file = join(socket, 'restart.dump');
  const local = ['-h', socket, '-p', '5432', '-U', 'scratch', '--no-password'];
  pg('pg_dump', ...local, '-Fc', '-f', file, 'domain');
  const control = connect('scratch', 'postgres');
  try {
    await control.query('CREATE DATABASE recovered OWNER rmz_owner TEMPLATE template0');
    await control.query('REVOKE ALL ON DATABASE recovered FROM PUBLIC');
    pg('pg_restore', ...local, '--single-transaction', '--exit-on-error', '-d', 'recovered', file);
    const after = await inventory('recovered');
    assert.deepEqual(after, before, service + ' snapshot differs after restore');
    // Make it impossible for any later stage to silently reopen the source.
    await control.query('ALTER DATABASE domain ALLOW_CONNECTIONS false');
    await control.query('GRANT CONNECT ON DATABASE recovered TO rmz_runtime');
    const original = connect('rmz_runtime', 'domain');
    try { await assert.rejects(original.query('SELECT 1'), { code: '55000' }); }
    finally { await original.end(); }
  } finally { await control.end(); }
  const total = [...before.counts.values()].reduce((a, b) => a + b, 0);
  const seeded = [...before.counts.values()].filter(size => size > 0).length;
  console.log('[restore] ' + service + ' ' + total + ' rows, ' + seeded + ' populated tables, source closed');
}
