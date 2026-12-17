import { sql } from 'drizzle-orm';
import { DatabaseError, type Pool, type PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { UnknownCommitError, withDrizzleScope, withScope } from '../src/index.ts';
import { organiser } from './fixtures.ts';

function fixture(failures: string[] = []) {
  const query = vi.fn(async (statement: string | { text: string }, values?: unknown[]) => {
    const text = typeof statement === 'string' ? statement : statement.text;
    if (failures.some(fragment => text.includes(fragment))) throw new Error(text.split(' ')[0] + ' failed');
    return { command: text, rows: [{ ok: true }], rowCount: 1 };
  });
  const release = vi.fn();
  const getTransactionStatus = vi.fn().mockReturnValueOnce('I').mockReturnValue('T');
  const client = { query, release, getTransactionStatus } as unknown as PoolClient;
  const connect = vi.fn(async () => client);
  const pool = { connect } as unknown as Pool;
  const statements = () => query.mock.calls.map(([statement]) => {
    const text = typeof statement === 'string' ? statement : statement.text;
    return text.includes('set_config') ? 'BIND' : text;
  });
  return { query, statements, client, pool, release, connect, getTransactionStatus };
}

describe('ADR-003 scoped database lease', () => {
  it('binds verified values only as transaction-local parameters on the same lease', async () => {
    const f = fixture();
    const result = await withScope(f.pool, organiser, async client => {
      expect(client).toBe(f.client);
      expect(f.release).not.toHaveBeenCalled();
      await client.query('SELECT 1');
      return 42;
    });
    expect(result).toBe(42);
    expect(f.statements()).toEqual(['BEGIN', 'BIND', 'SELECT 1', 'COMMIT']);
    expect(f.connect).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalledExactlyOnceWith(false);
    const [statement, params] = f.query.mock.calls[1];
    const fields = ['tenant_id', 'campus_id', 'actor_id', 'resource_id', 'role', 'shift_id', 'grant_id', 'grant_version'];
    fields.forEach((key, i) => expect(statement).toContain("set_config('app." + key + "', $" + (i + 1) + ", true)"));
    expect(params).toEqual(['tenant-a', 'campus-a', 'operator-a', 'organiser-a', 'organiser',
      'shift-a', 'grant-a', '3', expect.stringMatching(/^[0-9a-f]{64}$/)]);
    expect(statement).not.toContain(organiser.tenant);
    expect(params).not.toContain(organiser.sessionId);
  });

  it('builds Drizzle over that same lease and clears an absent shift', async () => {
    const f = fixture();
    await withDrizzleScope(f.pool, { ...organiser, shiftId: undefined }, async db => {
      await db.execute(sql`select 1`);
    });
    expect(f.statements()).toEqual(['BEGIN', 'BIND', 'select 1', 'COMMIT']);
    expect(f.query.mock.calls[1][1]?.[5]).toBe('');
    expect(f.release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each([
    { tenant: '' }, { campus: ' ' }, { role: 'unknown role' }, { resource: '../other' },
    { principal: '' }, { grantId: '' }, { grantVersion: -1 }, { sessionId: '' }, { shiftId: '' },
    { unexpected: true },
  ])('rejects invalid authority before checkout, %j', async invalid => {
    const f = fixture();
    const work = vi.fn();
    await expect(withScope(f.pool, { ...organiser, ...invalid }, work)).rejects.toThrow();
    expect(f.connect).not.toHaveBeenCalled();
    expect(work).not.toHaveBeenCalled();
  });

  it('discards a client when BEGIN fails', async () => {
    const f = fixture(['BEGIN']);
    await expect(withScope(f.pool, organiser, vi.fn())).rejects.toThrow('BEGIN failed');
    expect(f.statements()).toEqual(['BEGIN']);
    expect(f.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('refuses an inherited transaction before binding a new scope', async () => {
    const f = fixture();
    f.getTransactionStatus.mockReset().mockReturnValue('T');
    await expect(withScope(f.pool, organiser, vi.fn())).rejects.toThrow('not idle');
    expect(f.statements()).toEqual([]);
    expect(f.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('discards a lease if work closed its own transaction', async () => {
    const f = fixture();
    f.getTransactionStatus.mockReset().mockReturnValue('I');
    await expect(withScope(f.pool, organiser, client => client.query('ROLLBACK'))).rejects.toThrow('Work ended');
    expect(f.statements()).toEqual(['BEGIN', 'BIND', 'ROLLBACK']);
    expect(f.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it.each(['23505', '40001', '40P01'])('preserves a definitive PostgreSQL rejection at commit, %s', async code => {
    const f = fixture();
    const error = new DatabaseError('commit failed', 0, 'error');
    error.code = code;
    const work = async () => { f.query.mockRejectedValueOnce(error); };
    await expect(withScope(f.pool, organiser, work)).rejects.toBe(error);
    expect(f.statements()).toEqual(['BEGIN', 'BIND', 'COMMIT', 'ROLLBACK']);
    expect(f.release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('fails closed if the writer/credential guard returns no scope', async () => {
    const f = fixture();
    f.query.mockResolvedValueOnce({ command: 'BEGIN', rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ command: 'SELECT', rows: [], rowCount: 0 });
    const work = vi.fn();
    await expect(withScope(f.pool, organiser, work)).rejects.toThrow('Unsafe database');
    expect(work).not.toHaveBeenCalled();
    expect(f.statements()).toEqual(['BEGIN', 'BIND', 'ROLLBACK']);
    expect(f.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('never runs work after a failed bind', async () => {
    const f = fixture(['set_config']);
    const work = vi.fn();
    await expect(withScope(f.pool, organiser, work)).rejects.toThrow();
    expect(work).not.toHaveBeenCalled();
    expect(f.statements()).toEqual(['BEGIN', 'BIND', 'ROLLBACK']);
    expect(f.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('rolls back before returning a reusable lease when a statement fails', async () => {
    const f = fixture(['SELECT broken']);
    await expect(withScope(f.pool, organiser, client => client.query('SELECT broken'))).rejects.toThrow('SELECT failed');
    expect(f.statements()).toEqual(['BEGIN', 'BIND', 'SELECT broken', 'ROLLBACK']);
    expect(f.release).toHaveBeenCalledExactlyOnceWith(false);
    expect(f.release.mock.invocationCallOrder[0]).toBeGreaterThan(f.query.mock.invocationCallOrder[3]);
  });

  it('discards a lease if rollback fails and preserves both failures', async () => {
    const f = fixture(['ROLLBACK']);
    const work = async () => { throw new Error('work failed'); };
    await expect(withScope(f.pool, organiser, work)).rejects.toMatchObject({
      errors: [new Error('work failed'), new Error('ROLLBACK failed')],
    });
    expect(f.statements()).toEqual(['BEGIN', 'BIND', 'ROLLBACK']);
    expect(f.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('does not report success if PostgreSQL aborted a transaction', async () => {
    const f = fixture();
    const work = async () => {
      f.query.mockResolvedValueOnce({ command: 'ROLLBACK', rows: [], rowCount: 0 });
      return 'not committed';
    };
    await expect(withScope(f.pool, organiser, work)).rejects.toThrow('did not commit');
    expect(f.release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each([true, false])('never replays a lost commit, including failed cleanup=%s', async broken => {
    const f = fixture(broken ? ['COMMIT', 'ROLLBACK'] : ['COMMIT']);
    const work = vi.fn(async () => 'done');
    await expect(withScope(f.pool, organiser, work)).rejects.toBeInstanceOf(UnknownCommitError);
    expect(work).toHaveBeenCalledOnce();
    expect(f.statements()).toEqual(['BEGIN', 'BIND', 'COMMIT', 'ROLLBACK']);
    expect(f.release).toHaveBeenCalledExactlyOnceWith(true);
  });
});
