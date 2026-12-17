import { expect, it } from 'vitest';
import type { VisitorAccess, WorkplaceOptions } from '../src/index.ts';
import { claimReader, employee, fixture, guard, opening, outstanding, report, visit, visitor } from './fixtures.ts';

const submittedAt = new Date(opening).toISOString();
const body = { ownership: 'Private stitched label', evidenceRef: 'proof-OWNERSHIP' };
const verified = { expectedVersion: 1, decision: 'VERIFY', decisionRef: 'proof-VERIFY' };
const denied = { code: 'FORBIDDEN' };

async function guestClaim(changes: WorkplaceOptions = {}) {
  let grant: VisitorAccess | undefined = visit;
  const { run, service, advance } = fixture({ visitorAccess: async () => grant, ...changes });
  const { id: itemId } = await run(guard, 'reportWorkplaceItem', report);
  await run(guard, 'acceptItemCustody', { id: itemId, expectedVersion: 1 });
  const claim = await run(visitor, 'createItemClaim', { itemId, ...body });
  const lookup = outstanding(claim.id);
  const status = { ...visit, kind: 'CLAIM' as const, claimId: claim.id, version: claim.version };
  return {
    run, service, advance, itemId, claim, lookup, status,
    proof: () => service.resolveOutstandingClaim(lookup, claimReader),
    read: () => run(visitor, 'getItemClaim', { id: claim.id }),
    setGrant(value?: VisitorAccess) { grant = value; },
  };
}

it('binds W-03/04 proof to the visit, member, entitlement, tower, claimant and exact original opening time', async () => {
  const { claim, lookup, proof, service, advance, run } = await guestClaim();
  const expected = { ...lookup, openedAt: submittedAt, expiresAt: visit.expiresAt, open: true, version: 1 };
  expect(await proof()).toEqual(expected);
  for (const change of [
    { tenant: 'other' }, { campus: 'other' }, { resource: 'other' }, { id: 'other' }, { resourceId: 'other' },
    { memberId: 'other' }, { guestId: 'other' }, { entitlementId: 'other' }, { kind: 'ORDER' },
    { checkedOutAt: new Date(opening - 1).toISOString() }, { checkedOutAt: new Date(opening + 1).toISOString() },
    { checkedOutAt: 'invalid' },
  ]) expect(await service.resolveOutstandingClaim({ ...lookup, ...change }, claimReader)).toBeUndefined();
  for (const change of [{ role: 'visitor' }, { permissions: [] }]) {
    await expect(service.resolveOutstandingClaim(lookup, { ...claimReader, ...change })).rejects.toMatchObject(denied);
  }
  for (const scope of [{ tenant: 'other' }, { campus: 'other' }, { resource: 'other' }]) {
    expect(await service.resolveOutstandingClaim({ ...lookup, ...scope }, { ...claimReader, ...scope })).toBeUndefined();
  }
  advance(1);
  await run(guard, 'reviewItemClaim', { ...verified, id: claim.id });
  expect(await proof()).toEqual({ ...expected, version: 2 });
  advance(9);
  expect(await proof()).toBeUndefined();
});

it('hides status on return regardless of which claimant won, including an unreviewed competing claim', async () => {
  for (const otherWon of [false, true]) {
    const { itemId, claim, run, read, proof, setGrant, status } = await guestClaim();
    const employeeClaim = await run(employee, 'createItemClaim', { itemId, ownership: 'Different label' });
    const id = otherWon ? employeeClaim.id : claim.id;
    await run(guard, 'reviewItemClaim', { ...verified, id });
    setGrant(status);
    if (!otherWon) {
      await expect(read()).rejects.toMatchObject(denied);
      setGrant({ ...status, version: 2 });
    }
    expect((await read()).ownership).toBe('Withheld');
    await run(guard, 'recordItemReturn', { id, expectedVersion: 2, expectedItemVersion: 2, receiptRef: 'proof-RETURN' });
    expect(await proof()).toBeUndefined();
    await expect(read()).rejects.toMatchObject(denied);
  }
});

it('cannot turn an employee filing, a different member or a closed claim into guest evidence', async () => {
  const { itemId, claim, run, read, proof, lookup, setGrant, status, service } = await guestClaim();
  expect(await read()).toMatchObject(body);
  await expect(run({ ...employee, principal: visitor.principal }, 'createItemClaim', {
    itemId, ownership: 'Same principal with a different role',
  })).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(run({ ...employee, principal: visitor.principal }, 'getItemClaim', { id: claim.id }))
    .rejects.toMatchObject(denied);
  const second = await run(employee, 'createItemClaim', { itemId, ownership: 'Other claimant' });
  expect(await service.resolveOutstandingClaim({
    ...lookup, resourceId: second.id, guestId: employee.principal,
  }, claimReader)).toBeUndefined();
  for (const change of [{ id: 'other' }, { memberId: 'other' }, { entitlementId: 'other' }]) {
    setGrant({ ...visit, ...change });
    expect((await run(visitor, 'listItemClaims', {})).claims).toEqual([]);
    await expect(read()).rejects.toMatchObject(denied);
    setGrant({ ...status, ...change });
    await expect(read()).rejects.toMatchObject(denied);
  }
  for (const value of [undefined, { ...visit, guestId: 'intruder' }, { ...visit, expiresAt: 'invalid' },
    { ...visit, memberId: '' }, { ...status, claimId: 'other' }, { ...status, claimId: '' }, { ...status, version: 0 }]) {
    setGrant(value);
    await expect(read()).rejects.toMatchObject(denied);
  }
  setGrant(status);
  expect(await read()).toEqual({ ...claim, ownership: 'Withheld' });
  await expect(run(visitor, 'listItemClaims', {})).rejects.toMatchObject(denied);
  await expect(run(visitor, 'getWorkplaceOperation', { id: 'any' })).rejects.toMatchObject(denied);
  await run(guard, 'reviewItemClaim', { id: claim.id, expectedVersion: 1, decision: 'DENY', decisionRef: 'proof-DENY' });
  expect(await proof()).toBeUndefined();
  await expect(read()).rejects.toMatchObject(denied);
});

it('refuses revoked readers and does not leak visitor authority dependency failures', async () => {
  const { proof } = await guestClaim({ isCurrent: actor => actor.role !== claimReader.role });
  await expect(proof()).rejects.toMatchObject(denied);
  const { run } = fixture({ visitorAccess: async () => { throw new Error('private dependency failure'); } });
  await expect(run(visitor, 'getItemClaim', { id: 'other' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
});

it('refuses checkout during a claim write before storing any claimant record', async () => {
  let reads = 0;
  const { run } = fixture({
    visitorAccess: () => ++reads === 1 ? visit : { ...visit, kind: 'CLAIM', claimId: 'existing', version: 1 },
  });
  const { id } = await run(guard, 'reportWorkplaceItem', report);
  await run(guard, 'acceptItemCustody', { id, expectedVersion: 1 });
  await expect(run(visitor, 'createItemClaim', { itemId: id, ...body })).rejects.toMatchObject(denied);
  expect((await run(guard, 'listItemClaims', {})).claims).toEqual([]);
});
