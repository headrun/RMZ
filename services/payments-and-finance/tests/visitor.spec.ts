import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import type { Authority, Input, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/payments-and-finance';
import { createService, type Source, type VisitorPaymentEvidence, type VisitorPaymentRequest } from '../src/index.ts';
import { member, proof } from './visitor-fixture.ts';

const site = { tenant: 'tenant', campus: 'west' };
const now = Date.parse('2026-12-15T06:00:00Z');
const actor = (role: string, resource: string): Authority => ({
  ...site, principal: role === 'visitor' ? 'guest' : role, role, resource,
  sessionId: 'login', grantId: 'grant', grantVersion: 1,
  permissions: Object.values(domain.operations).map(op => op.permission),
});
const food = { sourceId: 'order', sourceType: 'FOOD' as const };
const parking = { sourceId: 'parking-session', sourceType: 'PARKING' as const };

async function fixture(kind: 'FOOD' | 'PARKING', resolver = true) {
  const ref = kind === 'FOOD' ? food : parking;
  const guest = actor('visitor', kind === 'FOOD' ? member.memberId : parking.sourceId);
  const source: Source = {
    ...site, ...ref, payerId: guest.principal, payerRole: 'visitor', resourceId: guest.resource, visit: { ...member },
    grossPaise: 9000, accountId: 'gateway', methods: ['UPI', 'CARD', 'MEAL_CARD', 'FASTAG', 'HOST_BILLING'],
    ...(kind === 'FOOD' ? { partnerId: 'outlet', mealEligible: true } : { obligationId: 'debt' }),
  };
  const sources = new Map([[source.sourceId, source]]);
  const requests: VisitorPaymentRequest[] = [];
  const access: { evidence?: VisitorPaymentEvidence; error?: boolean } = { evidence: proof(guest, source, now) };
  const service = createService({
    source: (_scope, req) => sources.get(req.sourceId),
    clock: () => now, approveTerms: () => true,
    checkoutHandle: (_scope, _id, t) => 'handle-' + t.attemptId,
    visitorPayment: resolver ? async (a, request) => {
      requests.push(request);
      if (access.error) throw new Error('private adapter failure');
      a.principal = 'untrusted-mutation';
      request.resourceId = 'untrusted-mutation';
      return access.evidence;
    } : undefined,
  });
  function call<K extends keyof typeof domain.operations>(operation: K, input: Input<K>,
    authority = guest, operationId: string = randomUUID()) {
    return service.dispatch({ domain: domain.name, ...site, input, operation, authority,
      operationId, correlationId: 'trace' }) as Promise<Output<K>>;
  }
  if (kind === 'FOOD') await call('setPartnerTerms', {
    id: 'outlet', expectedVersion: 0, approvalId: 'approved', partnerKind: 'OUTLET',
    partnerShareBps: 8000, dueBasis: 'FULFILMENT', delayDays: 0, effectiveAt: '2026-12-01T00:00:00Z', rulesId: 'v1',
  }, actor('finance', site.campus));
  return { guest, call, access, requests, service, source, sources };
}

test('active Food grant funds one original pickup and rechecks ownership on operation status and replay', async () => {
  const { call, source, guest, requests, service, access } = await fixture('FOOD');
  const key = randomUUID();
  const bill = await call('createPaymentIntent', food, guest, key);
  expect(await call('createPaymentIntent', food, guest, key)).toEqual(bill);
  const id = bill.obligationId;
  expect(await call('getFinanceOperation', { id: key })).toEqual({ status: 'COMMITTED', resultId: id });
  expect(await call('getPaymentIntent', { id })).toEqual(bill);
  expect(requests.at(-1)?.purpose).toBe('STATUS');
  expect((await call('getPaymentMethods', { id })).methods.map(m => m.method)).toEqual(['UPI', 'CARD']);
  const input = { id, method: 'UPI', expectedVersion: 1 } as const;
  const command = randomUUID();
  const pay = () => call('startPaymentAttempt', input, guest, command);
  const started = await pay();
  expect(await pay()).toEqual(started);
  expect(service.pending(site).attempts).toHaveLength(1);
  const original = access.evidence!;
  for (const kind of ['ORDER', 'PARKING_PAYMENT', 'CLAIM', 'RETURN', 'VISIT_TOWER']) {
    access.evidence = { ...original, grant: { ...original.grant, kind } };
    await expect(pay()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call('getFinanceOperation', { id: command })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call('createPaymentIntent', food, guest, key)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
  access.evidence = original;
  const receipt = service.verifyAttempt(site, {
    obligationId: id, attemptId: started.attempt.attemptId, currency: 'INR', accountId: source.accountId,
    amountPaise: source.grossPaise, providerRef: 'capture', status: 'CAPTURED',
  });
  await expect(pay()).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
  Object.assign(original.owner, { status: 'ACCEPTED', expiresAt: new Date(now).toISOString(), obligationId: id });
  expect(await call('getPaymentIntent', { id })).toEqual(receipt);
  expect((await call('getFinanceOperation', { id: command })).resultId).toEqual(started.attempt.attemptId);
  Object.assign(original.owner, { obligationId: 'another-bill' });
  await expect(call('getFinanceOperation', { id: command })).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('no delegated authority through extra permissions, missing owner, cross-visit snapshots or a stale eligibility grant', async () => {
  const { call, source, guest, access, service, sources } = await fixture('FOOD');
  await expect((await fixture('FOOD', false)).call('createPaymentIntent', food)).rejects.toThrow('FORBIDDEN');
  const create = () => call('createPaymentIntent', food);
  const original = access.evidence!;
  access.evidence = undefined;
  await expect(create()).rejects.toThrow('FORBIDDEN');
  access.error = true;
  await expect(create()).rejects.toThrow('UNAVAILABLE');
  access.error = false;
  for (const change of [
    { services: ['FOOD'] }, { services: ['PARKING_PAYMENT'] }, { outletIds: ['neighbour'] }, { grantActive: false },
    { sessionActive: false }, { eligibilityVersion: 0 }, { eligibilityExpiresAtMs: now }, { sessionExpiresAtMs: now },
    { grantStartsAtMs: now + 1 }, { grantEndsAtMs: now }, { version: 2 }, { towerId: 'wrong' }, { memberId: 'other' },
    { entitlementId: 'new' }, { visitId: 'different' }, { authority: { ...guest, sessionId: 'old' } },
  ]) {
    access.evidence = { ...original, grant: { ...original.grant, ...change } };
    await expect(create()).rejects.toThrow('FORBIDDEN');
  }
  for (const change of [{ tenant: 'other' }, { campus: 'other' }, { entitlementId: 'new' }, { holder: 'other' },
    { resource: 'tower-B' }, { startsAt: new Date(now + 1).toISOString() }, { expiresAt: new Date(now).toISOString() }]) {
    access.evidence = { ...original, entitlement: { ...original.entitlement, ...change } };
    await expect(create()).rejects.toThrow('FORBIDDEN');
  }
  for (const change of [{ guestId: 'stranger' }, { orderId: 'sibling' }, { outletId: 'wrong' }, { grossPaise: 1 },
    { version: 0 }, { expiresAt: new Date(now).toISOString() }, { memberId: 'other' }, { status: 'CANCELLED' }]) {
    access.evidence = { ...original, owner: { ...original.owner, ...change } };
    await expect(create()).rejects.toThrow('FORBIDDEN');
  }
  access.evidence = original;
  await expect(call('createPaymentIntent', { ...food, voucherId: 'voucher' })).rejects.toThrow('FORBIDDEN');
  await expect(call('createPaymentIntent', { ...food, pointsToSpend: 1 })).rejects.toThrow('FORBIDDEN');
  await expect(call('listMyPaymentActivity', {})).rejects.toThrow('FORBIDDEN');
  await expect(call('getRefund', { id: 'refund' })).rejects.toThrow('FORBIDDEN');
  await expect(call('getPaymentBenefits', food)).rejects.toThrow('FORBIDDEN');
  const id = (await create()).obligationId;
  await expect(call('startPaymentAttempt', { id, expectedVersion: 1, method: 'MEAL_CARD' })).rejects.toThrow('FORBIDDEN');
  await expect(call('getPaymentIntent', { id }, { ...guest, role: 'employee' })).rejects.toThrow('FORBIDDEN');
  sources.set('other', { ...source, sourceId: 'other' });
  await expect(call('createPaymentIntent', { ...food, sourceId: 'other' })).rejects.toThrow('FORBIDDEN');
  source.visit!.visitId = 'new-visit';
  await expect(call('getPaymentIntent', { id })).rejects.toThrow('FORBIDDEN');
  expect(service.pending(site).attempts).toHaveLength(0);
});

test('active ticket grant and post-checkout grant each require fresh and exact parking writer evidence', async () => {
  const { call, source, guest, access, service, sources } = await fixture('PARKING');
  const id = (await call('createPaymentIntent', parking, actor('mobility', parking.sourceId))).obligationId;
  const pay = () => call('startPaymentAttempt', { id, expectedVersion: 1, method: 'CARD' });
  await expect(call('createPaymentIntent', parking)).rejects.toThrow('FORBIDDEN');
  expect((await call('getPaymentMethods', { id })).methods).toHaveLength(2);
  const active = access.evidence!;
  for (const change of [{ parkingVersion: 2 }, { services: ['PARKING'] }, { obligationId: 'wrong' },
    { resourceId: 'other' }, { parentGrantId: undefined }, { kind: 'VISIT' }]) {
    access.evidence = { ...active, grant: { ...active.grant, ...change } };
    await expect(pay()).rejects.toThrow('FORBIDDEN');
  }
  for (const state of ['PENDING', 'ESCALATED'] as const) {
    access.evidence = { ...active, owner: { ...active.owner, state } };
    expect((await call('getPaymentMethods', { id })).methods).toEqual([]);
    expect((await call('getPaymentIntent', { id })).status).toBe('OPEN');
    await expect(pay()).rejects.toThrow('FORBIDDEN');
  }
  const outstanding = proof(guest, source, now, true);
  access.evidence = outstanding;
  await expect(pay()).rejects.toThrow('FORBIDDEN');
  service.parkingExit(site, parking.sourceId, id);
  for (const change of [{ resourceId: 'wrong' }, { cashPaise: 1 }, { obligationId: 'other' },
    { feePaise: 100 }, { version: 2 }, { benefitPaise: 10 }, { openedAt: new Date(now + 1).toISOString() }]) {
    access.evidence = { ...outstanding, owner: { ...outstanding.owner, ...change } };
    await expect(pay()).rejects.toThrow('FORBIDDEN');
  }
  access.evidence = { ...outstanding, entitlement: active.entitlement };
  await expect(pay()).rejects.toThrow('FORBIDDEN');
  access.evidence = outstanding;
  const other = { ...source, sourceId: 'sibling', resourceId: 'sibling', obligationId: 'other-bill' };
  sources.set(other.sourceId, other);
  await call('createPaymentIntent', { ...parking, sourceId: other.sourceId }, actor('mobility', other.sourceId));
  await expect(call('getPaymentIntent', { id: other.obligationId })).rejects.toThrow('FORBIDDEN');
  await expect(call('getPaymentIntent', { id }, { ...guest, resource: member.memberId })).rejects.toThrow('FORBIDDEN');
  expect((await pay()).attempt.method).toBe('CARD');
  expect(service.pending(site).attempts).toHaveLength(1);
});
