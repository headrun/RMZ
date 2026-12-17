import { describe, expect, test, vi } from 'vitest';
import { createPaymentAdapter, createPaymentSimulator, paymentJournal, razorpaySignatures } from '../src/index.ts';
import type { PaymentExchange, PaymentSettings } from '../src/index.ts';
import { attempt, charge, context as ctx, instant, paymentOptions, route, store, time, value } from './fixtures.ts';

const start = ctx('startCheckout');
const lookup = ctx('lookupPayment');
const action = (id: string) => ctx('submitInstruction', id);
const unknown = { status: 'UNKNOWN', retry: 'LOOKUP' };
const failure = (code: string) => ({ ok: false, error: { code } });
const base = { ...attempt, captureId: 'capture', currency: 'INR', approvalId: 'finance' } as const;
const partner = { ...base, dueAt: instant, payoutId: 'payable', termsId: 'terms', termsVersion: 1,
  payee: { kind: 'OUTLET', outletId: 'coffee' } } as const;
const payout = { ...partner, kind: 'PAYOUT', instructionId: 'payout', amountPaise: 12_000 } as const;
const hold = { ...partner, kind: 'HOLD', instructionId: 'hold', amountPaise: 1_000, disputeId: 'dispute' } as const;
const refund = { ...base, kind: 'REFUND', instructionId: 'refund', amountPaise: 16_000,
  reason: 'POS_REJECTED', reversalId: 'correction' } as const;
const instruction = { ...attempt, instructionId: refund.instructionId, captureId: base.captureId };

async function captured(options = paymentOptions()) {
  const api = createPaymentSimulator(options);
  value(await api.startCheckout(start, charge));
  api.admin.observe(attempt.attemptId, 'CAPTURED');
  const payment = value(await api.lookupPayment(lookup, attempt));
  if (payment.status !== 'CAPTURED') throw new Error('capture required');
  return { api, payment };
}

