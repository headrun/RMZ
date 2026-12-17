import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { createPostgresReception, type PostgresReceptionOptions } from '../src/postgres.ts';
import { checkInCommand, optionsFor, receptionist, second, visitWorker } from './postgres-fixture.ts';

// Script the pg boundary only. The production event store, scope helper, contract validation
// and repository all run. postgres.integration.ts independently checks PostgreSQL semantics.
function driver(overrides: Partial<PostgresReceptionOptions> = {}) {
  let transaction = 'I';
  const member = {
    state: 'EXPECTED', version: '1', guest_id: 'guest-member-a', entitlement_id: 'pass-member-a',
    arrival_confirmation_mode: 'RECEPTION_REQUIRED', host_id: 'host-a', employment_id: 'employment-a',
    host_grant_id: 'host-grant', started: true, expired: false,
  };
  let journal: { request_digest: unknown; outcome: unknown } | undefined;
  let arrivalId: unknown;
  let loseCommit = false;
  const confirmed = new Date('2027-02-01T04:00:00Z');
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql === 'BEGIN') transaction = 'T';
    if (sql === 'ROLLBACK' || sql === 'COMMIT') transaction = 'I';
    if (sql === 'COMMIT' && loseCommit) {
      loseCommit = false;
      throw new Error('Synthetic socket loss');
    }
    if (sql.includes('FROM idempotency')) return { rows: journal ? [journal] : [] };
    if (sql.includes('INSERT INTO idempotency')) journal = { request_digest: params[2], outcome: params[3] };
    if (sql.includes('FOR UPDATE OF m')) return { rows: [member] };
    if (sql.includes('INSERT INTO visit_arrivals')) {
      arrivalId = params[5];
      member.state = 'ARRIVED';
      member.version = '2';
      return { rows: [{ confirmed_at: confirmed }] };
    }
    if (sql.includes('FROM visit_arrivals a')) return { rows: [{
      ...member, id: arrivalId, visit_id: 'visit-a', member_id: 'member-a', confirmed_at: confirmed,
    }] };
    return { rowCount: 1, rows: [], command: sql };
  });
  const release = vi.fn();
  const pool = { connect: async () => ({ query, release, getTransactionStatus: () => transaction }) } as unknown as Pool;
  const options = { ...optionsFor(pool, randomBytes(32)), ...overrides };
  const repository = createPostgresReception(options);
  const calls = (contains: string) => query.mock.calls.filter(([text]) => text.includes(contains));
  const event = () => calls('INSERT INTO outbox_events')[0][1]?.[1] as { data: { hostId: string }; subject: string };
  return { ...repository, query, event, calls, member, release, options, drop: () => { loseCommit = true; } };
}

const code = (value: string) => expect.objectContaining({ code: value });
const status = (id: string) => ({ ...checkInCommand(), operation: 'getVisitorOperationStatus', input: { id }, operationId: undefined });

