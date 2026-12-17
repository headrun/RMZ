import { isDeepStrictEqual } from 'node:util';
import type { Authority } from '@rmz/contracts/core';
import { requireThat, type Packet, type Value } from './adapter.ts';

type Slot = Value<'ev', 'availability'>['slots'][number];
type Reservation = Value<'ev', 'reservation'>;
type Statement = Value<'ev', 'settlement'>;
type Record = { principal: string; state: Reservation };
type Capacity = { slot: Slot; holder?: Record };

export type EvFixture = { slots: Slot[]; holdMs: number; settlements: Statement[] };
export type CampusCapacity = Map<string, Capacity>;

// Capacity belongs to the physical campus. Reservation details remain in one account scope.
export function evStore(seed: EvFixture, capacity: CampusCapacity) {
  const reservations = new Map<string, Record>();
  const slots = new Map<string, Capacity>();
  const sessions = new Map<string, string>();
  requireThat(Number.isSafeInteger(seed.holdMs) && seed.holdMs > 0, 'INVALID_INPUT');
  for (const slot of seed.slots) {
    const previous = capacity.get(slot.slotId);
    requireThat(!slots.has(slot.slotId) && Date.parse(slot.startsAt) < Date.parse(slot.endsAt) &&
      (previous ? isDeepStrictEqual(previous.slot, slot) : ![...capacity.values()].some(({ slot: other }) =>
        other.chargerId === slot.chargerId && Date.parse(other.startsAt) < Date.parse(slot.endsAt) &&
        Date.parse(other.endsAt) > Date.parse(slot.startsAt))), 'INVALID_INPUT');
    const shared = previous ?? { slot };
    slots.set(slot.slotId, shared);
    capacity.set(slot.slotId, shared);
  }

  function finish(record: Record, state: 'EXPIRED' | 'CANCELLED') {
    const { reservationId, version, slotId, chargerId } = record.state;
    const item = slots.get(slotId)!;
    requireThat(item.holder === record);
    delete item.holder;
    item.slot.version++;
    record.state = { slotId, reservationId, chargerId, state, version: version + 1 };
    return record.state;
  }

  return (packet: Packet, actor: Authority, now: number) => {
    for (const { holder } of slots.values()) {
      if (holder?.state.state === 'HELD' && Date.parse(holder.state.expiresAt) <= now) finish(holder, 'EXPIRED');
    }
    function get(id: string) {
      const record = reservations.get(id);
      requireThat(record, 'NOT_FOUND');
      requireThat(actor.role !== 'employee' || actor.principal === record.principal, 'FORBIDDEN');
      return record;
    }
    switch (packet.action) {
      case 'ev.availability': {
        const from = Date.parse(packet.input.from);
        const until = Date.parse(packet.input.until);
        requireThat(from < until, 'INVALID_INPUT');
        return { asOf: new Date(now).toISOString(), slots: [...slots.values()]
          .filter(({ slot }) => Date.parse(slot.startsAt) >= from && Date.parse(slot.startsAt) < until)
          .map(({ slot, holder }) => ({ ...slot, available: !holder && slot.available && now < Date.parse(slot.startsAt) })) };
      }
      case 'ev.reserve': {
        const { slotId, reservationId, expectedVersion } = packet.input;
        const capacity = slots.get(slotId);
        requireThat(capacity?.slot.available && !capacity.holder && !reservations.has(reservationId));
        const slot = capacity.slot;
        requireThat(slot.version === expectedVersion, 'VERSION_CONFLICT');
        const deadline = Math.min(now + seed.holdMs, Date.parse(slot.startsAt));
        requireThat(deadline > now, 'EXPIRED');
        const record: Record = { principal: actor.principal, state: {
          reservationId, slotId, chargerId: slot.chargerId, version: 1, state: 'HELD',
          expiresAt: new Date(deadline).toISOString(),
        } };
        capacity.holder = record;
        slot.version++;
        reservations.set(reservationId, record);
        return record.state;
      }
      case 'ev.reservation': return get(packet.input.reservationId).state;
      case 'ev.cancel':
      case 'ev.confirm': {
        const record = get(packet.input.reservationId);
        const { state, reservationId, slotId, chargerId, version } = record.state;
        requireThat(state !== 'EXPIRED', 'EXPIRED');
        requireThat(version === packet.input.expectedVersion, 'VERSION_CONFLICT');
        requireThat(state === 'HELD' || state === 'CONFIRMED');
        if (packet.action === 'ev.cancel') return finish(record, 'CANCELLED');
        requireThat(state === 'HELD');
        record.state = { reservationId, slotId, chargerId, version: version + 1,
          state: 'CONFIRMED', obligationId: packet.input.obligationId };
        return record.state;
      }
      case 'ev.reading': {
        const { eventId, snapshot: next } = packet.input;
        const record = get(next.reservationId);
        const prev = record.state;
        const slot = slots.get(prev.slotId)!.slot;
        const session = sessions.get(next.providerSessionId);
        if (!('obligationId' in prev) || prev.state === 'COMPLETED' ||
          next.obligationId !== prev.obligationId || next.chargerId !== prev.chargerId || next.slotId !== prev.slotId ||
          next.version !== prev.version + 1 || next.tariffId !== slot.tariffId || next.latestWh < next.startWh ||
          Date.parse(next.asOf) < Date.parse(slot.startsAt) || Date.parse(next.asOf) > now ||
          (session && session !== next.reservationId) ||
          ('meterId' in prev && (next.meterId !== prev.meterId || next.startWh !== prev.startWh ||
            next.latestWh < prev.latestWh || next.providerSessionId !== prev.providerSessionId ||
            Date.parse(next.asOf) <= Date.parse(prev.asOf)))) return { eventId, result: 'REVIEW' };
        record.state = next;
        sessions.set(next.providerSessionId, next.reservationId);
        return { eventId, result: 'APPLIED' };
      }
      case 'ev.settlement': {
        const { invoiceId, providerSessionId } = packet.input;
        const reservation = get(sessions.get(providerSessionId) ?? '').state;
        const statement = seed.settlements.find(s => s.invoiceId === invoiceId && s.providerSessionId === providerSessionId);
        requireThat(statement && reservation.state === 'COMPLETED' && reservation.invoiceId === invoiceId &&
          statement.obligationId === reservation.obligationId, 'NOT_FOUND');
        if (statement.amountPaise !== reservation.amountPaise) {
          return { ...statement, state: 'DISPUTED' };
        }
        return statement;
      }
    }
  };
}
