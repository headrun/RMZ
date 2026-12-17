import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import type { Authority, Input, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/payments-and-finance';
import { createService, type Source } from '../src/index.ts';
import { member, proof } from './visitor-fixture.ts';

const scope = { tenant: 'tenant', campus: 'campus' };
const now = Date.parse('2026-12-15T06:00:00Z');
const ref = { sourceId: 'order', sourceType: 'FOOD' as const };
function actor(role: string, resource: string, principal = role): Authority {
  return { ...scope, role, resource, principal, grantId: 'grant', grantVersion: 1, sessionId: 'session',
    permissions: Object.values(domain.operations).map(row => row.permission) };
}

function send(service: ReturnType<typeof createService>) {
  return <K extends keyof typeof domain.operations>(a: Authority, operation: K, input: Input<K>, operationId: string = randomUUID()) =>
    service.dispatch({ ...scope, domain: domain.name, operation, input, authority: a, operationId,
      correlationId: randomUUID() }) as Promise<Output<K>>;
}

test('employee source snapshots never turn a historical receipt into new purchase authority', async () => {
  const buyer = actor('employee', 'outlet');
  const source: Source = {
    ...scope, ...ref, payerRole: 'employee', payerId: buyer.principal, resourceId: buyer.resource,
    accountId: 'test', grossPaise: 8000, methods: ['CARD'], awardPoints: 4, paisePerPoint: 100,
  };
  let active = true;
  let present = true;
  const service = createService({
    clock: () => now, checkoutHandle: () => 'handle',
    employeeCheckout: {
      active: a => active && a.principal === buyer.principal,
      resolve: async (_a, target) => present && target.sourceId === source.sourceId ? structuredClone(source) : undefined,
      paisePerPoint: 100,
    },
  });
  const call = send(service);
  await expect(call(buyer, 'getPaymentBenefits', { ...ref, sourceId: 'another' })).rejects.toThrow('FORBIDDEN');
  await expect(call({ ...buyer, resource: 'another' }, 'createPaymentIntent', ref)).rejects.toThrow('FORBIDDEN');
  const bill = await call(buyer, 'createPaymentIntent', ref);
  const id = bill.obligationId;
  const attempt = () => call(buyer, 'startPaymentAttempt', { id, method: 'CARD', expectedVersion: bill.version });
  source.outstandingOnly = true;
  await expect(attempt()).rejects.toThrow('FORBIDDEN');
  source.outstandingOnly = false;
  const pending = await attempt();
  expect(service.paymentInstruction(scope, id)).toMatchObject({
    source: { sourceId: ref.sourceId }, pendingSince: new Date(now).toISOString(), refunds: [],
  });
  const capture = service.verifyAttempt(scope, {
    accountId: source.accountId, amountPaise: 8000, attemptId: pending.attempt.attemptId,
    currency: 'INR', obligationId: id, providerRef: 'verified', status: 'CAPTURED',
  });
  const final = await call(actor('food-ordering', ref.sourceId), 'recordFundingDecision', {
    id, expectedVersion: capture.version, decisionId: 'accepted', decision: 'POS_ACCEPTED',
  });
  present = false;
  await expect(call(buyer, 'getPaymentMethods', { id })).rejects.toThrow('FORBIDDEN');
  expect(await call(buyer, 'getPaymentIntent', { id })).toEqual(final);
  expect(await call(buyer, 'listMyPaymentActivity', {})).toMatchObject({
    rewards: { availablePoints: 4, paisePerPoint: 100, vouchers: [] },
    items: [{ kind: 'PAYMENT', rewards: { earned: 4, spent: 0, restored: 0, reversed: 0 } }],
  });
  active = false;
  await expect(call(buyer, 'getPaymentIntent', { id })).rejects.toThrow('FORBIDDEN');
  await expect(call(buyer, 'listMyPaymentActivity', {})).rejects.toThrow('FORBIDDEN');
});

test.each([0, 2500])('postpaid EV collects only the final reading on its original obligation (%i Wh)', async usedWh => {
  const driver = actor('employee', 'chargers');
  const ev = { sourceType: 'EV' as const, sourceId: 'reservation' };
  const id = 'charger-obligation';
  const source: Source = {
    ...scope, ...ev, obligationId: id, payerRole: 'employee', payerId: driver.principal, resourceId: driver.resource,
    accountId: 'test', grossPaise: 0, methods: ['CARD'], outstandingOnly: true,
  };
  let time = now;
  const service = createService({
    clock: () => time, checkoutHandle: () => 'handle',
    employeeCheckout: { active: () => true, paisePerPoint: 100, resolve: async () => structuredClone(source) },
  });
  const call = send(service);
  // The same zero amount is not proof of a completed session while the
  // charger is running. There must be no provisional receipt or attempt.
  await expect(call(driver, 'createPaymentIntent', ev)).rejects.toThrow('EXPIRED');
  await expect(call(driver, 'getPaymentBenefits', ev)).rejects.toThrow('EXPIRED');
  await expect(call(driver, 'startPaymentAttempt', { id, expectedVersion: 1, method: 'CARD' })).rejects.toThrow('FORBIDDEN');
  expect((await call(driver, 'listMyPaymentActivity', {})).items).toEqual([]);
  const meter = { providerSessionId: 'session', meterId: 'meter', tariffId: 'rate', asOf: new Date(now).toISOString(),
    startWh: 200, latestWh: 200 + usedWh, ratePaisePerKwh: 1200 };
  source.outstandingOnly = false;
  source.grossPaise = usedWh * 1200 / 1000;
  source.evMeter = { ...meter, latestWh: meter.startWh - 1 };
  await expect(call(driver, 'createPaymentIntent', ev)).rejects.toThrow('INVALID_INPUT');
  source.evMeter = meter;
  time += 86_400_000;
  const bill = await call(driver, 'createPaymentIntent', ev);
  expect(bill).toMatchObject({ obligationId: id, grossPaise: source.grossPaise, cashDuePaise: source.grossPaise });
  expect(bill).not.toHaveProperty('evMeter');
  expect(service.paymentInstruction(scope, id).source.evMeter).toEqual(meter);
  for (const change of [{ meterId: 'another' }, { providerSessionId: 'another' }, { tariffId: 'another' },
    { latestWh: meter.latestWh + 1 }]) {
    source.evMeter = { ...meter, ...change };
    await expect(call(driver, 'createPaymentIntent', ev)).rejects.toThrow('CONFLICT');
    await expect(call(driver, 'getPaymentMethods', { id })).rejects.toThrow('CONFLICT');
  }
  source.evMeter = meter;
  source.grossPaise++;
  await expect(call(driver, 'createPaymentIntent', ev)).rejects.toThrow('CONFLICT');
  source.grossPaise--;
  let confirmed = bill;
  if (usedWh) {
    const input = { id, method: 'CARD' as const, expectedVersion: bill.version };
    const op = randomUUID();
    const first = await call(driver, 'startPaymentAttempt', input, op);
    expect(await call(driver, 'startPaymentAttempt', input, op)).toEqual(first);
    const evidence = { accountId: source.accountId, obligationId: id, attemptId: first.attempt.attemptId,
      amountPaise: 3000, currency: 'INR' as const, providerRef: 'meter-payment', status: 'CAPTURED' as const };
    expect(() => service.verifyAttempt(scope, { ...evidence, amountPaise: 2999 })).toThrow('FORBIDDEN');
    confirmed = service.verifyAttempt(scope, evidence);
    expect(service.verifyAttempt(scope, evidence)).toEqual(confirmed);
  } else {
    expect((await call(driver, 'getPaymentMethods', { id })).methods).toEqual([]);
    expect(bill.latestAttempt).toBeUndefined();
  }
  expect(confirmed.status).toBe('CONFIRMED');
  const owner = actor('mobility', ev.sourceId);
  const commit = { id, decisionId: 'settled', expectedVersion: confirmed.version, decision: 'COMMITTED' as const };
  const receipt = await call(owner, 'recordFundingDecision', commit);
  expect(await call(owner, 'recordFundingDecision', commit)).toEqual(receipt);
  source.outstandingOnly = true;
  expect(await call(driver, 'createPaymentIntent', ev)).toEqual(receipt);
  await expect(call(owner, 'recordFundingDecision', {
    id, decisionId: 'late-expiry', expectedVersion: receipt.version, decision: 'EXPIRED',
  })).rejects.toThrow('CONFLICT');
  expect(service.pending(scope).events.map(event => event.type)).toEqual(usedWh
    ? ['payment.captured', 'funding.confirmed'] : ['funding.confirmed']);
});

test('guest source uses the original order and active grant on every status, receipt and attempt', async () => {
  const guest = actor('visitor', member.memberId, 'guest');
  const source: Source = {
    ...scope, ...ref, payerRole: 'visitor', payerId: guest.principal, resourceId: guest.resource, visit: member,
    accountId: 'test', partnerId: 'outlet', grossPaise: 8000, methods: ['CARD'],
  };
  let eligible = true;
  let calls = 0;
  const service = createService({
    clock: () => now, approveTerms: () => true, checkoutHandle: () => 'test-handle',
    visitorSource: async (_a, target) => {
      calls++;
      return eligible && target.sourceId === source.sourceId ? structuredClone(source) : undefined;
    },
    visitorPayment: async () => proof(guest, source, now),
  });
  const call = send(service);
  await call(actor('finance', scope.campus), 'setPartnerTerms', {
    id: 'outlet', expectedVersion: 0, approvalId: 'approval', partnerKind: 'OUTLET', partnerShareBps: 8000,
    dueBasis: 'FULFILMENT', delayDays: 0, effectiveAt: '2026-12-01T00:00:00Z', rulesId: 'rules',
  });
  const key = randomUUID();
  const { obligationId: id } = await call(guest, 'createPaymentIntent', ref, key);
  const status = () => call(guest, 'getFinanceOperation', { id: key });
  expect((await status()).resultId).toBe(id);
  const attempt = await call(guest, 'startPaymentAttempt', { id, method: 'CARD', expectedVersion: 1 });
  expect((await call(guest, 'getPaymentIntent', { id })).latestAttempt).toEqual(attempt.attempt);
  expect(calls).toBeGreaterThan(4);
  eligible = false;
  await expect(status()).rejects.toThrow('FORBIDDEN');
  await expect(call(guest, 'getPaymentIntent', { id })).rejects.toThrow('FORBIDDEN');
  await expect(call(guest, 'createPaymentIntent', ref, key)).rejects.toThrow('FORBIDDEN');
});
