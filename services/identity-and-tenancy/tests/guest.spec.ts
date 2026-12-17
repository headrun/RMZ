import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { operations as op, type Input } from '@rmz/contracts';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import { createService, type VisitorActive, type VisitorEvidence, type VisitorGrant } from '../src/index.ts';
import { at, guestSite as site, guestSource, memberA, memberB, signal } from './guest.ts';

function fixture(f = guestSource(), visitorActive: VisitorActive | undefined = f.options.visitorActive) {
  const sessions: VisitorGrant[][] = [];
  const service = createService({ ...f.options, visitorActive, onSession: records => { sessions.push(records as VisitorGrant[]); } });
  const signIn = (input: Input<'verifySignIn'>) => service.dispatch({
    ...site, domain: domain.name, operation: 'verifySignIn', operationId: randomUUID(), correlationId: randomUUID(), input,
  });
  return { ...f, service, sessions, signIn };
}
const denied = { code: 'UNAUTHENTICATED' };

test('a guest needs the exact live visit proof, not just an account or a callback flag', async () => {
  const sample = guestSource().evidence.get('first') as VisitorEvidence;
  for (const invalid of [
    undefined, true, false, { ...sample, tenant: 'other' }, { ...sample, campus: 'other' },
    { ...sample, holder: 'other' }, { ...sample, memberId: memberB.memberId }, { ...sample, visitId: memberB.visitId },
    { ...sample, entitlementId: memberB.entitlementId }, { ...sample, resource: memberB.towerId },
    { ...sample, startsAt: at(60000) }, { ...sample, version: 0 }, { ...sample, expiresAt: at(59000) },
  ]) {
    const f = fixture(guestSource(), () => invalid);
    await expect(f.signIn(f.first)).rejects.toMatchObject(denied);
    expect(f.sessions).toHaveLength(0);
  }
  const f = fixture(guestSource(), () => { throw new Error('source unavailable'); });
  await expect(f.signIn(f.first)).rejects.toMatchObject(denied);
  expect(f.sessions).toHaveLength(0);
});

test('a new proof for a claim rejects wrong ownership, scope or checkout timing and consumes even on denial', async () => {
  const f = fixture();
  const claim = { ...memberA, kind: 'CLAIM', claimId: 'lost-property' } as const;
  const sample = guestSource();
  sample.invite('sample', claim);
  const proof = sample.evidence.get('sample') as VisitorEvidence;
  for (const invalid of [
    false, true, f.evidence.get('first')!, { ...proof, guestId: 'other' }, { ...proof, resourceId: 'other' },
    { ...proof, resource: memberB.towerId }, { ...proof, memberId: memberB.memberId }, { ...proof, version: -1 },
    { ...proof, openedAt: at(56000) }, { ...proof, checkedOutAt: at(60000) }, { ...proof, expiresAt: at(59000) },
  ]) {
    const id = randomUUID();
    const input = f.invite(id, claim);
    f.evidence.set(id, invalid);
    await expect(f.signIn(input)).rejects.toMatchObject(denied);
    f.evidence.set(id, proof);
    await expect(f.signIn(input)).rejects.toMatchObject(denied);
  }
  expect(f.sessions).toHaveLength(0);
});

test('a credential exchange binds only the supplied visit even on the same tower and blocks stale projections', async () => {
  const guest = guestSource();
  const adjacent = guest.invite('adjacent', { ...memberB, towerId: memberA.towerId, kind: 'VISIT' });
  const f = fixture(guest);
  await f.signIn(f.first);
  await f.signIn(adjacent);
  const [[primary, child], [other, otherChild]] = f.sessions;
  expect(primary).toMatchObject({ ...memberA, kind: 'VISIT', invitationId: 'first' });
  expect(child).toMatchObject({ ...memberA, kind: 'VISIT_TOWER', parentGrantId: primary.authority.grantId });
  expect(child.authority.resource).toBe(otherChild.authority.resource);
  expect(child.authority.grantId).not.toBe(otherChild.authority.grantId);
  expect(child.authority.permissions).toEqual([
    op.listWayfindingLocations.permission, op.getIndoorRoute.permission, op.reportWorkplaceItem.permission,
    op.createItemClaim.permission, op.getItemClaim.permission, op.getWorkplaceOperation.permission,
  ]);
  expect(primary.authority.permissions).toContain(op.getVisitorItinerary.permission);
  expect(primary.authority.permissions).not.toContain(op.createRefund.permission);
  expect(primary.authority.permissions).not.toContain(op.createItemClaim.permission);
  expect(f.service.lookup({ ...child.authority, sessionId: other.authority.sessionId })).toBeNull();
  const proof = f.evidence.get('first') as VisitorEvidence;
  f.evidence.set('first', { ...proof, version: 2 });
  expect(f.service.lookup(primary.authority)).toMatchObject({ kind: 'VISIT' });
  f.evidence.set('first', proof);
  expect(await f.service.writer(child.authority, signal)).toBeNull();
  f.evidence.set('first', { ...proof, version: 2 });
  expect(f.service.lookup(primary.authority)).toBeNull();
  expect(f.service.lookup(otherChild.authority)).toMatchObject({ kind: 'VISIT_TOWER' });
  f.advance(610000 - 59000);
  expect(f.service.lookup(other.authority)).toBeNull();
});

test('an exact status session ends permanently on a missing or changed owner response', async () => {
  for (const change of ['unavailable', 'wrong-owner', 'version', 'closed']) {
    const f = fixture();
    await f.signIn(f.first);
    await f.signIn(f.invite('claim', { ...memberA, kind: 'CLAIM', claimId: 'claim-a' }));
    const [active, [parent, tower]] = f.sessions;
    for (const before of active) expect(f.service.lookup(before.authority)).toBeNull();
    expect(parent).toMatchObject({ ...memberA, kind: 'CLAIM', claimId: 'claim-a', invitationId: 'claim' });
    expect(tower).toMatchObject({ ...memberA, kind: 'CLAIM_TOWER', claimId: 'claim-a', parentGrantId: parent.authority.grantId });
    expect(parent.authority.permissions).toEqual([op.getOutstandingVisitService.permission]);
    expect(tower.authority.permissions).toEqual([op.getItemClaim.permission]);
    const proof = f.evidence.get('claim');
    if (!proof || proof === true || proof.kind !== 'CLAIM') throw new Error('claim fixture missing');
    if (change === 'unavailable') f.evidence.delete('claim');
    if (change === 'wrong-owner') f.evidence.set('claim', { ...proof, guestId: 'different' });
    if (change === 'version') f.evidence.set('claim', { ...proof, version: 2 });
    if (change === 'closed') f.evidence.set('claim', false);
    expect(f.service.lookup(tower.authority)).toBeNull();
    f.evidence.set('claim', proof);
    expect(f.service.lookup(parent.authority)).toBeNull();
  }
});

test('legacy guests receive only identity permissions and cannot select between overlapping visits', async () => {
  const seed = guestSource();
  const initial = seed.options.visitors![0];
  delete initial.assignment;
  const ambiguous = fixture(seed, () => true);
  await expect(ambiguous.signIn(ambiguous.first)).rejects.toMatchObject(denied);
  seed.options.accounts![0].grants.pop();
  const single = fixture(seed, () => true);
  await single.signIn(single.first);
  const [records] = single.sessions;
  expect(records).toHaveLength(1);
  expect(records[0].authority.permissions.every(p => p.startsWith(domain.name + '.'))).toBe(true);
});
