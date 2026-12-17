import { randomUUID } from 'node:crypto';
import { id as identifier } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/mobility';
import type { Context } from '@rmz/service-runtime';
import {
  at, businessKey, checkVersion, requireThat,
  type Actions, type Ev, type Facility, type MeterAction, type Reservation, type Store,
} from './model.ts';

// Calculate once from the cumulative Wh, rounding half up to an integer paise.
// Rounding each sample would make the bill depend on the number of reads.
export function meteredCharge(rate: number | undefined, startWh: number, latestWh: number) {
  requireThat(rate && rate > 0 && Number.isSafeInteger(rate) && Number.isSafeInteger(startWh) &&
    Number.isSafeInteger(latestWh) && startWh >= 0 && latestWh >= startWh);
  const amount = Number((BigInt(latestWh - startWh) * BigInt(rate) + 500n) / 1000n);
  requireThat(Number.isSafeInteger(amount));
  return amount;
}

function ready(view: Reservation) {
  return view.billing === 'METERED' ? view.settlement.state === 'UNPRICED' &&
    !!view.slot?.ratePaisePerKwh : view.settlement.state === 'SETTLED';
}

export function expire(store: Store, site: Facility, record: Ev) {
  const view = record.view;
  if (view.state === 'HELD' && store.now() >= Date.parse(view.holdExpiresAt)) {
    close(store, site, view, 'EXPIRED');
  }
}

export function close(store: Store, site: Facility, view: Reservation, state: 'EXPIRED' | 'CANCELLED') {
  view.state = state;
  view.version++;
  store.claims.delete(businessKey(site.scope.campus, view.slotId));
  if (view.settlement.state === 'SETTLED') site.action('reverse', view);
  site.action('release-benefit', view);
}

function snapshot(store: Store, site: Facility, record: Ev, action?: MeterAction) {
  const { view, slot } = record;
  const metered = view.billing === 'METERED';
  requireThat(['CONFIRMED', 'CHARGING', 'INTERRUPTED'].includes(view.state) && ready(view));
  if (action) {
    requireThat(store.options.control, 'UNAVAILABLE');
    store.active(site, record.vehicle.id);
    const now = store.now();
    requireThat(now >= Date.parse(slot.startsAt) && (action === 'STOP' || now < Date.parse(slot.endsAt)));
    requireThat(action === 'START' ? view.state === 'CONFIRMED' :
      action === 'RESUME' ? view.state === 'INTERRUPTED' :
        action === 'STOP' ? view.state !== 'CONFIRMED' : view.state === 'CHARGING');
  }
  const data = action
    ? store.options.control?.(site.scope, action, structuredClone(view), structuredClone(slot))
    : store.options.meter?.(site.scope, view.id);
  requireThat(data, 'UNAVAILABLE');
  const { reading, state, invoice } = data;
  if (action) requireThat(state === (action === 'STOP' ? 'COMPLETED' : action === 'INTERRUPT' ? 'INTERRUPTED' : 'CHARGING'));
  requireThat(domain.operations.getEvReservation.output.safeParse({ ...view, reading, state }).success &&
    ['CHARGING', 'INTERRUPTED', 'COMPLETED'].includes(state));
  const prior = view.reading;
  const ref = businessKey(site.scope.campus, reading.providerSessionId);
  const linked = store.providerSessions.get(ref);
  requireThat(data.reservationId === view.id && data.slotId === view.slotId && data.tariffId === slot.tariffId &&
    (!linked || linked === view.id) && reading.startWh >= 0 && reading.latestWh >= reading.startWh &&
    Number.isSafeInteger(reading.startWh) && Number.isSafeInteger(reading.latestWh) &&
    Date.parse(reading.asOf) >= Date.parse(slot.startsAt) && Date.parse(reading.asOf) <= store.now());
  const runningPaise = metered ? meteredCharge(slot.ratePaisePerKwh, reading.startWh, reading.latestWh) : undefined;
  requireThat(reading.runningPaise === undefined || reading.runningPaise === runningPaise);
  if (metered) {
    requireThat(view.slot?.ratePaisePerKwh === slot.ratePaisePerKwh &&
      (state === 'COMPLETED' ? prior : !invoice && Date.parse(reading.asOf) < Date.parse(slot.endsAt)));
    if (view.state === 'INTERRUPTED') requireThat(prior?.latestWh === reading.latestWh);
  }
  if (prior) {
    requireThat(prior.providerSessionId === reading.providerSessionId && prior.meterId === reading.meterId &&
      prior.startWh === reading.startWh && prior.latestWh <= reading.latestWh &&
      Date.parse(prior.asOf) <= Date.parse(reading.asOf));
    if (Date.parse(prior.asOf) === Date.parse(reading.asOf)) {
      requireThat(prior.latestWh === reading.latestWh);
      if (state === view.state) return;
      requireThat(state === 'COMPLETED');
    }
  }
  if (state === 'COMPLETED') {
    const payment = view.settlement;
    requireThat(invoice && identifier.safeParse(invoice.invoiceId).success && invoice.obligationId === payment.obligationId);
    if (runningPaise !== undefined) {
      requireThat(invoice.receiptId === undefined && invoice.amountPaise === runningPaise);
      site.price(view, { feePaise: runningPaise, benefitPaise: 0 });
    } else {
      requireThat(payment.state === 'SETTLED' && invoice.receiptId === payment.receiptId &&
        invoice.amountPaise === payment.feePaise);
    }
    record.invoiceId = invoice.invoiceId;
  }
  store.providerSessions.set(ref, view.id);
  view.reading = { ...reading, ...(runningPaise !== undefined && { runningPaise }) };
  view.state = state;
  view.version++;
}

