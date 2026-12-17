import { operations as op, type Output } from '@rmz/contracts';
import { expect, it } from 'vitest';
import { canConfirmEv, canControlEv, canFundEv, PendingAction } from '../src/index.ts';
import { instant, provision } from './fixture.ts';

type Reservation = Output<'getEvReservation'>;
const slot = { ...op.listEvSlots.example.output.slots[0], startsAt: new Date(instant - 10000).toISOString(),
  endsAt: new Date(instant + 60000).toISOString(), ratePaisePerKwh: 1250 };
const hold: Reservation = {
  ...op.reserveEvSlot.output.parse(op.reserveEvSlot.example.output), slot, billing: 'METERED',
  holdExpiresAt: new Date(instant + 1000).toISOString(), vehicleId: 'vehicle-1',
};
const request = { ...op.reserveEvSlot.example.input, billing: 'METERED' } as const;
const source = { sourceId: hold.id, sourceType: 'EV' as const };
const obligationId = hold.settlement.obligationId;
const reading = { providerSessionId: 'provider-a', meterId: 'meter-a', startWh: 5000, latestWh: 7000,
  runningPaise: 2500, asOf: new Date(instant).toISOString() };
const due = { state: 'PENDING' as const, obligationId, feePaise: 2500, cashPaise: 2500, benefitPaise: 0 };
const final: Reservation = { ...hold, state: 'COMPLETED', reading, settlement: due, version: 5 };
const intent: Output<'getPaymentIntent'> = {
  ...source, version: 1, obligationId, grossPaise: due.feePaise, cashDuePaise: due.cashPaise,
  discountPaise: 0, benefitPaise: 0, status: 'OPEN',
};

it('E10 confirms an unpriced metered hold and opens postpay only after the final reading, even after the hold deadline', async () => {
  let now = instant;
  let row = hold;
  let paid = false;
  const attempt = { attemptId: 'payment-1', method: 'UPI', amountPaise: due.cashPaise, status: 'PENDING' };
  const f = provision(req => {
    if (req.path.endsWith('/payment-intents')) return intent;
    if (req.path.endsWith('/methods')) return { version: 1, methods: [{ method: 'UPI', flow: 'REDIRECT' }] };
    if (req.path.endsWith('/attempts')) {
      paid = true;
      return { obligationId, version: 2, attempt, flow: 'REDIRECT' };
    }
    if (req.path.includes('/payment-intents/')) return paid
      ? { ...intent, status: 'CONFIRMED', version: 3, latestAttempt: { ...attempt, status: 'CAPTURED' } } : intent;
    if (req.path.endsWith('/confirmation')) row = { ...hold, state: 'CONFIRMED', version: 2 };
    if (req.path.endsWith('/reconciliation')) {
      const { action } = JSON.parse(req.body!);
      row = action === 'STOP' ? final : { ...row, state: 'CHARGING', version: row.version + 1, reading };
    }
    return row;
  }, { now: () => now, checkout: async () => {} });
  const e = await f.start();
  const ev = e.mobility.ev;
  const held = await ev.reserve(request);
  expect(JSON.parse(f.requests.at(-1)!.body!).billing).toBe('METERED');
  expect(canConfirmEv(held, false)).toBe(true);
  expect(canConfirmEv(held, true)).toBe(false);
  await expect(e.checkout.open(source)).rejects.toMatchObject({ code: 'CONFLICT' });
  const live = await ev.confirm({ id: held.id, expectedVersion: held.version });
  expect(canControlEv(live)).toBe(true);
  const active = await ev.advance({ id: held.id, expectedVersion: live.version, action: 'START' });
  expect(canFundEv(active, false)).toBe(false);
  now += 2000;
  await expect(e.checkout.open(source)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(f.requests.filter(req => req.path.endsWith('/payment-intents'))).toHaveLength(0);
  const stopped = await ev.advance({ id: held.id, expectedVersion: active.version, action: 'STOP' });
  expect(canControlEv(stopped)).toBe(false);
  expect(canFundEv(stopped, true)).toBe(true);
  expect(await e.checkout.open(source)).toEqual(intent);
  expect((await e.checkout.review(source, obligationId)).intent).toEqual(intent);
  expect((await e.checkout.pay(source, { id: obligationId, method: 'UPI', expectedVersion: 1 })).status).toBe('CONFIRMED');
  expect(f.pending.open.size).toBe(0);
  expect(f.requests.filter(req => req.path.endsWith('/attempts'))).toHaveLength(1);
  await e.close();
});

it('E10 refuses premature or mismatched billing and accepts a final zero-use invoice', async () => {
  expect(canFundEv({ ...final, state: 'CHARGING' }, false)).toBe(false);
  expect(canFundEv({ ...final, slot: undefined }, false)).toBe(false);
  expect(canFundEv({ ...final, billing: 'PREPAID' }, false)).toBe(false);
  expect(canFundEv({ ...final, reading: undefined }, false)).toBe(false);
  expect(canFundEv({ ...final, reading: { ...reading, runningPaise: due.feePaise + 1 } }, false)).toBe(false);
  expect(canFundEv({ ...final, settlement: { ...due, state: 'SETTLED', receiptId: 'settled' } }, false)).toBe(false);
  expect(canFundEv({ ...final, reading: { ...reading, latestWh: reading.startWh, runningPaise: 0 },
    settlement: { ...due, feePaise: 0, cashPaise: 0 } }, true)).toBe(true);
  expect(canConfirmEv({ ...hold, billing: 'PREPAID' }, false)).toBe(false);
  expect(canConfirmEv({ ...hold, slot: { ...slot, ratePaisePerKwh: undefined } }, false)).toBe(false);
  const f = provision(() => ({ ...hold, billing: 'PREPAID' }));
  const e = await f.start();
  await expect(e.mobility.ev.reserve(request)).rejects.toBeInstanceOf(PendingAction);
  expect(f.pending.open.size).toBe(1);
  await e.close();
});

it('E10 withholds a response from a different meter and recovers the original action without another stop', async () => {
  const active = { ...hold, state: 'CHARGING', reading, version: 4 };
  let committed = false;
  const f = provision(req => {
    if (req.path.includes('operations/')) return { id: req.path.split('/').at(-1),
      result: { state: 'COMMITTED', entityId: hold.id, version: final.version } };
    if (req.method === 'POST') {
      committed = true;
      return { ...final, reading: { ...reading, meterId: 'another-meter' } };
    }
    return committed ? final : active;
  });
  const e = await f.start();
  const failure = await e.mobility.ev.advance({ id: hold.id, expectedVersion: active.version, action: 'STOP' })
    .catch(error => error);
  expect(failure).toBeInstanceOf(PendingAction);
  expect(JSON.stringify(failure.reference)).not.toContain(reading.meterId);
  expect(await e.recover(failure.reference)).toEqual(final);
  expect(f.requests.filter(r => r.method === 'POST')).toHaveLength(1);
  expect(f.pending.open.size).toBe(0);
  await e.close();
});

it('E10 refuses a substituted finance amount on the same meter obligation before a new attempt', async () => {
  const fault = { ...intent, grossPaise: 3500, cashDuePaise: 3500 };
  const f = provision(req => req.path.includes('/payment-intents') ? fault : final);
  const e = await f.start();
  await expect(e.checkout.review(source, obligationId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(e.checkout.open(source)).rejects.toBeInstanceOf(PendingAction);
  expect(f.requests.some(req => req.path.endsWith('/attempts'))).toBe(false);
  await e.close();
});
