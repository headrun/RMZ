import type { ApiRequest } from '@rmz/api-clients';
import { operations as ops, type Input, type Output } from '@rmz/contracts';
import { expect, it, vi } from 'vitest';
import { PendingAction, type Pending } from '../src/index.ts';
import { actor, binding, identity, instant, provision } from './fixture.ts';

const expiresAt = new Date(instant + 300000).toISOString();
const food = { sourceId: 'meal-42', sourceType: 'FOOD' } as const;
const foodIntent: Output<'getPaymentIntent'> = { ...ops.createPaymentIntent.example.output, ...food };
const method: Input<'startPaymentAttempt'> = { method: 'MEAL_CARD', expectedVersion: 1, id: foodIntent.obligationId };
const checkoutResponse = ops.startPaymentAttempt.example.output;
const order = ops.getFoodOrder.example.output;
const quote = { ...ops.quoteFoodCart.output.parse(ops.quoteFoodCart.example.output), expiresAt };
const held = ops.createBookingHold.output.parse(ops.createBookingHold.example.output);
const orderInput = { id: 'cafe-a', expectedVersion: 12, lines: [{ sku: 'lunch', quantity: 1 }] };
const due = { ...order, status: 'AWAITING_FUNDING', version: 1 };

it('W-05 tracks a meal-card desk order and paid court together under separate, verified resource grants', async () => {
  let status: Output<'getFoodOrder'>['status'] = 'AWAITING_FUNDING';
  let reservation: Output<'getBooking'>['booking'] | undefined;
  const bills = new Map<string, Output<'getPaymentIntent'>>();
  const calls: ApiRequest[] = [];
  const primary = { ...actor, permissions: [ops.getIdentitySession.permission] };
  const permitted = (area: string) => actor.permissions.filter(name => name.startsWith(area + '.'));
  const cafe = { ...actor, resource: 'cafe-a', grantId: 'outlet-grant', permissions: permitted('food-ordering') };
  const tower = { ...actor, resource: 'tower-a', grantId: 'tower-grant',
    permissions: [...permitted('bookings'), ops.listDeliveryDestinations.permission] };
  const lunchPayer = { ...actor, resource: 'cafe-a', grantId: 'meal-payer', permissions: permitted('payments-and-finance') };
  const courtPayer = { ...lunchPayer, resource: 'court-2', grantId: 'court-payer' };
  const deskOrder = { ...actor, resource: food.sourceId, grantId: 'order-grant', permissions: [ops.getDeliveryProgress.permission] };
  const issued: string[] = [];
  const checkout = vi.fn(async ({ obligationId }: Output<'startPaymentAttempt'>) => {
    const record = bills.get(obligationId)!;
    bills.set(obligationId, { ...record, status: 'CONFIRMED', version: record.version + 1,
      latestAttempt: { ...record.latestAttempt!, status: 'CAPTURED' } });
    if (obligationId === foodIntent.obligationId) status = 'PREPARING';
  });
  function finance(req: ApiRequest, expected: 'FOOD' | 'BOOKING') {
    if (req.path.endsWith('/payment-intents')) {
      const input = JSON.parse(req.body!) as Input<'createPaymentIntent'>;
      expect(input.sourceType).toBe(expected);
      const intent = input.sourceType === 'FOOD' ? { ...foodIntent } : { ...foodIntent,
        obligationId: 'court-bill', sourceType: input.sourceType, sourceId: input.sourceId, discountPaise: 0, cashDuePaise: 20000 };
      bills.set(intent.obligationId, intent);
      return intent;
    }
    const [, id, action] = req.path.match(/payment-intents\/([^/]+)(?:\/(methods|attempts))?$/) ?? [];
    const intent = bills.get(id)!;
    expect(intent.sourceType).toBe(expected);
    if (!action) return intent;
    if (action === 'methods') return ops.getPaymentMethods.example.output;
    const request = JSON.parse(req.body!) as Input<'startPaymentAttempt'>;
    const attempt = { method: request.method, attemptId: 'attempt-' + id, amountPaise: intent.cashDuePaise,
      status: 'PENDING' as const };
    bills.set(id, { ...intent, latestAttempt: attempt, status: 'PENDING', version: 2 });
    return { obligationId: id, version: 2, attempt, flow: 'HOSTED', checkoutHandle: 'opaque-handle' };
  }
  function outlet(req: ApiRequest) {
    if (req.path.endsWith('/menu')) return ops.getOutletMenu.example.output;
    if (req.path.endsWith('/carts')) return quote;
    if (req.path.endsWith('/orders')) return { ...ops.placeFoodOrder.example.output, fulfilment: 'DESK' };
    if (req.path.endsWith('/meal-42')) return { ...order, status, fulfilment: 'DESK', version: status === 'READY' ? 2 : 1 };
    throw new Error();
  }
  function inventory(req: ApiRequest) {
    if (req.path.endsWith('/delivery-destinations')) return ops.listDeliveryDestinations.example.output;
    if (req.path.endsWith('/slot-21')) return ops.getBookingSlot.example.output;
    if (req.path.endsWith('/booking-holds')) {
      const input = JSON.parse(req.body!) as Input<'createBookingHold'>;
      issued.push(input.bookingId);
      reservation = { ...held, bookingId: input.bookingId, expiresAt };
      return reservation;
    }
    if (req.path.endsWith('/bookings')) {
      const input = JSON.parse(req.body!) as Input<'confirmBooking'>;
      reservation = { ...ops.confirmBooking.output.parse(ops.confirmBooking.example.output), bookingId: input.bookingId, obligationId: input.obligationId };
      return reservation;
    }
    if (req.path.endsWith('/' + reservation?.bookingId)) return { booking: reservation };
    throw new Error();
  }
  function generation(delivery: boolean) {
    const granted = [primary, cafe, tower, lunchPayer, courtPayer, ...(delivery ? [deskOrder] : [])];
    const grants = granted.map(({ grantId, resource }) => ({ ...identity.grants[0], grantId, resourceId: resource }));
    const site = binding(inventory, tower, calls);
    return {
      identity: binding(() => ({ ...identity, grants }), primary, calls),
      domains: {
        'food-ordering': binding(outlet, cafe, calls), bookings: site, 'workplace-services': site,
        ...(delivery && { 'runner-delivery': binding(() => ops.getDeliveryProgress.example.output, deskOrder, calls) }),
      },
      payers: {
        FOOD: binding(req => finance(req, 'FOOD'), lunchPayer, calls),
        BOOKING: binding(req => finance(req, 'BOOKING'), courtPayer, calls),
      },
    };
  }
  const f = provision(vi.fn(), { ...generation(false), checkout });
  const e = await f.start();
  const destinations = await e.cafeteria.destinations();
  const menu = await e.cafeteria.menu({ id: cafe.resource });
  const priced = await e.cafeteria.quote({ ...orderInput, expectedVersion: menu.version });
  const meal = await e.cafeteria.place(priced, { mode: 'DESK', destinationId: destinations.destinations[0].destinationId });
  expect(meal.fulfilment).toBe('DESK');
  const cost = await e.checkout.open({ ...food, voucherId: 'voucher-a' });
  expect(cost.cashDuePaise).toBe(16000);
  expect((await e.checkout.review(food, cost.obligationId)).methods.some(m => m.method === 'MEAL_CARD')).toBe(true);
  const payment = e.checkout.pay(food, method);
  await expect(e.checkout.pay(food, method)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect((await payment).status).toBe('CONFIRMED');
  const hold = await e.bookings.hold('slot-21', 4);
  const courtSource = { sourceType: 'BOOKING', sourceId: hold.bookingId } as const;
  const courtCost = await e.checkout.open(courtSource);
  expect(courtCost.obligationId).not.toBe(cost.obligationId);
  await e.checkout.pay(courtSource, { id: courtCost.obligationId, method: 'CARD', expectedVersion: 1 });
  await e.bookings.confirm({ obligationId: courtCost.obligationId, bookingId: hold.bookingId, expectedVersion: hold.version });
  expect(await e.activity(meal.orderId, hold.bookingId)).toMatchObject({
    meal: { status: 'fulfilled', value: { status: 'PREPARING' } },
    reservation: { status: 'fulfilled', value: { state: 'CONFIRMED', obligationId: 'court-bill' } },
  });
  status = 'READY';
  await expect(e.cafeteria.pickupCode(meal.orderId)).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(e.cafeteria.delivery(meal.orderId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  const refreshed = await e.rebind({ ...f.options, ...generation(true) });
  expect(e.signal.aborted).toBe(true);
  await expect(e.cafeteria.delivery(meal.orderId)).rejects.toThrow();
  expect((await refreshed.cafeteria.delivery(meal.orderId)).state).toBe('PICKED_UP');
  expect(checkout).toHaveBeenCalledTimes(2);
  expect(calls.filter(req => req.path.endsWith('/attempts'))).toHaveLength(2);
  expect(issued).toEqual([hold.bookingId]);
  expect(calls.some(req => req.path.includes('pickup-code'))).toBe(false);
  expect(f.pending.open.size).toBe(0);
  await refreshed.close();
});

it('PRD-13 displays a pickup code only after verified readiness and refuses expired or collected material', async () => {
  let status = 'POS_PENDING';
  let end = expiresAt;
  const f = provision(req => req.path.endsWith('/pickup-code')
    ? { ...ops.getFoodPickupCode.example.output, expiresAt: end }
    : { ...order, status });
  const e = await f.start();
  await expect(e.cafeteria.pickupCode(food.sourceId)).rejects.toMatchObject({ code: 'CONFLICT' });
  status = 'READY';
  const code = await e.cafeteria.pickupCode(food.sourceId);
  expect(code.orderId).toBe(food.sourceId);
  end = new Date(instant).toISOString();
  await expect(e.cafeteria.pickupCode(food.sourceId)).rejects.toMatchObject({ code: 'EXPIRED' });
  status = 'COLLECTED';
  await expect(e.cafeteria.pickupCode(food.sourceId)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(f.requests.filter(req => req.path.endsWith('/pickup-code'))).toHaveLength(2);
  expect(f.requests.every(req => req.method === 'GET')).toBe(true);
  await e.close();
});

it('PRD-32 keeps a dropped payment attempt on its obligation and never opens a second attempt', async () => {
  let attempted = false;
  let confirmed = false;
  const checkout = vi.fn();
  const f = provision(req => {
    if (req.path.endsWith('/meal-42')) return due;
    if (req.path.endsWith('/methods')) return ops.getPaymentMethods.example.output;
    if (req.path.endsWith('/attempts')) { attempted = true; throw new Error(); }
    if (req.path.includes('finance/operations')) return { status: 'COMMITTED', resultId: checkoutResponse.attempt.attemptId };
    return attempted ? { ...foodIntent, latestAttempt: checkoutResponse.attempt,
      status: confirmed ? 'CONFIRMED' : 'PENDING', version: 2 } : foodIntent;
  }, { checkout });
  const e = await f.start();
  const error = await e.checkout.pay(food, method).catch(error => error);
  expect(error).toBeInstanceOf(PendingAction);
  const ref: Pending = error.reference;
  expect(f.pending.open.get(ref.operationId)).toEqual(ref);
  await expect(e.checkout.pay(food, { ...method, expectedVersion: 2 })).rejects.toMatchObject({ code: 'CONFLICT' });
  confirmed = true;
  expect(await e.recover(ref)).toMatchObject({ status: 'CONFIRMED', obligationId: foodIntent.obligationId });
  expect(f.requests.filter(req => req.path.endsWith('/attempts'))).toHaveLength(1);
  expect(checkout).not.toHaveBeenCalled();
  expect(f.pending.open.size).toBe(0);
  await e.close();
});

it('does not interpret a provider return as payment and refuses a stale or wrong order', async () => {
  let sent = false;
  const f = provision(req => {
    if (req.path.endsWith('/meal-42')) return due;
    if (req.path.endsWith('/methods')) return ops.getPaymentMethods.example.output;
    if (req.path.endsWith('/attempts')) { sent = true; return checkoutResponse; }
    return sent ? { ...foodIntent, status: 'PENDING', version: 2, latestAttempt: checkoutResponse.attempt } : foodIntent;
  }, { checkout: async () => { throw new Error('Interrupted'); } });
  const e = await f.start();
  await expect(e.checkout.pay({ ...food, sourceId: 'other' }, method)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(e.checkout.pay(food, { ...method, expectedVersion: 7 })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect((await e.checkout.pay(food, method)).status).toBe('PENDING');
  expect(f.requests.filter(req => req.path.endsWith('/attempts'))).toHaveLength(1);
  await e.close();
});

it('keeps only the attempt reference across an interrupted provider return and verifies on restart', async () => {
  const controller = new AbortController();
  const f = provision(req => {
    if (req.path.endsWith('/meal-42')) return due;
    if (req.path.endsWith('/methods')) return ops.getPaymentMethods.example.output;
    if (req.path.endsWith('/attempts')) return checkoutResponse;
    return foodIntent;
  }, { signal: controller.signal, checkout: async () => { controller.abort(); } });
  const first = await f.start();
  await expect(first.checkout.pay(food, method)).rejects.toThrow();
  await first.close();
  const [ref] = f.pending.open.values();
  expect(ref).toMatchObject({ operation: 'startPaymentAttempt', businessId: foodIntent.obligationId });
  expect(JSON.stringify(ref)).not.toMatch(/checkoutHandle|MEAL_CARD/);
  const restarted = provision(req => req.path.includes('finance/operations')
    ? { status: 'COMMITTED', resultId: checkoutResponse.attempt.attemptId }
    : { ...foodIntent, status: 'PENDING', version: 2, latestAttempt: checkoutResponse.attempt },
    { journal: f.pending });
  const second = await restarted.start();
  expect(await second.recover(ref)).toMatchObject({ status: 'PENDING' });
  expect(restarted.requests.every(r => r.method === 'GET')).toBe(true);
  expect(f.pending.open.size).toBe(0);
  await second.close();
});

it('reconciles a lost food submission by lookup and blocks a repeat while unresolved', async () => {
  let acknowledged = false;
  const f = provision(req => {
    if (req.path.endsWith('/orders')) throw new Error('Lost receipt');
    if (req.path.includes('/food-operations/')) return { operationId: req.path.split('/').at(-1), resourceId: order.orderId,
      outcome: acknowledged ? 'COMMITTED' : 'PENDING', version: 1 };
    return order;
  });
  const e = await f.start();
  const place = () => e.cafeteria.place(quote, { mode: 'PICKUP' });
  const failure = await place().catch(error => error);
  expect(failure).toBeInstanceOf(PendingAction);
  await expect(place()).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await e.recover(failure.reference)).toMatchObject({ outcome: 'PENDING' });
  expect(f.pending.open.size).toBe(1);
  acknowledged = true;
  expect(await e.recover(failure.reference)).toMatchObject({ orderId: order.orderId });
  expect(f.pending.open.size).toBe(0);
  expect(f.requests.filter(r => r.method === 'POST')).toHaveLength(1);
  await e.close();
});

it('does not dispatch checkout effects without a protected journal', async () => {
  const f = provision(vi.fn(), { journal: undefined });
  const e = await f.start();
  await expect(e.cafeteria.place(quote, { mode: 'PICKUP' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(f.requests.every(r => r.method === 'GET')).toBe(true);
  await e.close();
});

it('W-02 uses the same pass history and parking obligation, separating pending release from settlement', async () => {
  let settled = false;
  const f = provision(req => {
    if (req.path.endsWith('/passes/entries')) return ops.listMyCampusEntries.example.output;
    if (req.path.endsWith('/parking/sessions')) return ops.listParkingSessions.example.output;
    if (req.path.endsWith('/park-1')) return settled ? ops.getParkingSession.example.output : ops.releaseParking.example.output;
    if (req.path.endsWith('/due-1')) return { ...foodIntent, sourceType: 'PARKING', sourceId: 'park-1', obligationId: 'due-1' };
    throw new Error();
  });
  const e = await f.start();
  expect((await e.access.entries()).entries[0].purpose).toBe('GATE');
  const parking = (await e.mobility.sessions()).sessions[0];
  expect(parking.entryMethod).toBe('CAMPUS_PASS');
  expect((await e.mobility.parking(parking.id)).state).toBe('EXIT_AUTHORISED');
  await expect(e.checkout.review({ sourceType: 'PARKING', sourceId: parking.id }, parking.settlement.obligationId))
    .rejects.toMatchObject({ code: 'CONFLICT' });
  settled = true;
  expect((await e.mobility.parking(parking.id)).settlement).toMatchObject({ state: 'SETTLED', receiptId: 'receipt-1' });
  expect(f.requests.every(req => req.method === 'GET')).toBe(true);
  await e.close();
});

it('PRD-20 treats a timed-out hold by booking ID, denies late capture and leaves legacy inventory untouched', async () => {
  let bookingId = '';
  const legacy = ops.listMyBookings.example.output.items[1];
  const f = provision(req => {
    if (req.path.endsWith('/slot-21')) return ops.getBookingSlot.example.output;
    if (req.path.endsWith('/booking-holds')) {
      bookingId = JSON.parse(req.body!).bookingId;
      throw new Error();
    }
    if (req.path.endsWith('/court-fee')) return { ...foodIntent, obligationId: 'court-fee', sourceType: 'BOOKING',
      sourceId: bookingId, status: 'CONFIRMED' };
    if (req.path.endsWith('/' + legacy.bookingId)) return { booking: legacy };
    return { booking: { ...held, bookingId, expiresAt: new Date(instant).toISOString() } };
  });
  const e = await f.start();
  const failure = await e.bookings.hold('slot-21', 4).catch(error => error);
  expect(failure).toBeInstanceOf(PendingAction);
  await expect(e.bookings.hold('slot-21', 4)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await e.recover(failure.reference)).toMatchObject({ bookingId });
  await expect(e.bookings.confirm({ bookingId, obligationId: 'court-fee', expectedVersion: 1 }))
    .rejects.toMatchObject({ code: 'EXPIRED' });
  await expect(e.bookings.cancel({ id: legacy.bookingId, expectedVersion: legacy.version }))
    .rejects.toMatchObject({ code: 'CONFLICT' });
  expect(f.requests.filter(req => req.method === 'POST')).toHaveLength(1);
  await e.close();
});

it('matches a refund to its original obligation and withholds unrelated payment activity', async () => {
  const refund = ops.getRefund.example.output;
  const f = provision(req => req.path.includes('payment-activity') ? ops.listMyPaymentActivity.example.output : refund);
  const e = await f.start();
  expect((await e.checkout.history({ obligationId: refund.obligationId })).items[0].kind).toBe('REFUND');
  expect(await e.checkout.refund(refund.obligationId, refund.refundId)).toMatchObject({ status: 'REVERSED' });
  await expect(e.checkout.history({ obligationId: 'other' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(e.checkout.refund('other', refund.refundId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await e.close();
});

it('reconciles a valet request against the original employee parking record before permitting another action', async () => {
  let sent = false;
  const original = { ...ops.requestValetReturn.example.output, payer: 'EMPLOYEE' };
  const f = provision(req => {
    if (req.method === 'POST') { sent = true; throw new Error('Interrupted'); }
    if (req.path.includes('/operations/')) return { id: req.path.split('/').at(-1),
      result: { state: 'COMMITTED', entityId: original.id, version: 2 } };
    return sent ? original : { ...original, version: 1, service: { mode: 'VALET', custody: { state: 'PARKED' } } };
  });
  const e = await f.start();
  const failure = await e.mobility.valet({ id: original.id, expectedVersion: 1 }).catch(error => error);
  expect(failure).toBeInstanceOf(PendingAction);
  expect(await e.recover(failure.reference)).toMatchObject({ service: { custody: { state: 'REQUESTED' } } });
  await expect(e.mobility.valet({ id: original.id, expectedVersion: 2 })).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(f.requests.filter(req => req.method === 'POST')).toHaveLength(1);
  await e.close();
});
