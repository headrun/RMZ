import { operations as op, type Output } from '@rmz/contracts';
import { expect, it, vi } from 'vitest';
import { PendingAction } from '../src/index.ts';
import { actor, binding, identity, instant, provision } from './fixture.ts';

const due = { ...op.reserveEvSlot.example.output, settlement: {
  state: 'PENDING', obligationId: 'due-3', feePaise: 3000, benefitPaise: 0, cashPaise: 3000,
} };
const ev = { sourceType: 'EV', sourceId: due.id } as const;
const bill = { ...op.createPaymentIntent.example.output, ...ev, obligationId: due.settlement.obligationId,
  cashDuePaise: 3000, grossPaise: 3000, discountPaise: 0 };
const dropoff = op.requestValetDropoff.example;

it('E09 distinguishes parking inventory from custody and recovers a lost drop-off request across pages', async () => {
  let lost = false;
  const f = provision(r => {
    if (r.path.endsWith('availability')) return op.getParkingAvailability.example.output;
    if (r.method === 'POST') {
      if (lost) throw new Error('Interrupted');
      return dropoff.output;
    }
    if (r.path.includes('operations')) return {
      id: r.path.split('/').at(-1), result: { state: 'COMMITTED', entityId: dropoff.output.id, version: 1 },
    };
    return r.path.endsWith('/dropoffs') ? { dropoffs: [], nextCursor: 'next' } : op.listValetDropoffs.example.output;
  });
  const e = await f.start();
  expect(await e.mobility.availability()).toEqual(op.getParkingAvailability.example.output);
  await expect(e.mobility.dropoff({ ...dropoff.input, termsAccepted: false as true }))
    .rejects.toMatchObject({ code: 'INVALID_INPUT' });
  expect(await e.mobility.dropoff(dropoff.input)).toEqual(dropoff.output);
  expect((await e.mobility.dropoffs({ cursor: 'next' })).dropoffs[0].state).toBe('REQUESTED');
  lost = true;
  const failure = await e.mobility.dropoff(dropoff.input).catch(error => error);
  expect(failure).toBeInstanceOf(PendingAction);
  expect(await e.recover(failure.reference)).toEqual(dropoff.output);
  expect(f.pending.open.size).toBe(0);
  expect(f.requests.filter(row => row.method === 'POST')).toHaveLength(2);
  await e.close();
});

it('E10 offers walk-in slots until the end and advances only the funded reservation through the full meter cycle', async () => {
  const slot = { ...op.listEvSlots.example.output.slots[0], startsAt: new Date(instant - 1000).toISOString(),
    endsAt: new Date(instant + 1000).toISOString(), powerKw: 22, connector: 'type-2', feePaise: 3000 };
  let row: Output<'getEvReservation'> = { ...due, slot, state: 'CONFIRMED',
    settlement: { ...due.settlement, state: 'SETTLED', receiptId: 'receipt-3' } };
  const f = provision(req => {
    if (req.path.includes('/slots?')) return { slots: [slot, { ...slot, endsAt: new Date(instant).toISOString() }],
      asOf: slot.startsAt };
    if (req.method === 'POST') {
      const { action } = JSON.parse(req.body!);
      row = { ...row, version: row.version + 1,
        state: action === 'STOP' ? 'COMPLETED' : action === 'INTERRUPT' ? 'INTERRUPTED' : 'CHARGING' };
    }
    return row;
  });
  const e = await f.start();
  const charging = e.mobility.ev;
  expect((await charging.slots({ from: slot.startsAt })).slots).toEqual([slot]);
  await expect(charging.advance({ id: row.id, expectedVersion: 1, action: 'READ' })).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(charging.advance({ id: row.id, expectedVersion: 2, action: 'START' }))
    .rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  for (const action of ['START', 'READ', 'INTERRUPT', 'RESUME', 'STOP'] as const) {
    const version = row.version;
    const result = await charging.advance({ id: row.id, expectedVersion: version, action });
    expect(result.version).toBe(version + 1);
    expect(result.slot?.connector).toBe(slot.connector);
  }
  expect(row.state).toBe('COMPLETED');
  expect(f.pending.open.size).toBe(0);
  expect(f.requests.filter(req => req.method === 'POST')).toHaveLength(5);
  await e.close();
});

it('E10 opens only the original EV obligation and withholds a substituted intent', async () => {
  let obligationId = bill.obligationId;
  const f = provision(req => req.method === 'POST' ? { ...bill, obligationId } : due);
  const e = await f.start();
  expect(await e.checkout.open(ev)).toEqual(bill);
  obligationId = 'other';
  await expect(e.checkout.open(ev)).rejects.toBeInstanceOf(PendingAction);
  expect(f.pending.open.size).toBe(1);
  await e.close();
});

