import type { Input, Output } from '@rmz/contracts';
import { check, findAcrossPages, type Context, type EmployeeOptions } from './scope.ts';
import { canFundEv, charging } from './charging.ts';

type Source = Pick<Input<'createPaymentIntent'>, 'sourceId' | 'sourceType'>;
type Review = Output<'getPaymentIntent'>;
type Quote = Output<'quoteFoodCart'>;

export function commerce(ctx: Context, options: EmployeeOptions) {
  const launch = options.checkout;
  const ev = charging(ctx);
  async function order(id: string) {
    const record = await ctx.read('getFoodOrder', { id });
    check(record.orderId === id);
    return record;
  }
  async function booking(id: string) {
    const { booking } = await ctx.read('getBooking', { id });
    check(booking.bookingId === id);
    return booking;
  }
  async function held(id: string) {
    const value = await booking(id);
    check(value.owner === 'PLATFORM' && value.state === 'HELD', 'CONFLICT');
    check(Date.parse(value.expiresAt) > ctx.now(), 'EXPIRED');
    return value;
  }
  async function parking(id: string) {
    const record = await ctx.read('getParkingSession', { id });
    check(record.id === id && record.payer === 'EMPLOYEE');
    return record;
  }
  function checkEvPayment(record: Output<'getEvReservation'>, intent: Review) {
    check(record.settlement.obligationId === intent.obligationId);
    if (record.billing === 'METERED') check(record.reading?.runningPaise === intent.grossPaise &&
      intent.cashDuePaise === intent.grossPaise);
  }
  async function checkSource({ sourceId, sourceType }: Source, intent?: Review) {
    if (sourceType === 'FOOD') {
      const meal = await order(sourceId);
      check(meal.status === 'AWAITING_FUNDING' && !meal.reviewOpen, 'CONFLICT');
    } else if (sourceType === 'BOOKING') await held(sourceId);
    else if (sourceType === 'EVENT') {
      const record = await ctx.read('getEventRegistration', { id: sourceId });
      check(record.id === sourceId);
      check(record.state === 'HELD' && record.funding === 'PENDING', 'CONFLICT');
      check(Date.parse(record.holdUntil) > ctx.now(), 'EXPIRED');
    } else if (sourceType === 'EV') {
      const record = await ev.reservation(sourceId);
      if (intent) checkEvPayment(record, intent);
      const expired = Date.parse(record.holdExpiresAt) <= ctx.now();
      if (record.billing !== 'METERED' && record.state === 'HELD') check(!expired, 'EXPIRED');
      check(canFundEv(record, expired), 'CONFLICT');
      return record;
    } else {
      check(sourceType === 'PARKING' && intent);
      const { settlement } = await parking(sourceId);
      check(settlement.obligationId === intent.obligationId &&
        (settlement.state === 'REQUESTED' || settlement.state === 'UNPAID'), 'CONFLICT');
    }
  }
  async function status(id: string, payer: Source['sourceType']) {
    const intent = await ctx.read('getPaymentIntent', { id }, payer);
    check(intent.obligationId === id && intent.sourceType === payer);
    return intent;
  }
  async function payment({ sourceId, sourceType }: Source, id: string) {
    const intent = await status(id, sourceType);
    check(intent.sourceId === sourceId);
    return intent;
  }
  async function methods(intent: Review) {
    check(intent.status === 'OPEN' && intent.cashDuePaise > 0 && (!intent.latestAttempt ||
      ['DECLINED', 'FAILED'].includes(intent.latestAttempt.status)), 'CONFLICT');
    const page = await ctx.read('getPaymentMethods', { id: intent.obligationId }, intent.sourceType);
    check(page.version === intent.version, 'VERSION_CONFLICT');
    return page.methods.filter(entry => entry.flow !== 'AUTOMATIC');
  }
  async function history(input: Input<'listMyPaymentActivity'> = {}, payer?: Source['sourceType']) {
    const { obligationId } = input;
    const resource = ctx.resourceFor('listMyPaymentActivity', payer);
    const page = await ctx.read('listMyPaymentActivity', input, payer);
    function permitted(type: Source['sourceType']) {
      if (!payer || type === payer) return true;
      // Parking and charging can share a single facility grant and ledger.
      return (payer === 'EV' || payer === 'PARKING') && (type === 'EV' || type === 'PARKING') &&
        ctx.resourceFor('listMyPaymentActivity', type) === resource;
    }
    check(page.items.every(item => (item.kind !== 'PAYMENT' || permitted(item.payment.sourceType)) &&
      (!obligationId || (item.kind === 'PAYMENT' ? item.payment : item.refund).obligationId === obligationId)));
    check(!page.rewards || page.rewards.vouchers.every(row => row.resourceId === resource && permitted(row.useFor)));
    return page;
  }
  const checkout = {
    payment, status, history,
    async find({ sourceType, sourceId }: Source) {
      const obligation = await findAcrossPages(async cursor => {
        const page = await history({ cursor, limit: 100 }, sourceType);
        const row = page.items.find(entry => entry.kind === 'PAYMENT' &&
          entry.payment.sourceType === sourceType && entry.payment.sourceId === sourceId);
        return { match: row?.kind === 'PAYMENT' ? row.payment.obligationId : undefined, nextCursor: page.nextCursor };
      });
      if (obligation) return payment({ sourceType, sourceId }, obligation);
      return undefined;
    },
    async refund(obligationId: string, id: string, payer?: Source['sourceType']) {
      const receipt = await ctx.read('getRefund', { id }, payer);
      check(receipt.refundId === id && receipt.obligationId === obligationId);
      return receipt;
    },
    async benefits(input: Input<'getPaymentBenefits'>) {
      const { sourceType } = input;
      const resource = ctx.resourceFor('getPaymentBenefits', sourceType);
      const result = await ctx.read('getPaymentBenefits', input, sourceType);
      check(result.vouchers.every(row => row.resourceId === resource && row.useFor === sourceType));
      return result;
    },
    open(input: Input<'createPaymentIntent'> & { sourceType: 'FOOD' | 'BOOKING' | 'EVENT' | 'EV' }) {
      const source = { ...input };
      return ctx.exclusive('fund:' + source.sourceType + ':' + source.sourceId, async () => {
        const reservation = await checkSource(source);
        return ctx.withReference('createPaymentIntent', source.sourceId, source, result => {
          check(result.sourceId === source.sourceId && result.sourceType === source.sourceType);
          if (reservation) checkEvPayment(reservation, result);
          return result;
        }, source.sourceType);
      });
    },
    async review({ sourceId, sourceType }: Source, obligationId: string) {
      const intent = await payment({ sourceId, sourceType }, obligationId);
      await checkSource({ sourceId, sourceType }, intent);
      return { intent, methods: await methods(intent) };
    },
    pay(source: Source, { id, method, expectedVersion }: Input<'startPaymentAttempt'>) {
      const original = { ...source };
      return ctx.exclusive('pay:' + id, async () => {
        check(launch, 'UNAVAILABLE');
        const intent = await payment(original, id);
        check(intent.version === expectedVersion, 'VERSION_CONFLICT');
        const eligible = (await methods(intent)).find(entry => entry.method === method);
        check(eligible);
        await checkSource(original, intent);
        return ctx.withReference('startPaymentAttempt', id, { id, method, expectedVersion }, async submitted => {
          check(submitted.obligationId === id && submitted.attempt.method === method &&
            submitted.attempt.amountPaise === intent.cashDuePaise && submitted.flow === eligible.flow);
          if (submitted.checkoutHandle && submitted.attempt.status === 'PENDING') {
            try { await ctx.live(() => launch(submitted, ctx.signal)); }
            catch { ctx.assertActive(); } // An interrupted provider return is also only a hint.
          }
          const verified = await payment(original, id);
          check(verified.version >= submitted.version && verified.latestAttempt?.attemptId === submitted.attempt.attemptId,
            'UNKNOWN_OUTCOME');
          return verified;
        }, original.sourceType);
      });
    },
  };

  const cafeteria = {
    outlets: (input: Input<'listCampusOutlets'> = {}) => ctx.read('listCampusOutlets', input),
    destinations: (input: Input<'listDeliveryDestinations'> = {}) => ctx.read('listDeliveryDestinations', input),
    menu: (input: Input<'getOutletMenu'>) => ctx.read('getOutletMenu', input),
    async quote(input: Input<'quoteFoodCart'>) {
      const quote = await ctx.submit('quoteFoodCart', input);
      check(quote.outletId === input.id && quote.menuVersion === input.expectedVersion, 'VERSION_CONFLICT');
      return quote;
    },
    place(quote: Quote, fulfilment: Input<'placeFoodOrder'>['fulfilment'], checkout?: Input<'placeFoodOrder'>['checkout']) {
      const { cartId, version, outletId, expiresAt } = quote;
      const mode = fulfilment.mode;
      return ctx.exclusive('order:' + cartId, async () => {
        check(Date.parse(expiresAt) > ctx.now(), 'EXPIRED');
        return ctx.withReference('placeFoodOrder', cartId, { cartId, expectedVersion: version, fulfilment, checkout }, result => {
          check(result.outletId === outletId && result.fulfilment === mode);
          return result;
        });
      });
    },
    orders: (page: Input<'listMyFoodOrders'> = {}) => ctx.read('listMyFoodOrders', page),
    order,
    async pickupCode(id: string) {
      check(ctx.resourceFor('getFoodPickupCode') === ctx.resourceFor('getFoodOrder'));
      const current = await order(id);
      check(current.fulfilment === 'PICKUP' && current.status === 'READY' && !current.reviewOpen, 'CONFLICT');
      const code = await ctx.read('getFoodPickupCode', { id });
      check(code.orderId === id && code.outletId === current.outletId && code.version === current.version);
      check(Date.parse(code.expiresAt) > ctx.now(), 'EXPIRED');
      return code;
    },
    async delivery(id: string) {
      const current = await order(id);
      check(!current.reviewOpen && current.fulfilment === 'DESK' &&
        ['READY', 'DELIVERED'].includes(current.status), 'CONFLICT');
      const scope = ctx.resourceFor('getDeliveryProgress');
      check(scope === id || scope === current.outletId);
      const progress = await ctx.read('getDeliveryProgress', { id });
      const latest = await order(id);
      check(latest.outletId === current.outletId && latest.fulfilment === 'DESK' &&
        !latest.reviewOpen && ['READY', 'DELIVERED'].includes(latest.status) &&
        latest.version >= current.version, 'CONFLICT');
      return progress;
    },
  };

  const bookings = {
    slots: (input: Input<'listBookingSlots'>) => ctx.read('listBookingSlots', input),
    history: (page: Input<'listMyBookings'> = {}) => ctx.read('listMyBookings', page),
    booking,
    hold(slotId: string, expectedVersion: number, checkout?: Input<'createBookingHold'>['checkout']) {
      return ctx.exclusive('slot:' + slotId, async () => {
        const slot = await ctx.read('getBookingSlot', { id: slotId });
        check(slot.slotId === slotId && slot.availability === 'PUBLISHED' && slot.remaining > 0, 'CONFLICT');
        check(slot.version === expectedVersion, 'VERSION_CONFLICT');
        const bookingId = ctx.id();
        const hold = await ctx.withReference('createBookingHold', bookingId, { slotId, bookingId, expectedVersion, checkout }, result => {
          check(result.slotId === slotId && result.bookingId === bookingId && result.resourceId === slot.resourceId);
          return result;
        });
        check(Date.parse(hold.expiresAt) > ctx.now(), 'EXPIRED');
        return hold;
      });
    },
    confirm({ bookingId, obligationId, expectedVersion }: Input<'confirmBooking'>) {
      return ctx.exclusive('booking:' + bookingId, async () => {
        const intent = await payment({ sourceId: bookingId, sourceType: 'BOOKING' }, obligationId);
        check(intent.status === 'CONFIRMED' || intent.status === 'COMMITTED', 'CONFLICT');
        const record = await held(bookingId);
        check(record.version === expectedVersion, 'VERSION_CONFLICT');
        return ctx.withReference('confirmBooking', bookingId, { bookingId, expectedVersion, obligationId }, result => {
          check(result.bookingId === bookingId && result.obligationId === obligationId && result.slotId === record.slotId);
          return result;
        });
      });
    },
    cancel({ id, expectedVersion }: Input<'cancelBooking'>) {
      return ctx.exclusive('booking:' + id, async () => {
        const current = await booking(id);
        check(current.owner === 'PLATFORM' && ['HELD', 'CONFIRMED'].includes(current.state), 'CONFLICT');
        check(current.version === expectedVersion, 'VERSION_CONFLICT');
        return ctx.withReference('cancelBooking', id, { id, expectedVersion }, result => {
          check(result.bookingId === id && result.slotId === current.slotId);
          return result;
        });
      });
    },
  };

  return {
    cafeteria, bookings, checkout,
    mobility: {
      parking, ev,
      availability: () => ctx.read('getParkingAvailability', {}),
      dropoffs: (page: Input<'listValetDropoffs'> = {}) => ctx.read('listValetDropoffs', page),
      dropoff({ vehicleId, termsAccepted }: Input<'requestValetDropoff'>) {
        return ctx.exclusive('dropoff:' + vehicleId, () =>
          ctx.withReference('requestValetDropoff', vehicleId, { vehicleId, termsAccepted }, receipt => {
            check(receipt.vehicleId === vehicleId && receipt.state === 'REQUESTED');
            return receipt;
          }));
      },
      pin(id: string) {
        return ctx.exclusive('valet:' + id, async () => {
          check(ctx.resourceFor('getValetPin') === ctx.resourceFor('getParkingSession'));
          const current = await parking(id);
          check(current.service.mode === 'VALET' && current.service.custody.state === 'REQUESTED' &&
            current.state === 'PARKED' && current.service.custody.readyAt &&
            Date.parse(current.service.custody.readyAt) <= ctx.now(), 'CONFLICT');
          const code = await ctx.read('getValetPin', { id });
          check(code.id === id);
          check(Date.parse(code.expiresAt) > ctx.now(), 'EXPIRED');
          return code;
        });
      },
      sessions: (page: Input<'listParkingSessions'> = {}) => ctx.read('listParkingSessions', page),
      valet({ id, expectedVersion }: Input<'requestValetReturn'>) {
        return ctx.exclusive('valet:' + id, async () => {
          const current = await parking(id);
          check(current.service.mode === 'VALET' && current.service.custody.state === 'PARKED', 'CONFLICT');
          check(current.version === expectedVersion, 'VERSION_CONFLICT');
          return ctx.withReference('requestValetReturn', id, { id, expectedVersion }, receipt => {
            check(receipt.id === id && receipt.payer === 'EMPLOYEE' && receipt.service.mode === 'VALET');
            return receipt;
          });
        });
      },
    },
    async activity(orderId: string, bookingId: string) {
      // A failed court refresh must not mark a verified meal as missing.
      const [meal, reservation] = await Promise.allSettled([order(orderId), booking(bookingId)]);
      ctx.assertActive();
      return { meal, reservation };
    },
  };
}
