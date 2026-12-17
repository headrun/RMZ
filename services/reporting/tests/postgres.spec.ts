import { describe, expect, it, vi } from 'vitest';
import type { Pool } from '@rmz/db-core';
import { createPostgresService, workerPermissions } from '../src/index.ts';
import { contentProof } from '../src/repairs.ts';
import { actor, scope, selection } from './fixtures.ts';

describe('reporting transaction entry', () => {
  it('requires an explicit freshness boundary and checks the actor before opening the worker transaction', async () => {
    const connect = vi.fn();
    const persistence = { pool: { connect } as unknown as Pool, key: new Uint8Array(32), verify: async () => false };
    expect(() => createPostgresService({ maxSnapshotAgeMs: 0 }, persistence)).toThrow('freshness');
    const db = createPostgresService({ maxSnapshotAgeMs: 100 }, persistence);
    await expect(db.refreshSnapshot({ ...actor, role: 'reporting-worker', permissions: [workerPermissions.snapshot] },
      actor, selection)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(connect).not.toHaveBeenCalled();
  });

  it('rejects constructed or out-of-order content proofs and a source that cannot verify them', async () => {
    const target = { source: '/services/content-and-community', subject: 'post', eventId: 'notice', entityVersion: 3 };
    const create = { operation: 'createPublication', id: 'draft' } as const;
    const schedule = { operation: 'schedulePublication', id: 'schedule' } as const;
    const refs = [create, schedule];
    expect(() => contentProof({ ...target, source: '/services/bookings' }, refs)).toThrow('FORBIDDEN');
    expect(() => contentProof({ ...target, subject: '' }, refs)).toThrow('INVALID_INPUT');
    expect(() => contentProof(target, [schedule, create])).toThrow('INVALID_INPUT');
    expect(() => contentProof(target, [create, { ...schedule, id: create.id }])).toThrow('INVALID_INPUT');
    const injected = { ...create, outcome: { status: 'COMMITTED', id: target.subject, version: 1 } };
    expect(() => contentProof(target, [injected, schedule])).toThrow('INVALID_INPUT');
    expect(() => contentProof(target, Array(257).fill(create))).toThrow('RATE_LIMITED');
    const proof = contentProof(target, refs);
    await expect(proof.verify(scope)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(proof.verify(scope, async () => { throw new Error('timeout'); })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(proof.verify(scope, async () => { throw Object.assign(new Error(), { code: 'FORBIDDEN' }); }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(proof.verify(scope, async () => ({ outcome: { status: 'COMMITTED', id: 'post', version: 2 } })))
      .rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(proof.verify(scope, async () => ({ outcome: { status: 'MISSING' } }))).resolves.toBe(false);
  });
});
