import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { operations as op, type Input } from '@rmz/contracts';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import { createService, isVisitorGrant, type VisitorEligibility, type VisitorGrant } from '../src/index.ts';
import { at, guestSite, guestSource, memberA, memberB, parkingPolicy, parkingProof, signal } from './guest.ts';

function visitor() {
  const f = guestSource();
  const service = createService({ ...f.options, onSession: records => { grants = records.filter(isVisitorGrant); } });
  let grants: VisitorGrant[] = [];
  async function login(input: Input<'verifySignIn'>) {
    grants = [];
    await service.dispatch({ ...guestSite, operation: 'verifySignIn', domain: domain.name, input,
      operationId: randomUUID(), correlationId: randomUUID() });
    return grants;
  }
  return { ...f, service, login };
}
const food: VisitorEligibility = {
  ...parkingPolicy, services: ['FOOD', 'FOOD_PAYMENT'], outletIds: ['cafe-2', 'cafe-1'],
};
const payments = [
  op.getPaymentIntent.permission, op.getPaymentMethods.permission, op.startPaymentAttempt.permission,
  op.getFinanceOperation.permission,
];

test('active eligibility requires explicit opt-in, matching ownership and an unexpired server policy', async () => {
  const f = visitor();
  f.offer('first', food);
  const [guest] = await f.login(f.first);
  expect(guest.services).toBeUndefined();
  expect(guest.authority.permissions).not.toContain(op.getOutletMenu.permission);
  for (const bad of [
    undefined, { ...food, guestId: 'other' }, { ...food, tenant: 'other' }, { ...food, campus: 'other' },
    { ...food, memberId: memberB.memberId }, { ...food, visitId: memberB.visitId }, { ...food, towerId: memberB.towerId },
    { ...food, entitlementId: memberB.entitlementId }, { ...food, expiresAt: at(59000) }, { ...food, version: 0 },
    { ...food, outletIds: [] }, { ...food, outletIds: [guestSite.campus] }, { ...food, outletIds: ['cafe', 'cafe'] },
    parkingPolicy, { ...food, services: ['FOOD_PAYMENT'] as const },
  ]) {
    const id = randomUUID();
    const input = f.invite(id, { kind: 'VISIT', ...memberA, services: food.services });
    f.offer(id, bad);
    const [parent] = await f.login(input);
    expect(parent.authority.permissions).toEqual(guest.authority.permissions);
    expect(parent.services).toBeUndefined();
    f.offer(id, food);
    expect(f.service.lookup(parent.authority)?.authority.permissions).toEqual(guest.authority.permissions);
  }
});

test('food permissions and payer eligibility stay on the selected visit and never flow to its tower', async () => {
  const f = visitor();
  const input = f.invite('meals', { kind: 'VISIT', ...memberA, services: food.services });
  f.offer('meals', food);
  const [parent, tower] = await f.login(input);
  expect(parent).toMatchObject({ kind: 'VISIT', version: 1, services: food.services, eligibilityVersion: 2,
    outletIds: ['cafe-1', 'cafe-2'], authority: { resource: memberA.memberId } });
  const rights = [
    op.getOutletMenu.permission, op.quoteFoodCart.permission, op.placeFoodOrder.permission,
    op.getFoodOperation.permission, op.getFoodOrder.permission, op.createPaymentIntent.permission, ...payments,
  ];
  for (const permission of rights) {
    expect(parent.authority.permissions).toContain(permission);
    expect(tower.authority.permissions).not.toContain(permission);
  }
  expect(parent.authority.permissions).not.toContain(op.getFoodPickupCode.permission);
  expect(parent.authority.permissions).not.toContain(op.getParkingSession.permission);
  const limited = f.invite('menu', { kind: 'VISIT', ...memberB, services: ['FOOD'] });
  f.offer('menu', { ...food, ...memberB });
  const [other] = await f.login(limited);
  expect(other.authority.permissions).toContain(op.getOutletMenu.permission);
  expect(other.authority.permissions).not.toContain(op.createPaymentIntent.permission);
  expect(f.service.lookup({ ...parent.authority, sessionId: other.authority.sessionId })).toBeNull();
  f.offer('meals', { ...food, version: 3 });
  expect(f.service.lookup(parent.authority)?.authority.permissions).not.toContain(op.getOutletMenu.permission);
  f.offer('meals', food);
  expect(f.service.lookup(parent.authority)?.authority.permissions).not.toContain(op.createPaymentIntent.permission);
  expect(f.service.lookup(parent.authority)?.authority.permissions).toContain(op.issueCampusCredential.permission);
  f.advance(400000 - 59000);
  expect(f.service.lookup(other.authority)?.authority.permissions).not.toContain(op.getOutletMenu.permission);
});

