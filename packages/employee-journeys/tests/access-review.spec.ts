import { operations as op, type Output } from '@rmz/contracts';
import { expect, it, vi } from 'vitest';
import { PendingAction, type Pending } from '../src/index.ts';
import { actor, binding, identity, provision } from './fixture.ts';

const submitted = op.requestAccessReview.output.parse(op.requestAccessReview.example.output);
const approved = { ...submitted, state: 'APPROVED' as const, version: 2, decidedAt: '2026-12-16T03:35:00Z' };

it('03R requests a review once under the primary grant and leaves the signed-in authority unchanged', async () => {
  let review: Output<'requestAccessReview'> | undefined;
  const f = provision(req => {
    if (req.method === 'POST') {
      expect(req.body).toBe('{}');
      expect(f.pending.open.get(req.headers['idempotency-key'])).toMatchObject({
        operation: 'requestAccessReview', grantId: actor.grantId, businessId: actor.grantId,
      });
      review = review ? { ...submitted, caseId: 'second' } : submitted;
      return review;
    }
    return review ? { review } : {};
  });
  const e = await f.start();
  expect(await e.access.reviewStatus()).toEqual({});
  const first = e.access.requestReview();
  await expect(e.access.requestReview()).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await first).toEqual(submitted);
  await expect(e.access.requestReview()).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(f.requests.filter(req => req.method === 'POST')).toHaveLength(1);
  review = approved;
  expect((await e.access.reviewStatus()).review).toEqual(approved);
  expect(e.verificationLevel).toBe(identity.grants[0].level);
  expect((await e.access.requestReview()).caseId).toBe('second');
  expect(f.pending.open.size).toBe(0);
  await e.close();
  await expect(e.access.reviewStatus()).rejects.toMatchObject({ name: 'InactiveSessionError' });
});

it('03R requires both the employee scope and a journal before creating a case', async () => {
  const permissions = actor.permissions.filter(permission => permission !== op.requestAccessReview.permission);
  const spoof = vi.fn();
  const f = provision(vi.fn(), { identity: binding(() => identity, { ...actor, permissions }),
    actions: { requestAccessReview: binding(spoof) } });
  const e = await f.start();
  await expect(e.access.requestReview()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(spoof).not.toHaveBeenCalled();
  expect(f.pending.reserve).not.toHaveBeenCalled();
  await e.close();
  const noStore = provision(() => ({}), { journal: undefined });
  const blocked = await noStore.start();
  await expect(blocked.access.requestReview()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(noStore.requests.every(req => req.method === 'GET')).toBe(true);
  await blocked.close();
});

it('03R retains an interrupted review until the original operation and case agree on a fresh session', async () => {
  const before = provision(req => {
    if (req.method === 'POST') throw new Error('Interrupted');
    return {};
  });
  const first = await before.start();
  const lost = await first.access.requestReview().catch(error => error);
  expect(lost).toBeInstanceOf(PendingAction);
  const ref: Pending = lost.reference;
  expect(ref.operationId).toBe(before.requests.at(-1)?.headers['idempotency-key']);
  expect(JSON.stringify(ref)).not.toContain('caseId');
  await first.close();

  let outcome: Output<'getIdentityOperation'> = { operationId: ref.operationId, version: 1, state: 'MISSING' };
  let review: Output<'requestAccessReview'> | undefined;
  const after = provision(req => {
    if (req.path.endsWith('/' + ref.operationId)) return outcome;
    if (req.path.endsWith('/current')) return review ? { review } : {};
    throw new Error('Unexpected request');
  }, { journal: before.pending });
  const next = await after.start();
  for (const key of ['grantId', 'campus', 'tenant', 'principal', 'resource', 'businessId']) {
    await expect(next.recover({ ...ref, [key]: 'other' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
  expect(after.requests).toHaveLength(1);
  expect(await next.recover(ref)).toEqual(outcome);
  outcome = { ...outcome, state: 'COMMITTED', resultRef: submitted.caseId };
  await expect(next.recover(ref)).rejects.toBeInstanceOf(PendingAction);
  review = { ...approved, caseId: 'another' };
  await expect(next.recover(ref)).rejects.toBeInstanceOf(PendingAction);
  expect(before.pending.open.size).toBe(1);
  review = approved;
  expect(await next.recover(ref)).toEqual(approved);
  expect(before.pending.open.size).toBe(0);
  expect(after.requests.every(req => req.method === 'GET')).toBe(true);
  await next.close();
});