describe('PostgreSQL reception repository • W-13', () => {
  it('stores a minimal receipt and one canonical arrival for competing readers, then authenticates the private confirmation', async () => {
    const db = driver();
    const command = checkInCommand();
    const first = await db.dispatch(command);
    expect(first).toMatchObject({ state: 'ARRIVED', version: 2, confirmedAt: '2027-02-01T04:00:00.000Z' });
    expect(db.calls('FOR UPDATE OF m')[0][1]).toEqual(['tenant-a','campus-a','tower-a','visit-a','member-a']);
    expect(db.calls('INSERT INTO visit_arrivals')).toHaveLength(1);
    expect(db.calls('UPDATE visits SET version')).toHaveLength(1);
    const event = db.event();
    expect(event).toMatchObject({
      type: 'visitor.arrival-confirmed', subject: 'member-a', entityversion: 2,
      data: { visitId: 'visit-a', memberId: 'member-a', hostId: 'host-a' },
    });
    expect(JSON.stringify(event)).not.toContain('validationId');
    const proof = await db.confirmArrival(event, visitWorker);
    expect(proof).toMatchObject({ ...event.data, grantId: 'host-grant', grantVersion: 3, checkpoint: 'RECEPTION' });
    await expect(db.confirmArrival({ ...event, data: { ...event.data, hostId: 'other' } }, visitWorker))
      .rejects.toMatchObject(code('FORBIDDEN'));
    await expect(db.confirmArrival(event, receptionist)).rejects.toMatchObject(code('FORBIDDEN'));
    expect(await db.dispatch(command)).toEqual(first);
    expect(db.calls('INSERT INTO outbox_events')).toHaveLength(1);
    expect(db.calls('INSERT INTO audit')).toHaveLength(1);
    await expect(db.dispatch({ ...command, input: { ...command.input, expectedVersion: 2 } }))
      .rejects.toMatchObject(code('IDEMPOTENCY_CONFLICT'));
    const another = driver();
    another.member.state = 'ARRIVED';
    another.member.version = '2';
    // A missing receipt in an inconsistent database must never lead to a fresh arrival.
    await expect(another.dispatch(checkInCommand(second))).rejects.toMatchObject(code('UNAVAILABLE'));
    expect(another.calls('INSERT INTO outbox_events')).toHaveLength(0);
  });

  it('returns an existing confirmed arrival to an independently validated second desk with its own journal key', async () => {
    const left = driver();
    const first = await left.dispatch(checkInCommand());
    const previous = left.query.getMockImplementation()!;
    left.query.mockImplementation(async (text, params) => text.includes('FROM idempotency')
      ? { rows: [] } : previous(text, params));
    expect(await left.dispatch(checkInCommand(second))).toEqual(first);
    expect(left.calls('INSERT INTO visit_arrivals')).toHaveLength(1);
    expect(left.calls('INSERT INTO outbox_events')).toHaveLength(1);
    expect(left.calls('INSERT INTO idempotency')).toHaveLength(2);
  });

  it('marks reply loss unknown and recovers the opaque outcome without reusing a validation', async () => {
    const db = driver();
    const command = checkInCommand();
    await expect(db.dispatch(status(command.operationId!))).rejects.toMatchObject(code('UNKNOWN_OUTCOME'));
    db.drop();
    await expect(db.dispatch(command)).rejects.toMatchObject(code('UNKNOWN_OUTCOME'));
    expect(db.release).toHaveBeenCalledWith(true);
    const fresh = createPostgresReception({ ...db.options, resolveVisitorValidation: () => undefined });
    const result = await fresh.dispatch(status(command.operationId!));
    expect(result).toMatchObject({ outcome: { state: 'COMMITTED', version: 2 } });
    expect(await fresh.dispatch(command)).toMatchObject({ state: 'ARRIVED', version: 2 });
    expect(db.calls('INSERT INTO visit_arrivals')).toHaveLength(1);
    expect(db.calls('INSERT INTO outbox_events')).toHaveLength(1);
  });

  it('rejects an unverified grant or invalid input before writing', async () => {
    const db = driver();
    const base = checkInCommand();
    for (const [request, expected] of [
      [{ ...base, authority: undefined }, 'UNAUTHENTICATED'],
      [{ ...base, tenant: 'other' }, 'FORBIDDEN'],
      [{ ...base, campus: 'other' }, 'FORBIDDEN'],
      [{ ...base, operationId: undefined }, 'INVALID_INPUT'],
      [{ ...base, operation: 'createVisit' }, 'NOT_FOUND'],
      [{ ...base, authority: { ...receptionist, role: 'guard' } }, 'FORBIDDEN'],
      [{ ...base, authority: { ...receptionist, shiftId: undefined } }, 'FORBIDDEN'],
      [{ ...base, authority: { ...receptionist, grantVersion: 2 } }, 'FORBIDDEN'],
    ] as const) await expect(db.dispatch(request)).rejects.toMatchObject(code(expected));
    expect(db.query).not.toHaveBeenCalled();
  });

  it.each([
    [{ state: 'REVOKED' }, 'FORBIDDEN'], [{ state: 'CHECKED_OUT' }, 'FORBIDDEN'],
    [{ expired: true }, 'EXPIRED'], [{ started: false }, 'FORBIDDEN'], [{ version: '3' }, 'VERSION_CONFLICT'],
  ])('rolls back %j under the member lock', async (change, expected) => {
    const db = driver();
    Object.assign(db.member, change);
    await expect(db.dispatch(checkInCommand())).rejects.toMatchObject(code(expected));
    expect(db.calls('ROLLBACK')).toHaveLength(1);
    expect(db.calls('INSERT INTO')).toHaveLength(0);
  });

  it('does not trust a stale host or a missing Access validation', async () => {
    for (const db of [driver({ resolveHostGrantVersion: () => undefined }), driver({ resolveVisitorValidation: () => undefined })]) {
      await expect(db.dispatch(checkInCommand())).rejects.toMatchObject(code('FORBIDDEN'));
      expect(db.calls('INSERT INTO')).toHaveLength(0);
    }
  });

  it('aborts the row transition when host authority changes or the outbox business key collides', async () => {
    const turnover = driver({ resolveHostGrantVersion: vi.fn().mockReturnValueOnce(3).mockReturnValue(4) });
    await expect(turnover.dispatch(checkInCommand())).rejects.toMatchObject(code('FORBIDDEN'));
    expect(turnover.calls('INSERT INTO visit_arrivals')).toHaveLength(1);
    expect(turnover.calls('ROLLBACK')).toHaveLength(1);
    expect(turnover.calls('INSERT INTO outbox_events')).toHaveLength(0);

    const collision = driver();
    const previous = collision.query.getMockImplementation()!;
    collision.query.mockImplementation(async (text, params) => text.includes('INSERT INTO outbox_events')
      ? { rowCount: 0, rows: [], command: 'INSERT' } : previous(text, params));
    await expect(collision.dispatch(checkInCommand())).rejects.toMatchObject(code('CONFLICT'));
    expect(collision.calls('ROLLBACK')).toHaveLength(1);
    expect(collision.calls('COMMIT')).toHaveLength(0);
  });
});
