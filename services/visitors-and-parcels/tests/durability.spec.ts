import { randomUUID } from 'node:crypto';
import type { Pool } from '@rmz/db-core';
import { describe, expect, it } from 'vitest';
import { createService, type OutstandingOwnerProof } from '../src/index.ts';
import {
  actor, desk, fixture, host, meeting, period, permissions, recipient, shipment, site, window, worker,
} from './durability-fixture.ts';

// Single-scope pg boundary for failure injection. Use the real repository codec, runtime
// and handlers. The integration harness separately exercises SQL and competing connections.
function driver() {
  type Row = Record<string, unknown>;
  let rows = new Map<unknown, Row>();
  let receipts = new Map<unknown, Row>();
  let events: unknown[] = [];
  let rejectOutbox = false;
  let dropCommit = false;
  async function connect() {
    let state = 'I';
    const pending = new Map(rows);
    const journal = new Map(receipts);
    const outbox = [...events];
    async function query(sql: string, params: unknown[] = []) {
      if (sql === 'BEGIN') state = 'T';
      else if (sql === 'ROLLBACK') state = 'I';
      else if (sql === 'COMMIT') {
        state = 'I';
        rows = pending;
        receipts = journal;
        events = outbox;
        if (dropCommit) {
          dropCommit = false;
          throw new Error('Synthetic socket loss after commit');
        }
      } else if (sql.includes('FROM rmz_records')) {
        // The runtime reads its private receipt binding by hash, separately from domain rows.
        const selected = [...pending.values()].filter(row => params.length === 3
          ? row.collection !== 'rmzRuntimeReceiptBindings'
          : params[3] === row.collection && (params.length === 4 || params[4] === row.key_hash));
        if (sql.includes('DESC')) selected.reverse();
        const rows = sql.includes('LIMIT 1') ? selected.slice(0, 1) : selected;
        return { rows, rowCount: rows.length };
      } else if (sql.includes('INSERT INTO rmz_records') || sql.includes('UPDATE rmz_records')) {
        const [, , , collection, kind, key_hash, position, version, ciphertext] = params;
        pending.set(key_hash, { collection, kind, key_hash, position, version, ciphertext });
      } else if (sql.includes('FROM idempotency')) {
        const prior = journal.get(params[7]);
        return { rows: prior ? [prior] : [], rowCount: prior ? 1 : 0 };
      } else if (sql.includes('INSERT INTO idempotency')) {
        journal.set(params[1], { request_digest: params[2], outcome: JSON.parse(String(params[3])) });
      } else if (sql.includes('INSERT INTO outbox_events')) {
        if (rejectOutbox) throw new Error('Synthetic write refusal');
        outbox.push(JSON.parse(String(params[1])));
      }
      return { command: sql, rowCount: 1, rows: [] };
    }
    return { query, getTransactionStatus: () => state, release() {} };
  }
  return {
    pool: { connect } as unknown as Pool,
    get rows() { return [...rows.values()]; },
    get events() { return events; },
    reject(value: boolean) { rejectOutbox = value; },
    loseCommit() { dropCommit = true; },
  };
}