export function evHandlers(store: Store) {
  function existing(ctx: Context, id: string, ...roles: string[]) {
    const site = store.site(ctx, roles, id);
    const record = site.ev.get(id);
    requireThat(record && (ctx.authority.role === 'parking' || record.vehicle.owner === ctx.authority.principal), 'NOT_FOUND');
    expire(store, site, record);
    return { site, record, view: record.view };
  }

  function available(site: Facility, id: string, version: number) {
    return store.options.slotAvailable?.(site.scope, id, version) === true;
  }

  function walkIn(site: Facility, slot: Ev['slot'], now: number) {
    return Date.parse(slot.startsAt) <= now && now < Date.parse(slot.endsAt) &&
      store.options.walkIn?.(site.scope, slot) === true;
  }

  return {
    listMobilityVehicles({ cursor }, ctx) {
      const site = store.site(ctx, ['employee']);
      const rows = site.inventory.vehicles.filter(v => v.owner === ctx.authority.principal && v.payer === 'EMPLOYEE' &&
        store.options.eligible?.(site.scope, v.id)).map(({ id, plateHint, version }) => ({ id, plateHint, version }));
      const { items, ...next } = store.page(ctx, rows, cursor);
      return { vehicles: items, ...next };
    },
    listEvSlots({ cursor, from }, ctx) {
      const site = store.site(ctx, ['employee', 'parking']);
      for (const record of site.ev.values()) expire(store, site, record);
      const now = store.now();
      const rows = site.inventory.evSlots.filter(slot =>
        (Date.parse(slot.startsAt) >= Math.max(now, Date.parse(from)) ||
          (Date.parse(from) <= now && walkIn(site, slot, now))) && available(site, slot.id, slot.version) &&
        !store.claims.has(businessKey(ctx.campus, slot.id)))
        .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
      const { items, ...next } = store.page(ctx, rows, cursor);
      return { slots: items, asOf: at(store.now()), ...next };
    },
    reserveEvSlot({ vehicleId, slotId, expectedVersion, billing = 'PREPAID' }, ctx) {
      const site = store.site(ctx, ['employee']);
      const vehicle = store.active(site, vehicleId);
      requireThat(vehicle.owner === ctx.authority.principal && vehicle.payer === 'EMPLOYEE', 'FORBIDDEN');
      const slot = site.inventory.evSlots.find(s => s.id === slotId);
      requireThat(slot, 'NOT_FOUND');
      checkVersion(slot, expectedVersion);
      if (billing === 'METERED') requireThat(slot.ratePaisePerKwh && Number.isSafeInteger(slot.ratePaisePerKwh) &&
        slot.ratePaisePerKwh > 0 && !slot.benefitPaise, 'UNAVAILABLE');
      const now = store.now();
      const active = walkIn(site, slot, now);
      requireThat(active || Date.parse(slot.startsAt) > now, 'EXPIRED');
      requireThat(available(site, slotId, expectedVersion), 'UNAVAILABLE');
      const index = businessKey(ctx.campus, slotId);
      let concurrent = 0;
      for (const other of site.ev.values()) {
        expire(store, site, other);
        if (!['CANCELLED', 'EXPIRED'].includes(other.view.state) &&
          Date.parse(other.slot.startsAt) < Date.parse(slot.endsAt) && Date.parse(other.slot.endsAt) > Date.parse(slot.startsAt)) {
          requireThat(other.vehicle.id !== vehicleId);
          concurrent++;
        }
      }
      requireThat(concurrent < site.inventory.evQuota && !store.claims.has(index));
      const view: Reservation = {
        id: randomUUID(), slotId, vehicleId, billing, slot: structuredClone(slot), state: 'HELD', version: 1,
        settlement: store.obligation(),
        holdExpiresAt: at(Math.min(now + 300000, Date.parse(active ? slot.endsAt : slot.startsAt))),
      };
      if (billing === 'PREPAID') site.price(view, slot);
      const record = { view, slot, vehicle };
      site.ev.set(view.id, record);
      store.claims.set(index, record);
      site.remember(ctx, view);
      return structuredClone(view);
    },
    listEvReservations({ cursor }, ctx) {
      const site = store.site(ctx, ['employee', 'parking']);
      const rows: Reservation[] = [];
      for (const record of site.ev.values()) {
        if (ctx.authority.role !== 'parking' && record.vehicle.owner !== ctx.authority.principal) continue;
        expire(store, site, record);
        rows.push(structuredClone(record.view));
      }
      const closed = (row: Reservation) => Number(['EXPIRED', 'CANCELLED'].includes(row.state) ||
        (row.state === 'COMPLETED' && row.settlement.state !== 'PENDING'));
      rows.reverse().sort((a, b) => closed(a) - closed(b));
      const { items, ...next } = store.page(ctx, rows, cursor);
      return { reservations: items, ...next };
    },
    getEvReservation({ id }, ctx) {
      return structuredClone(existing(ctx, id, 'employee', 'parking').view);
    },
    confirmEvReservation({ id, expectedVersion }, ctx) {
      const { site, record, view } = existing(ctx, id, 'employee');
      requireThat(view.state !== 'EXPIRED', 'EXPIRED');
      checkVersion(view, expectedVersion);
      store.active(site, record.vehicle.id);
      requireThat(view.state === 'HELD' && ready(view) &&
        store.claims.get(businessKey(ctx.campus, view.slotId)) === record);
      requireThat(available(site, view.slotId, record.slot.version), 'UNAVAILABLE');
      expire(store, site, record);
      requireThat(view.state === 'HELD', 'EXPIRED');
      view.state = 'CONFIRMED';
      view.version++;
      site.remember(ctx, view);
      return structuredClone(view);
    },
    cancelEvReservation({ id, expectedVersion }, ctx) {
      const { site, view, record } = existing(ctx, id, 'employee');
      checkVersion(view, expectedVersion);
      requireThat(view.state === 'HELD' || (view.state === 'CONFIRMED' && store.now() < Date.parse(record.slot.startsAt)));
      close(store, site, view, 'CANCELLED');
      site.remember(ctx, view);
      return structuredClone(view);
    },
    reconcileEvSession({ id, expectedVersion, action }, ctx) {
      const { site, view, record } = existing(ctx, id, ...(action ? ['employee', 'parking'] : ['parking']));
      checkVersion(view, expectedVersion);
      snapshot(store, site, record, action);
      site.remember(ctx, view);
      return structuredClone(view);
    },
  } satisfies Partial<Actions>;
}
