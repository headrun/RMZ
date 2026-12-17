import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { operations as op, type Authority, type Input, type Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import type { GrantRecord } from '@rmz/auth-rbac';
import type { Pool } from '@rmz/db-core';
import { createAdminPasswordVerifier, createPostgresService, isVisitorGrant, type VisitorGrant } from '../src/index.ts';
import { guestSite as site, guestSource, memberA, memberB, parkingPolicy, parkingProof, signal } from './guest.ts';

export async function guestExercise(pool: Pool, restart: () => Promise<Pool>, key: Buffer) {
  const f = guestSource();
  const password = randomBytes(32).toString('base64url');
  const verifier = await createAdminPasswordVerifier(password);
  f.options.accounts?.push({ uid: 'guest-admin', totpSecret: Buffer.from('12345678901234567890123456789012'),
    passwordVerifier: verifier, grants: [{ role: 'site-admin', tenantId: site.tenant, campusId: site.campus,
      resourceId: site.tenant, level: 3 }] });
  const sessions = new Map<string, GrantRecord[]>();
  let otp = '';
  f.options.onSession = (records, receipt) => { sessions.set(receipt.result.sessionId, records); };
  f.options.sendOtp = delivery => { otp = delivery.otp; };
  const build = () => createPostgresService(f.options, {
    pool, key, verify: (actor, permission) => actor.permissions.includes(permission) &&
      (actor.role === 'bootstrap' || sessions.has(actor.sessionId)),
  });
  let service = build();
  const cold = async () => { pool = await restart(); service = build(); };
  async function run<K extends keyof typeof domain.operations>(operation: K, input: Input<K>, authority?: Authority) {
    return await service.dispatch({ ...site, domain: domain.name, operation, operationId: randomUUID(),
      correlationId: randomUUID(), input, authority }) as Output<K>;
  }
  async function login(input: Input<'verifySignIn'>) {
    const { result } = await run('verifySignIn', input);
    assert.equal(result.state, 'SIGNED_IN');
    const records = sessions.get(result.sessionId);
    assert(records?.length === 2);
    const [parent, child] = records as VisitorGrant[];
    assert.equal(child.parentGrantId, parent.authority.grantId);
    assert.equal(child.authority.principal, parent.authority.principal);
    assert.equal(child.authority.sessionId, result.sessionId);
    assert.equal(child.visitId, parent.visitId);
    assert.equal(child.invitationId, parent.invitationId);
    assert.equal(child.memberId, parent.memberId);
    return { parent: parent.authority, tower: child.authority, result };
  }
  const first = await login(f.first);
  const second = await login(f.second);
  assert.equal(first.parent.principal, second.parent.principal);
  assert.equal(first.parent.resource, memberA.memberId);
  assert.equal(second.parent.resource, memberB.memberId);
  assert.equal(first.tower.resource, memberA.towerId);
  assert.equal(second.tower.resource, memberB.towerId);
  assert(first.parent.permissions.includes(op.issueCampusCredential.permission));
  assert(first.parent.permissions.includes(op.getVisitorItinerary.permission));
  assert(!first.parent.permissions.includes(op.createRefund.permission));
  assert(!first.parent.permissions.includes(op.createItemClaim.permission));
  assert(first.tower.permissions.includes(op.createItemClaim.permission));
  assert(!first.tower.permissions.includes(op.issueCampusCredential.permission));
  await cold();
  const claims = await run('getIdentitySession', {}, first.parent);
  assert.deepEqual(claims.grants.map(g => g.resourceId), [memberA.memberId, memberA.towerId]);
  for (const actor of [first.parent, first.tower]) {
    assert.equal(await service.writer({ ...actor, sessionId: second.parent.sessionId }, signal), null);
  }
  await assert.rejects(run('verifySignIn', f.first), { code: 'UNAUTHENTICATED' });

  const transfer = await run('issueVisitorHandoff', { id: first.parent.sessionId, expectedVersion: 1 }, first.parent);
  const next = await login({ proof: { kind: 'VISITOR', invitationId: transfer.invitationId, proof: transfer.proof } });
  assert.equal(next.parent.grantId, first.parent.grantId);
  for (const actor of [first.parent, first.tower]) assert.equal(await service.writer(actor, signal), null);
  assert((await service.writer(second.tower, signal))?.grantActive);

  const { challengeId } = await run('requestOtp', { target: { kind: 'ACCOUNT', uid: 'guest-admin' } });
  const signIn = await run('verifySignIn', { proof: { kind: 'ADMIN', challengeId, otp, password, totp: '46119246' } });
  assert.equal(signIn.result.state, 'SIGNED_IN');
  const admin = sessions.get(signIn.result.sessionId)![0].authority;
  await run('revokeGrant', { id: second.parent.grantId, expectedVersion: 1 }, admin);
  await cold();
  for (const actor of [second.parent, second.tower]) assert.equal(await service.writer(actor, signal), null);
  assert((await service.writer(next.tower, signal))?.grantActive);

  // A checked-in guest may open a parking obligation after signing in.
  // Only Identity's trusted refresh can produce the ticket-bound S08 payer.
  const parking = f.invite('active-ticket', { ...memberA, kind: 'VISIT', services: parkingPolicy.services });
  f.offer('active-ticket', parkingPolicy);
  const active = await login(parking);
  assert(active.parent.permissions.includes(op.requestValetReturn.permission));
  assert(!active.parent.permissions.includes(op.startPaymentAttempt.permission));
  assert.equal(await service.parkingGrant(active.parent, signal), null);
  f.offer('active-ticket', { ...parkingPolicy, parking: { ...parkingProof, guestId: 'other' } });
  assert.equal(await service.parkingGrant(active.parent, signal), null);
  f.offer('active-ticket', { ...parkingPolicy, parking: parkingProof });
  assert.equal(await service.parkingGrant(next.parent, signal), null);
  assert.equal(await service.parkingGrant(active.tower, signal), null);
  assert.equal(await service.parkingGrant({ ...active.parent, campus: 'other' }, signal), null);
  const payer = await service.parkingGrant(active.parent, signal);
  assert(payer && payer.kind === 'VISIT_PARKING_PAYMENT');
  assert.equal(payer.authority.resource, parkingProof.resourceId);
  assert.equal(payer.obligationId, parkingProof.obligationId);
  assert.equal(payer.parkingVersion, parkingProof.version);
  await cold();
  const current = await service.writer(payer.authority, signal);
  assert(isVisitorGrant(current) && current.parentGrantId === active.parent.grantId);
  assert.equal(await service.writer({ ...payer.authority, sessionId: next.parent.sessionId }, signal), null);
  await run('revokeGrant', { id: payer.authority.grantId, expectedVersion: parkingProof.version }, admin);
  await cold();
  assert.equal(await service.writer(payer.authority, signal), null);
  f.offer('active-ticket', { ...parkingPolicy, parking: { ...parkingProof, version: 4 } });
  assert.equal(await service.parkingGrant(active.parent, signal), null);
  assert((await service.writer(active.parent, signal))?.grantActive);

  // A new invitation can be provisioned only after the owner has opened a
  // claim. It provides no entry grant, general identity access or handoff.
  const status = f.invite('after-checkout', { ...memberA, kind: 'CLAIM', claimId: 'claim-a' });
  const residual = await login(status);
  assert.equal(residual.parent.resource, 'claim-a');
  assert.equal(residual.tower.resource, memberA.towerId);
  assert.equal(Date.parse(residual.result.expiresAt), 59000 + 300000);
  assert.deepEqual(residual.parent.permissions, [op.getOutstandingVisitService.permission]);
  assert.deepEqual(residual.tower.permissions, [op.getItemClaim.permission]);
  await cold();
  await assert.rejects(run('getIdentitySession', {}, residual.parent), { code: 'FORBIDDEN' });
  await assert.rejects(run('issueVisitorHandoff', { id: residual.parent.sessionId, expectedVersion: 1 }, residual.parent),
    { code: 'FORBIDDEN' });
  await assert.rejects(run('verifySignIn', status), { code: 'UNAUTHENTICATED' });
  for (const actor of [next.parent, next.tower]) assert.equal(await service.writer(actor, signal), null);
  assert((await service.writer(residual.tower, signal))?.sessionActive);
  const old = f.evidence.get('after-checkout');
  assert(old && old !== true && old.kind === 'CLAIM');
  f.evidence.set('after-checkout', { ...old, version: 2 });
  assert.equal(await service.writer(residual.parent, signal), null);
  f.evidence.set('after-checkout', old);
  await cold();
  assert.equal(await service.writer(residual.tower, signal), null);
  for (const kind of ['ORDER', 'RETURN', 'PARKING_PAYMENT'] as const) {
    const invitationId = randomUUID();
    const resourceId = kind === 'ORDER' ? 'guest-order' : parkingProof.resourceId;
    const proof = f.invite(invitationId, { ...memberA, kind, resourceId });
    const { result } = await run('verifySignIn', proof);
    assert.equal(result.state, 'SIGNED_IN');
    const records = sessions.get(result.sessionId);
    assert(records && records.length === 1);
    const [record] = records;
    assert(isVisitorGrant(record) && record.kind === kind && record.resourceId === resourceId);
    const actor = record.authority;
    assert.equal(actor.resource, resourceId);
    assert.deepEqual(actor.permissions, [
      op.getOutstandingVisitService.permission, kind === 'ORDER' ? op.getFoodOrder.permission : op.getParkingSession.permission,
      ...(kind === 'PARKING_PAYMENT' ? [op.getPaymentIntent.permission, op.getPaymentMethods.permission,
        op.startPaymentAttempt.permission, op.getFinanceOperation.permission] : []),
    ]);
    await cold();
    assert((await service.writer(actor, signal))?.grantActive);
    assert.equal(await service.writer({ ...actor, tenant: 'other' }, signal), null);
    assert.equal(await service.writer({ ...actor, resource: 'other' }, signal), null);
    await assert.rejects(run('verifySignIn', proof), { code: 'UNAUTHENTICATED' });
    const current = f.evidence.get(invitationId);
    assert(current && current !== true && current.kind === kind);
    f.evidence.set(invitationId, { ...current, version: 2 });
    assert.equal(await service.writer(actor, signal), null);
    f.evidence.set(invitationId, current);
    await cold();
    assert.equal(await service.writer(actor, signal), null);
  }
  const renewed = await login(f.invite('fresh-claim', { ...memberA, kind: 'CLAIM', claimId: 'claim-b' }));
  f.advance(300000);
  for (const actor of [renewed.parent, renewed.tower]) assert.equal(await service.writer(actor, signal), null);
}