describe('hosted checkout', () => {
  test('eligible residual amount, changed key, competing attempt and no credential replay after revocation', async () => {
    let enabled = true;
    const api = createPaymentSimulator({ ...paymentOptions(), authorize: async () => enabled });
    expect(value(await api.capabilities(ctx('capabilities'), route)).methods).toHaveLength(2);
    for (const amountPaise of [0, 99, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(await api.startCheckout(start, { ...charge, amountPaise })).toMatchObject(failure('INVALID_INPUT'));
    }
    expect(await api.startCheckout(start, { ...charge, method: 'CARD' })).toMatchObject(failure('INVALID_INPUT'));
    expect(await api.startCheckout(start, { ...charge, method: 'MEAL_CARD', source: { sourceType: 'BOOKING', sourceId: 'court' } }))
      .toMatchObject(failure('INVALID_INPUT'));
    const [first, second] = await Promise.all([
      api.startCheckout(start, charge), api.startCheckout(ctx('startCheckout', 'other'), charge),
    ]);
    expect(value(first)).toMatchObject({ flow: 'REDIRECT' });
    expect(value(second)).toEqual(unknown);
    expect(await api.startCheckout(start, charge)).toEqual(first);
    expect(await api.startCheckout(start, { ...charge, amountPaise: 17_000 })).toMatchObject(failure('IDEMPOTENCY_CONFLICT'));
    expect(await api.startCheckout(ctx('startCheckout', 'other-attempt'), { ...charge, attemptId: 'another' }))
      .toMatchObject(failure('CONFLICT'));
    enabled = false;
    expect(await api.startCheckout(start, charge)).toMatchObject(failure('FORBIDDEN'));
    expect(api.admin.calls('startCheckout')).toBe(1);
  });

  test.each(['BEFORE_RECEIPT', 'AFTER_COMMIT'] as const)('lost checkout %s requires status on the original attempt', async fault => {
    const api = createPaymentSimulator(paymentOptions());
    api.admin.failNext('startCheckout', fault);
    expect(value(await api.startCheckout(start, charge))).toEqual(unknown);
    expect(value(await api.startCheckout(start, charge))).toEqual(unknown);
    expect(api.admin.calls('startCheckout')).toBe(1);
    expect(value(await api.lookupPayment(lookup, attempt)).status).toBe(fault === 'AFTER_COMMIT' ? 'PENDING' : 'UNKNOWN');
    expect(await api.lookupPayment(lookup, { ...attempt, obligationId: 'other' })).toMatchObject(failure('NOT_FOUND'));
  });

  test('declined meal card permits a new attempt under the original obligation only after lookup', async () => {
    const api = createPaymentSimulator(paymentOptions());
    const meal = { ...charge, method: 'MEAL_CARD' } as const;
    expect(value(await api.startCheckout(start, meal))).toMatchObject({ flow: 'HOSTED' });
    api.admin.observe(charge.attemptId, 'AUTHORISED');
    expect(value(await api.lookupPayment(lookup, attempt)).status).toBe('AUTHORISED');
    expect(await api.submitInstruction(action('refund'), refund)).toMatchObject(failure('CONFLICT'));
    api.admin.observe(charge.attemptId, 'DECLINED');
    expect(value(await api.lookupPayment(lookup, attempt)).status).toBe('DECLINED');
    const next = { ...charge, attemptId: 'try_2' };
    expect(await api.startCheckout(ctx('startCheckout', 'different'), { ...next, amountPaise: 100 })).toMatchObject(failure('CONFLICT'));
    expect(value(await api.startCheckout(ctx('startCheckout', 'next'), next))).toMatchObject({ flow: 'REDIRECT' });
    api.admin.observe(charge.attemptId, 'CAPTURED');
    expect(await api.lookupPayment(lookup, attempt)).toMatchObject(failure('CONFLICT'));
  });

  test('signed return is only a hint, raw-body replay and new unsigned event ID cannot queue twice', async () => {
    let clock = time;
    const api = createPaymentSimulator({ ...paymentOptions(), now: () => clock });
    value(await api.startCheckout(start, charge));
    const delivery = api.admin.callback(charge.attemptId, 'evt1');
    expect(await api.receiveCallback({ ...delivery, eventId: '' })).toBe('DENIED');
    expect(await api.receiveCallback({ ...delivery, rawBody: Buffer.concat([delivery.rawBody, Buffer.from(' ')]) })).toBe('DENIED');
    const race = await Promise.all([api.receiveCallback(delivery), api.receiveCallback(delivery)]);
    expect(race.sort()).toEqual(['DUPLICATE', 'QUEUED']);
    expect(await api.receiveCallback({ ...delivery, eventId: 'evt2' })).toBe('DUPLICATE');
    clock += 1000;
    expect(await api.receiveCallback(api.admin.callback(charge.attemptId, 'evt1'))).toBe('DENIED');
    clock += 8 * 86_400_000;
    expect(await api.receiveCallback(delivery)).toBe('DENIED');
    expect(await api.admin.inbox()).toEqual([{ businessKey: expect.any(String), eventId: 'evt1', occurredAt: instant }]);
    const body = api.admin.checkoutReturn(charge.attemptId);
    const verify = ctx('verifyReturn');
    expect(await api.verifyReturn(verify, attempt, Buffer.from('wrong'))).toMatchObject(failure('FORBIDDEN'));
    expect(await api.verifyReturn(lookup, attempt, body)).toMatchObject(failure('FORBIDDEN'));
    expect(value(await api.verifyReturn(verify, attempt, body)).status).toBe('PENDING');
    api.admin.observe(charge.attemptId, 'CAPTURED');
    expect(value(await api.verifyReturn(verify, attempt, body))).toMatchObject({ status: 'CAPTURED', amountPaise: 16_000 });
    api.admin.observe(charge.attemptId, 'AUTHORISED');
    expect(await api.lookupPayment(lookup, attempt)).toMatchObject(failure('CONFLICT'));
  });
});

describe('refunds, transfers, disputes and matching', () => {
  test('a signed settlement requires one known processed payout and queues a single lookup', async () => {
    const { api, payment } = await captured();
    const event = api.admin.settlementCallback('batch', 'bank-event');
    expect(await api.receiveCallback(event)).toBe('DENIED');
    const paid = value(await api.submitInstruction(action('payout'), payout));
    if (paid.status !== 'PROCESSED') throw new Error('missing payout');
    const row = { providerPaymentId: payment.providerPaymentId, providerOrderId: payment.providerOrderId,
      providerRef: paid.providerRef, rowId: 'row', kind: 'PAYOUT', currency: 'INR', amountPaise: 12000,
      creditPaise: 0, debitPaise: 12000, feesPaise: 0, taxPaise: 0,
      settlement: { status: 'SETTLED', settledAt: instant, settlementId: 'batch', bankRef: 'bank' } } as const;
    for (const rows of [[{ ...row, amountPaise: 100 }], [row, row], [{ ...row, providerOrderId: 'foreign' }],
      [{ ...row, providerRef: 'unknown' }]]) {
      api.admin.statement(rows);
      expect(await api.receiveCallback(event)).toBe('DENIED');
    }
    api.admin.statement([row]);
    expect(await api.receiveCallback({ ...event, signature: '0'.repeat(64) })).toBe('DENIED');
    const results = await Promise.all([api.receiveCallback(event), api.receiveCallback(event)]);
    expect(results.sort()).toEqual(['DUPLICATE', 'QUEUED']);
    expect(await api.receiveCallback({ ...event, eventId: 'new' })).toBe('DUPLICATE');
    expect(await api.admin.inbox()).toHaveLength(1);
    expect(await razorpaySignatures('checkout', 'demo-hook-fixture').authenticate(event)).toBeNull();
  });

  test('only one compensation or conflicting payout, refund recovery by instruction without a second debit', async () => {
    const { api } = await captured();
    api.admin.failNext('submitInstruction', 'AFTER_COMMIT');
    const [initial, conflict] = await Promise.all([
      api.submitInstruction(action('refund'), refund), api.submitInstruction(action('payout'), payout),
    ]);
    expect(value(initial)).toEqual(unknown);
    expect(conflict).toMatchObject(failure('UNKNOWN_OUTCOME'));
    expect(value(await api.submitInstruction(action('refund'), refund))).toEqual(unknown);
    expect(await api.lookupInstruction(ctx('lookupInstruction'), { ...instruction, captureId: 'wrong' }))
      .toMatchObject(failure('NOT_FOUND'));
    const result = value(await api.lookupInstruction(ctx('lookupInstruction'), instruction));
    expect(result.status).toEqual('PROCESSED');
    expect(value(await api.submitInstruction(action('refund'), refund))).toEqual(result);
    expect(await api.submitInstruction(action('changed'), { ...refund, amountPaise: 1 })).toMatchObject(failure('IDEMPOTENCY_CONFLICT'));
    expect(await api.submitInstruction(action('another'), { ...refund, instructionId: 'new' })).toMatchObject(failure('CONFLICT'));
    expect(await api.submitInstruction(action('later'), payout)).toMatchObject(failure('CONFLICT'));
    expect(api.admin.calls('submitInstruction')).toBe(1);
  });

  test('partner and terms are bound. Hold only the disputed amount and link release, reversal and partial refund', async () => {
    const { api } = await captured();
    for (const payee of [{ kind: 'ORGANISER', organiserId: 'other' }, { kind: 'OUTLET', outletId: 'other' }] as const) {
      expect(await api.submitInstruction(action('foreign'), { ...payout, payee })).toMatchObject(failure('FORBIDDEN'));
    }
    expect(await api.submitInstruction(action('early'), { ...payout, dueAt: new Date(time + 1).toISOString() }))
      .toMatchObject(failure('CONFLICT'));
    expect(value(await api.submitInstruction(action('hold'), hold)).status).toBe('ON_HOLD');
    expect(await api.submitInstruction(action('terms'), { ...payout, termsVersion: 2 })).toMatchObject(failure('CONFLICT'));
    expect(value(await api.submitInstruction(action('payout'), payout)).status).toBe('PROCESSED');
    const release = { ...base, instructionId: 'release', kind: 'RELEASE', amountPaise: 1000,
      holdInstructionId: 'hold', disputeId: 'dispute' } as const;
    expect(value(await api.submitInstruction(action('release'), release)).status).toEqual('PROCESSED');
    expect(await api.submitInstruction(action('release2'), { ...release, instructionId: 'release2' })).toMatchObject(failure('CONFLICT'));
    const partial = { ...refund, amountPaise: 5_000, reason: 'CORRECTION' } as const;
    expect(await api.submitInstruction(action('refund'), partial)).toMatchObject(failure('CONFLICT'));
    const reversal = { ...base, kind: 'REVERSE_TRANSFER', reversalId: 'correction', instructionId: 'reverse',
      transferInstructionId: 'payout', amountPaise: 2_000 } as const;
    expect(value(await api.submitInstruction(action('reverse'), reversal)).status).toBe('REVERSED');
    expect(value(await api.submitInstruction(action('refund'), partial)).status).toBe('PROCESSED');
    expect(api.admin.calls('submitInstruction')).toEqual(5);
  });

  test('reject unproven settlement controls, over-refund and a stale provider snapshot', async () => {
    const settings = paymentOptions();
    settings.policy.disputes = 'UNPROVEN';
    settings.policy.partialRefund = false;
    const { api } = await captured(settings);
    expect(await api.submitInstruction(action('hold'), hold)).toMatchObject(failure('CONFLICT'));
    expect(await api.submitInstruction(action('partial'), { ...refund, amountPaise: 500 })).toMatchObject(failure('CONFLICT'));
    api.admin.observe(attempt.attemptId, 'CAPTURED', 100);
    value(await api.lookupPayment(lookup, attempt));
    expect(await api.submitInstruction(action('refund'), refund)).toMatchObject(failure('CONFLICT'));
    api.admin.observe(attempt.attemptId, 'CAPTURED', 0);
    expect(await api.lookupPayment(lookup, attempt)).toMatchObject(failure('CONFLICT'));
    expect(api.admin.calls('submitInstruction')).toBe(0);
  });

  test('statement rows must be scoped, linked and match verified amounts', async () => {
    const { api, payment } = await captured();
    const row = { providerPaymentId: payment.providerPaymentId, providerOrderId: payment.providerOrderId,
      providerRef: payment.providerPaymentId, rowId: 'row', kind: 'CAPTURE', currency: 'INR', amountPaise: 16_000,
      creditPaise: 16_000, debitPaise: 0, feesPaise: 0, taxPaise: 0, settlement: { status: 'PENDING' } } as const;
    const range = { route, from: instant, until: new Date(time + 60_000).toISOString() };
    const statement = () => api.statement(ctx('statement'), range);
    api.admin.statement([row]);
    expect(value(await statement()).rows).toEqual([row]);
    api.admin.statement([row, row]);
    expect(await statement()).toMatchObject(failure('CONFLICT'));
    api.admin.statement([{ ...row, providerOrderId: 'other' }]);
    expect(await statement()).toMatchObject(failure('FORBIDDEN'));
    api.admin.statement([{ ...row, amountPaise: 999 }]);
    expect(await statement()).toMatchObject(failure('CONFLICT'));
    const paid = value(await api.submitInstruction(action('payout'), payout));
    if (paid.status === 'UNKNOWN') throw new Error('missing payout');
    api.admin.statement([{ ...row, providerRef: paid.providerRef, kind: 'PAYOUT', amountPaise: 12_000,
      debitPaise: 12_000, creditPaise: 0, settlement: { status: 'SETTLED', settledAt: instant, settlementId: 's', bankRef: 'b' } }]);
    expect(value(await statement()).rows[0].settlement.status).toBe('SETTLED');
  });
});

test('live-shaped injected transport and shared journal isolate provider references across restart and rollback', async () => {
  const binding = { ...route, environment: 'LIVE' } as const;
  const request = { ...attempt, route: binding };
  const send = vi.fn(async (exchange: PaymentExchange) => {
    if (exchange.operation === 'startCheckout') return { ...request, providerOrderId: 'o', checkoutHandle: 'h',
      expiresAt: new Date(time + 60_000).toISOString(), flow: 'REDIRECT' };
    return { ...request, status: 'CAPTURED', providerPaymentId: 'p', providerOrderId: 'o', amountPaise: 1,
      refundedPaise: 0, currency: 'INR' };
  });
  const settings: PaymentSettings = { ...paymentOptions(), route: binding, repository: store(paymentJournal()),
    transport: { environment: 'LIVE', send, ...razorpaySignatures('test-only-checkout', 'test-only-webhook') } };
  expect(() => createPaymentAdapter({ ...settings, route })).toThrow();
  expect(() => razorpaySignatures('reused', 'reused')).toThrow();
  const original = createPaymentAdapter(settings);
  const input = { ...charge, route: binding };
  const launch = await original.startCheckout(start, input);
  expect(launch.ok).toBe(true);
  const resumed = createPaymentAdapter(settings);
  expect(await resumed.startCheckout(start, input)).toEqual(launch);
  expect(send).toHaveBeenCalledTimes(1);
  expect(await resumed.lookupPayment(lookup, request)).toMatchObject(failure('CONFLICT'));
  const other = { ...binding, vendor: 'new-gateway' };
  const alternate = createPaymentAdapter({ ...settings, route: other });
  expect(await alternate.startCheckout(ctx('startCheckout', 'replacement'), { ...input, route: other, attemptId: 'new' }))
    .toMatchObject(failure('CONFLICT'));
  expect(await alternate.lookupPayment(lookup, { ...request, route: other })).toMatchObject(failure('NOT_FOUND'));
  expect(send).toHaveBeenCalledTimes(2);
});

test('a paid source cannot be rebound to a new obligation or reopened by a stale checkout handle', async () => {
  const { api } = await captured();
  expect(await api.startCheckout(ctx('startCheckout', 'other'), {
    ...charge, obligationId: 'other', attemptId: 'other',
  })).toMatchObject(failure('CONFLICT'));
  expect(await api.startCheckout(start, charge)).toMatchObject(failure('CONFLICT'));
  expect(api.admin.calls('startCheckout')).toBe(1);
  let clock = time;
  const pending = createPaymentSimulator({ ...paymentOptions(), now: () => clock });
  value(await pending.startCheckout(start, charge));
  clock += 300_000;
  expect(await pending.startCheckout(start, charge)).toMatchObject(failure('EXPIRED'));
});

test('failed or delayed payout needs fresh status and a linked decision before a different instruction', async () => {
  const { api } = await captured();
  api.admin.nextInstruction('PENDING');
  expect(value(await api.submitInstruction(action('payout'), payout)).status).toBe('PENDING');
  expect(await api.submitInstruction(action('refund'), refund)).toMatchObject(failure('UNKNOWN_OUTCOME'));
  api.admin.resolveInstruction('payout', 'FAILED');
  expect(value(await api.lookupInstruction(ctx('lookupInstruction'), { ...instruction, instructionId: 'payout' })).status)
    .toBe('FAILED');
  expect(value(await api.submitInstruction(action('payout'), payout)).status).toBe('FAILED');
  expect(api.admin.calls('submitInstruction')).toBe(1);
  expect(value(await api.submitInstruction(action('refund'), refund)).status).toBe('PROCESSED');
  expect(value(await api.lookupPayment(lookup, attempt))).toMatchObject({ refundedPaise: refund.amountPaise });
  api.admin.observe(attempt.attemptId, 'CAPTURED');
  expect(await api.lookupPayment(lookup, attempt)).toMatchObject(failure('CONFLICT'));
});

test('fresh provider mismatch blocks instructions even if the stored snapshot was valid', async () => {
  const { api } = await captured();
  api.admin.observe(attempt.attemptId, 'CAPTURED', 1_000);
  expect(await api.submitInstruction(action('payout'), payout)).toMatchObject(failure('CONFLICT'));
  expect(api.admin.calls('submitInstruction')).toBe(0);
});

test('pending refund settles once by lookup and updates only the verified refunded amount', async () => {
  const { api } = await captured();
  api.admin.nextInstruction('PENDING');
  expect(value(await api.submitInstruction(action('refund'), refund)).status).toEqual('PENDING');
  api.admin.resolveInstruction('refund', 'PROCESSED');
  expect(value(await api.lookupInstruction(ctx('lookupInstruction'), instruction)).status).toBe('PROCESSED');
  expect(value(await api.lookupPayment(lookup, attempt))).toMatchObject({ refundedPaise: refund.amountPaise });
  expect(api.admin.calls('submitInstruction')).toBe(1);
});

test('loss of authority after a transport write never exposes the result or asks for blind retry', async () => {
  let checks = 0;
  const api = createPaymentSimulator({ ...paymentOptions(), authorize: async () => {
    if (++checks === 3) throw new Error('identity unavailable');
    return true;
  } });
  expect(await api.startCheckout(start, charge)).toMatchObject(failure('UNKNOWN_OUTCOME'));
  expect(value(await api.lookupPayment(lookup, attempt)).status).toBe('PENDING');
  expect(api.admin.calls('startCheckout')).toBe(1);
});