test('parking funding requires one matching S04 ticket, exact obligation and a current, explicitly issued revision', async () => {
  const f = visitor();
  const input = f.invite('ticket', { kind: 'VISIT', ...memberA, services: parkingPolicy.services });
  f.offer('ticket', parkingPolicy);
  const [member, tower] = await f.login(input);
  expect(member.services).toEqual(['PARKING']);
  expect(member.authority.permissions).toContain(op.requestValetReturn.permission);
  expect(member.authority.permissions).toContain(op.getMobilityOperation.permission);
  for (const permission of payments) expect(member.authority.permissions).not.toContain(permission);
  const refresh = () => f.service.parkingGrant(member.authority, signal);
  for (const bad of [
    undefined, { ...parkingProof, tenant: 'other' }, { ...parkingProof, campus: 'other' },
    { ...parkingProof, resource: 'other' }, { ...parkingProof, guestId: 'other' },
    { ...parkingProof, visitId: 'other' }, { ...parkingProof, memberId: 'other' },
    { ...parkingProof, entitlementId: 'other' }, { ...parkingProof, resourceId: guestSite.campus },
    { ...parkingProof, obligationId: '' }, { ...parkingProof, version: 0 },
    { ...parkingProof, openedAt: at(60000) }, { ...parkingProof, expiresAt: at(59000) },
  ]) {
    f.offer('ticket', { ...parkingPolicy, parking: bad });
    expect(await refresh()).toBeNull();
  }
  f.offer('ticket', { ...parkingPolicy, parking: parkingProof });
  expect(await f.service.parkingGrant(tower.authority, signal)).toBeNull();
  expect(await f.service.parkingGrant(member.authority, AbortSignal.abort())).toBeNull();
  const child = await refresh();
  expect(child).toMatchObject({ kind: 'VISIT_PARKING_PAYMENT', parentGrantId: member.authority.grantId,
    services: ['PARKING_PAYMENT'], resourceId: parkingProof.resourceId, obligationId: parkingProof.obligationId,
    parkingVersion: 3, eligibilityVersion: 2, grantEndsAtMs: Date.parse(parkingProof.expiresAt),
    authority: { grantVersion: 3, resource: parkingProof.resourceId, permissions: payments } });
  expect(await f.service.parkingGrant(child!.authority, signal)).toBeNull();
  f.offer('ticket', { ...parkingPolicy, parking: { ...parkingProof, obligationId: 'changed' } });
  expect(f.service.lookup(child!.authority)).toBeNull();
  f.offer('ticket', { ...parkingPolicy, parking: parkingProof });
  expect(await refresh()).toBeNull();
  f.offer('ticket', { ...parkingPolicy, parking: { ...parkingProof, version: 4 } });
  const fresh = await refresh();
  expect(fresh?.authority.grantVersion).toBe(4);
  expect(f.service.lookup(child!.authority)).toBeNull();
  f.advance(210000 - 59000);
  expect(f.service.lookup(fresh!.authority)).toBeNull();
  expect(f.service.lookup(member.authority)?.authority.permissions).toContain(op.getParkingSession.permission);
});

const after = {
  ORDER: [op.getFoodOrder.permission],
  RETURN: [op.getParkingSession.permission],
  PARKING_PAYMENT: [op.getParkingSession.permission, ...payments],
};
for (const kind of ['ORDER', 'RETURN', 'PARKING_PAYMENT'] as const) {
  test(kind + ' accepts only the named service, fresh owner revision and exact guest after checkout', async () => {
    const f = visitor();
    const [active] = await f.login(f.first);
    const assignment = { ...memberA, kind, resourceId: 'outstanding-service' };
    const valid = f.invite('fresh', assignment);
    const proof = f.evidence.get('fresh');
    if (!proof || proof === true || proof.kind !== kind) throw new Error('missing proof');
    for (const invalid of [
      { ...proof, guestId: 'other' }, { ...proof, tenant: 'other' }, { ...proof, campus: 'other' },
      { ...proof, memberId: 'other' }, { ...proof, entitlementId: 'other' }, { ...proof, resource: 'other' },
      { ...proof, kind: 'CLAIM' as const }, { ...proof, resourceId: 'other' }, { ...proof, openedAt: at(60000) },
      { ...proof, checkedOutAt: at(60000) }, { ...proof, expiresAt: at(59000) },
    ]) {
      const id = randomUUID();
      const forged = f.invite(id, assignment);
      f.evidence.set(id, invalid);
      await expect(f.login(forged)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      f.evidence.set(id, proof);
      await expect(f.login(forged)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    }
    const records = await f.login(valid);
    expect(records).toHaveLength(1);
    const [row] = records;
    expect(row).toMatchObject({ kind, resourceId: assignment.resourceId, version: 1, grantEndsAtMs: 359000 });
    expect(row.authority.resource).toBe(assignment.resourceId);
    expect(row.authority.permissions).toEqual([op.getOutstandingVisitService.permission, ...after[kind]]);
    expect(f.service.lookup(active.authority)).toBeNull();
    expect(await f.service.parkingGrant(row.authority, signal)).toBeNull();
    await expect(f.login(valid)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    f.evidence.set('fresh', { ...proof, version: 2 });
    expect(f.service.lookup(row.authority)).toBeNull();
    f.evidence.set('fresh', proof);
    expect(f.service.lookup(row.authority)).toBeNull();
  });
}
