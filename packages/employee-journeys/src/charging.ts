import type { Input, Output } from '@rmz/contracts';
import { check, type Context } from './scope.ts';

type Reservation = Output<'getEvReservation'>;

function hasRate(row: Reservation) {
  return row.slot?.id === row.slotId && (row.slot.ratePaisePerKwh ?? 0) > 0;
}

function ready(row: Reservation) {
  return row.billing === 'METERED' ? hasRate(row) && row.settlement.state === 'UNPRICED'
    : row.settlement.state === 'SETTLED';
}

/** The hold deadline does not invalidate an invoice after metered charging. */
export function canFundEv(row: Reservation, expired: boolean) {
  if (row.settlement.state !== 'PENDING') return false;
  if (row.billing === 'METERED') return hasRate(row) && row.state === 'COMPLETED' &&
    row.settlement.benefitPaise === 0 && row.settlement.cashPaise === row.settlement.feePaise &&
    row.reading?.runningPaise === row.settlement.feePaise && row.reading.latestWh >= row.reading.startWh;
  return row.state === 'HELD' && !expired;
}

export function canConfirmEv(row: Reservation, expired: boolean) {
  return row.state === 'HELD' && !expired && ready(row);
}

export function canControlEv(row: Reservation) {
  return ['CONFIRMED', 'CHARGING', 'INTERRUPTED'].includes(row.state) && ready(row);
}

export function charging(ctx: Context) {
  async function reservation(id: string) {
    const state = await ctx.read('getEvReservation', { id });
    check(state.id === id && (!state.slot || state.slot.id === state.slotId));
    return state;
  }

  function change(operation: 'confirmEvReservation' | 'cancelEvReservation',
    { id, expectedVersion }: Input<'confirmEvReservation'>) {
    return ctx.exclusive('ev:' + id, async () => {
      const row = await reservation(id);
      check(row.version === expectedVersion, 'VERSION_CONFLICT');
      const expired = Date.parse(row.holdExpiresAt) <= ctx.now();
      if (row.state === 'HELD') check(!expired, 'EXPIRED');
      const confirm = operation === 'confirmEvReservation';
      if (confirm) check(canConfirmEv(row, expired), 'CONFLICT');
      else check(row.state === 'HELD' || row.state === 'CONFIRMED', 'CONFLICT');
      return ctx.withReference(operation, id, { id, expectedVersion }, receipt => {
        check(receipt.id === id && receipt.slotId === row.slotId && receipt.version > expectedVersion &&
          receipt.settlement.obligationId === row.settlement.obligationId &&
          (receipt.billing ?? 'PREPAID') === (row.billing ?? 'PREPAID'));
        if (row.billing === 'METERED') check(receipt.slot?.ratePaisePerKwh === row.slot?.ratePaisePerKwh);
        check(confirm ? receipt.state === 'CONFIRMED' && canControlEv(receipt)
          : receipt.state === 'CANCELLED');
        return receipt;
      });
    });
  }

  return {
    vehicles: (input: Input<'listMobilityVehicles'> = {}) => ctx.read('listMobilityVehicles', input),
    async slots(input: Input<'listEvSlots'>) {
      const available = await ctx.read('listEvSlots', input);
      return { ...available, slots: available.slots.filter(slot =>
        Date.parse(slot.endsAt) > ctx.now() && Date.parse(slot.startsAt) < Date.parse(slot.endsAt)) };
    },
    history: (input: Input<'listEvReservations'> = {}) => ctx.read('listEvReservations', input),
    reservation,
    reserve({ slotId, vehicleId, expectedVersion, billing }: Input<'reserveEvSlot'>) {
      return ctx.exclusive('ev-slot:' + slotId, async () => {
        const command = { slotId, vehicleId, expectedVersion, billing };
        const receipt = await ctx.withReference('reserveEvSlot', slotId, command, row => {
          check(row.slotId === slotId && row.state === 'HELD' && (!row.vehicleId || row.vehicleId === vehicleId) &&
            (!row.slot || row.slot.id === slotId));
          check((row.billing ?? 'PREPAID') === (billing ?? 'PREPAID'));
          if (billing === 'METERED') check(ready(row));
          return row;
        });
        check(Date.parse(receipt.holdExpiresAt) > ctx.now(), 'EXPIRED');
        return receipt;
      });
    },
    confirm: (input: Input<'confirmEvReservation'>) => change('confirmEvReservation', input),
    cancel: (input: Input<'cancelEvReservation'>) => change('cancelEvReservation', input),
    advance({ id, expectedVersion, action }: Required<Input<'reconcileEvSession'>>) {
      return ctx.exclusive('ev:' + id, async () => {
        check(action, 'INVALID_INPUT');
        const current = await reservation(id);
        check(current.version === expectedVersion, 'VERSION_CONFLICT');
        const from = {
          START: ['CONFIRMED'], READ: ['CHARGING'], INTERRUPT: ['CHARGING'],
          RESUME: ['INTERRUPTED'], STOP: ['CHARGING', 'INTERRUPTED'],
        };
        check(Object.hasOwn(from, action) && from[action].includes(current.state), 'CONFLICT');
        check(canControlEv(current), 'CONFLICT');
        if (current.slot) {
          check(Date.parse(current.slot.startsAt) <= ctx.now(), 'CONFLICT');
          check(action === 'STOP' || ctx.now() < Date.parse(current.slot.endsAt), 'EXPIRED');
        }
        return ctx.withReference('reconcileEvSession', id, { id, expectedVersion, action }, receipt => {
          check(receipt.id === id && receipt.slotId === current.slotId &&
            (receipt.version > expectedVersion || (action === 'READ' && receipt.version === expectedVersion)) &&
            receipt.settlement.obligationId === current.settlement.obligationId);
          const expected = action === 'STOP' ? 'COMPLETED' : action === 'INTERRUPT' ? 'INTERRUPTED' : 'CHARGING';
          check(receipt.state === expected && (receipt.billing ?? 'PREPAID') === (current.billing ?? 'PREPAID'));
          if (current.billing === 'METERED') {
            const prior = current.reading;
            const sample = receipt.reading;
            check(sample && sample.runningPaise !== undefined && sample.latestWh >= sample.startWh &&
              receipt.slot?.ratePaisePerKwh === current.slot?.ratePaisePerKwh);
            if (prior) check(sample.meterId === prior.meterId && sample.providerSessionId === prior.providerSessionId &&
              sample.startWh === prior.startWh && sample.latestWh >= prior.latestWh &&
              Date.parse(sample.asOf) >= Date.parse(prior.asOf));
            check(action === 'STOP' ? canFundEv(receipt, false) : canControlEv(receipt));
          } else check(receipt.settlement.state === 'SETTLED');
          return receipt;
        });
      });
    },
  };
}