it('E17 E19 paginates the assigned payment history, re-reads the exact obligation and fails closed on mismatched scopes', async () => {
  let cyclic = false;
  let payer = 'PARKING';
  const f = provision(req => {
    if (req.path.includes('/payment-activity')) {
      if (cyclic || !req.path.includes('cursor=next')) return { items: [], nextCursor: 'next' };
      return { items: [{ kind: 'PAYMENT', payment: { ...bill, sourceType: payer } }, { kind: 'PAYMENT', payment: bill }] };
    }
    return bill;
  });
  const e = await f.start();
  expect(await e.checkout.find(ev)).toEqual(bill);
  expect(await e.checkout.find({ ...ev, sourceId: 'absent' })).toBeUndefined();
  expect(await e.checkout.status(bill.obligationId, ev.sourceType)).toEqual(bill);
  await expect(e.checkout.status(bill.obligationId, 'PARKING')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  payer = 'FOOD';
  await expect(e.checkout.find(ev)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  cyclic = true;
  await expect(e.checkout.find(ev)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(f.requests.every(req => req.method === 'GET')).toBe(true);
  await e.close();
});

it('E17 E19 filters benefits by their full grant and source and rejects a foreign rewards ledger', async () => {
  const benefit = op.getPaymentBenefits.example;
  const source = op.getPaymentBenefits.input.parse(benefit.input);
  let resourceId = actor.resource;
  const f = provision(req => {
    const vouchers = benefit.output.vouchers.map(voucher => ({ ...voucher, resourceId }));
    return req.path.includes('benefits') ? { ...benefit.output, vouchers } :
      { items: [], rewards: { vouchers, availablePoints: 120, paisePerPoint: 100 } };
  });
  const e = await f.start();
  expect((await e.checkout.benefits(source)).availablePoints).toBe(120);
  expect((await e.checkout.history({}, 'FOOD')).rewards?.availablePoints).toBe(120);
  await expect(e.checkout.benefits({ ...source, sourceType: 'BOOKING' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  resourceId = 'another-cafe';
  await expect(e.checkout.benefits(source)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(e.checkout.history({}, 'FOOD')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await e.close();
});

it('E15 E23 submits explicit funding choices for the reviewed cart and slot', async () => {
  const slot = op.getBookingSlot.example.output;
  const quote = { ...op.quoteFoodCart.output.parse(op.quoteFoodCart.example.output),
    expiresAt: new Date(instant + 60000).toISOString() };
  const f = provision(req => {
    if (req.method === 'GET') return slot;
    const parsed = JSON.parse(req.body!);
    return req.path.endsWith('/orders') ? op.placeFoodOrder.example.output :
      { ...op.createBookingHold.example.output, bookingId: parsed.bookingId };
  });
  const e = await f.start();
  await e.cafeteria.place(quote, { mode: 'PICKUP' }, 'SELECT_METHOD');
  await e.bookings.hold(slot.slotId, slot.version, 'SELECT_METHOD');
  const choices = f.requests.filter(r => r.method === 'POST').map(r => JSON.parse(r.body!).checkout);
  expect(choices).toEqual(['SELECT_METHOD', 'SELECT_METHOD']);
  await e.close();
});

it('E19 verifies an explicit outlet binding and hides a delivery if the order enters review during refresh', async () => {
  const meal = { ...op.getFoodOrder.example.output, fulfilment: 'DESK' };
  const outlet = { ...actor, resource: meal.outletId, grantId: 'outlet-grant',
    permissions: [op.getFoodOrder.permission, op.getDeliveryProgress.permission] };
  const primary = binding(() => ({ ...identity, grants: [...identity.grants,
    { ...identity.grants[0], grantId: outlet.grantId, resourceId: outlet.resource }] }));
  let reviewOpen = false;
  let interrupt = false;
  const handler = vi.fn((path: string) => {
    if (path.endsWith('/delivery')) {
      reviewOpen = interrupt;
      return op.getDeliveryProgress.example.output;
    }
    return { ...meal, reviewOpen };
  });
  const cafe = binding(req => handler(req.path), outlet);
  const f = provision(vi.fn(), { identity: primary, domains: { 'food-ordering': cafe }, actions: { getDeliveryProgress: cafe } });
  const e = await f.start();
  expect(await e.cafeteria.delivery(meal.orderId)).toEqual(op.getDeliveryProgress.example.output);
  interrupt = true;
  await expect(e.cafeteria.delivery(meal.orderId)).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(e.cafeteria.delivery(meal.orderId)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(handler.mock.calls.filter(([path]) => path.endsWith('/delivery'))).toHaveLength(2);
  await e.close();
});

it('E29 transmits a comment only for verified evidence and keeps the text out of pending references', async () => {
  const meal = op.getFoodOrder.example.output;
  const review = { evidenceId: meal.orderId, kind: 'OUTLET' as const, score: 4, comment: '  Great lunch  ' };
  let reviewOpen = true;
  const f = provision(req => req.method === 'POST' ? op.submitRating.example.output :
    { ...meal, status: 'COLLECTED', reviewOpen });
  const e = await f.start();
  await expect(e.community.feedback.submit(review)).rejects.toMatchObject({ code: 'CONFLICT' });
  reviewOpen = false;
  expect(await e.community.feedback.submit(review)).toEqual(op.submitRating.example.output);
  expect(JSON.parse(f.requests.at(-1)!.body!).comment).toBe('Great lunch');
  expect(JSON.stringify(f.pending.reserve.mock.calls)).not.toContain('Great lunch');
  await e.close();
});