describe('Visitors and parcels · scoped transaction wiring', () => {
  it('requires matching owner evidence on the worker and the scoped guest route after checkout', async () => {
    const pg = driver();
    let owner: OutstandingOwnerProof | undefined;
    const db = fixture(pg.pool, { resolveOutstanding: async () => owner });
    const { id, members } = await db.call(host, 'createVisit', meeting);
    const { memberId, guestId } = members[0];
    const { resource, entitlementId } = await db.entitlement(memberId);
    const { checkedOutAt } = await db.call(desk, 'checkOutVisitor', { id, memberId, expectedVersion: 1 });
    const claim = { id, memberId, kind: 'CLAIM' as const, resourceId: 'claim-a' };
    const request = { ...site, ...claim, guestId };
    const guest = actor(guestId, 'visitor', claim.resourceId);
    const live = {
      ...request, checkedOutAt, resource, entitlementId,
      open: true, version: 2, openedAt: window.startsAt, expiresAt: window.endsAt,
    };
    const lookup = () => db.service.run(worker, permissions.outstanding, s => s.lookupOutstandingVisitEntitlement(request));
    const read = () => db.call(guest, 'getOutstandingVisitService', claim);
    const refused = (result: Promise<unknown>, code = 'FORBIDDEN') => expect(result).rejects.toMatchObject({ code });
    await refused(createService().lookupOutstandingVisitEntitlement(request));
    await refused(lookup());
    const mismatches: Partial<OutstandingOwnerProof>[] = [
      { tenant: 'foreign' }, { campus: 'other' }, { resource: 'other-tower' }, { guestId: 'other' },
      { id: 'different-visit' }, { memberId: 'other-member' }, { entitlementId: 'old-pass' },
      { kind: 'ORDER' }, { resourceId: 'different-claim' }, { open: false }, { checkedOutAt: window.startsAt },
      { openedAt: window.endsAt }, { openedAt: 'invalid' }, { expiresAt: 'invalid' },
      { version: 0 }, { version: -1 }, { version: 1.5 }, { version: Number.MAX_SAFE_INTEGER + 1 },
    ];
    for (const mismatch of mismatches) {
      owner = { ...live, ...mismatch };
      await refused(lookup());
      await refused(read());
    }
    owner = { ...live, expiresAt: checkedOutAt };
    await refused(lookup(), 'EXPIRED');
    await refused(read(), 'EXPIRED');
    owner = live;
    await refused(db.service.run(worker, permissions.outstanding, s =>
      s.lookupOutstandingVisitEntitlement({ ...request, ...{ resource: 'forged' } })));
    await refused(db.call({ ...guest, principal: 'copied-link' }, 'getOutstandingVisitService', claim));
    expect(await lookup()).toMatchObject({ visitId: id, entitlementId, guestId, resource, version: 2 });
    expect(await read()).toEqual({ kind: 'CLAIM', resourceId: claim.resourceId, version: 2, expiresAt: window.endsAt });
    db.revoked.add(host.sessionId);
    await refused(lookup());
    db.revoked.delete(host.sessionId);
    await db.call(host, 'revokeVisitMember', { id, memberId, expectedVersion: 2 });
    await refused(lookup());
    await refused(read());
  });

  it('rolls back an arrival and its receipt when the canonical outbox insert fails', async () => {
    const pg = driver();
    const db = fixture(pg.pool);
    const { id, members } = await db.call(host, 'createVisit', meeting);
    const { memberId } = members[0];
    const pass = await db.entitlement(memberId);
    db.scans.set('scan', {
      kind: 'VISITOR', purpose: 'RECEPTION', readerId: 'tower', scanId: 'scan',
      memberId, version: 1, entitlementId: pass.entitlementId,
    });
    const command = { id, memberId, validationId: 'scan', expectedVersion: 1 };
    const operationId = randomUUID();
    pg.reject(true);
    await expect(db.call(desk, 'checkInVisitor', command, operationId)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(await db.outbox()).toEqual([]);
    expect((await db.call(host, 'listExpectedVisitors', period)).visits[0].arrivalCount).toBe(0);
    pg.reject(false);
    const result = await db.call(desk, 'checkInVisitor', command, operationId);
    db.restart(pg.pool);
    db.scans.clear();
    expect(await db.call(desk, 'checkInVisitor', command, operationId)).toEqual(result);
    expect(pg.events).toHaveLength(1);
    expect(await db.outbox()).toEqual(pg.events);
    const proof = await db.service.run(worker, permissions.consume, s => s.confirmArrival(pg.events[0]));
    expect(proof).toMatchObject({ grantId: host.grantId, arrivalId: result.arrivalId, resource: desk.resource });
    await db.call(desk, 'checkOutVisitor', { id, memberId, expectedVersion: 2 });
    await expect(db.call(desk, 'checkInVisitor', command, operationId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('reconciles a lost acknowledgement and rechecks the host grant before replay', async () => {
    const pg = driver();
    const db = fixture(pg.pool);
    const id = randomUUID();
    pg.loseCommit();
    await expect(db.call(host, 'createVisit', meeting, id)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    db.restart(pg.pool);
    const { outcome } = await db.call(host, 'getVisitorOperationStatus', { id });
    const visit = await db.call(host, 'createVisit', meeting, id);
    expect(outcome).toEqual({ state: 'COMMITTED', resultId: visit.id, version: 1 });
    expect(await db.notices()).toHaveLength(1);
    expect(pg.rows.filter(row => row.collection === 'visitMembers')).toHaveLength(2);
    expect(pg.rows.every(row => Buffer.isBuffer(row.ciphertext))).toBe(true);
    db.revoked.add(host.sessionId);
    await expect(db.call(host, 'createVisit', meeting, id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(db.entitlement(visit.members[0].memberId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rolls back the roster when the host loses authority at commit', async () => {
    const pg = driver();
    let checks = 0;
    const db = fixture(pg.pool, { isHostActive: () => ++checks === 1 });
    await expect(db.call(host, 'createVisit', meeting)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await db.notices()).toEqual([]);
    expect((await db.call(desk, 'listExpectedVisitors', period)).visits).toEqual([]);
  });

  it('permits a single delivery worker read and retains the failed attempt limit across new instances', async () => {
    const pg = driver();
    const db = fixture(pg.pool, { sealPickupCode: () => { throw new Error('No delivery before commit'); } });
    const { id } = await db.call(desk, 'logParcel', { ...shipment, action: 'RECEIVE' });
    await db.call(recipient, 'decideParcelRelease', { id, expectedVersion: 1, decision: 'APPROVED' });
    const key = randomUUID();
    const issue = { id, expectedVersion: 2, reason: 'INITIAL' as const };
    const requested = await db.call(recipient, 'requestParcelPickupCode', issue, key);
    db.restart(pg.pool);
    const take = (a: typeof worker) => db.service.run(a, permissions.code, s => s.takePickupCode(requested.intentId));
    const wrongRole = { ...actor('employee', 'employee'), permissions: [permissions.code] };
    await expect(take(wrongRole)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(take({ ...worker, resource: 'other' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const code = await take(worker);
    expect(code).toMatch(/^\d{6}$/);
    db.restart(pg.pool);
    expect((await db.call(recipient, 'getParcelPickupCode', { id })).pickupCode).toEqual(code);
    await expect(db.call(desk, 'getParcelPickupCode', { id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await db.call(recipient, 'requestParcelPickupCode', issue, key)).toEqual(requested);
    await expect(take(worker)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const notices = await db.notices();
    expect(notices).toHaveLength(2);
    expect(notices[1]).not.toHaveProperty('pickupCode');
    expect(notices[1]).not.toHaveProperty('sealedRef');
    const invalid = code === '000000' ? '111111' : '000000';
    const collect = {
      id, expectedVersion: 3, recipientProofId: 'recipient-proof', locationId: shipment.locationId, pickupCode: invalid,
    };
    for (let i = 0; i < 5; i++) {
      await expect(db.call(desk, 'collectParcel', collect)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      db.restart(pg.pool);
    }
    await expect(db.call(desk, 'collectParcel', { ...collect, pickupCode: code }))
      .rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await expect(db.call(recipient, 'getParcelPickupCode', { id })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect((await db.audit()).filter(a => a.reason === 'CODE_REJECTED')).toHaveLength(5);
    const next = await db.call(recipient, 'requestParcelPickupCode', { id, expectedVersion: 3, reason: 'LOST' });
    db.advance(10 * 60_000);
    await expect(db.code(next.intentId)).rejects.toMatchObject({ code: 'EXPIRED' });
    await expect(db.call(recipient, 'getParcelPickupCode', { id })).rejects.toMatchObject({ code: 'EXPIRED' });
  });
});
