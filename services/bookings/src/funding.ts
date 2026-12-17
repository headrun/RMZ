import { createHash, randomUUID } from 'node:crypto';
import type { Input, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/bookings';
import { envelope, version } from '@rmz/contracts/core';
import { domain as payments } from '@rmz/contracts/payments-and-finance';
import { ServiceError, type DurableContext } from '@rmz/service-runtime';
import { key, type Reservation, type Tower } from './inventory.ts';

export type FundingRef = Tower & { principal: string; sourceType: 'BOOKING'; sourceId: string };
export type Lookup = (ref: FundingRef) => Output<'getPaymentIntent'> | undefined;
type Decision = Input<'recordFundingDecision'>;
type Closed = Output<'cancelBooking'>['recovery'];
type LocalDecision = Extract<Decision['decision'], 'CANCELLED' | 'REJECTED' | 'EXPIRED'>;
type Work = { ref: FundingRef; decision: LocalDecision; input?: Decision };
export type Notice = {
  type: 'funding.confirmed' | 'funding.reversed';
  data: unknown;
  eventId?: string;
  correlationId?: string;
};

function reference(r: Reservation): FundingRef {
  const { tenant, campus, resource } = r.slot.allocation;
  return { tenant, campus, resource, principal: r.principal, sourceType: 'BOOKING', sourceId: r.value.bookingId };
}

function workKey(ref: FundingRef, decision: LocalDecision) {
  return JSON.stringify([ref.tenant, ref.campus, ref.sourceId, decision]);
}

export function settlement(lookup?: Lookup, state?: DurableContext) {
  const obligations = state?.map<string, string>('bookingObligations') ?? new Map<string, string>();
  const pending = state?.map<string, Work>('bookingDecisions') ?? new Map<string, Work>();
  const events: { tower: string; event: ReturnType<typeof envelope.parse> }[] = [];

  // Unresolved work stays indexed by the original booking, even if no payment ID is known yet.
  function queue(r: Reservation, decision: LocalDecision) {
    const ref = reference(r);
    const business = workKey(ref, decision);
    const input = r.obligationId && r.paymentVersion !== undefined ? {
      id: r.obligationId, expectedVersion: r.paymentVersion, decision,
      decisionId: createHash('sha256').update(business).digest('hex'),
    } : undefined;
    pending.set(business, { ref, decision, input });
  }

  function verify(r: Reservation, obligationId?: string) {
    let record;
    try {
      // The trusted adapter must scope its source lookup to this member and tower.
      record = lookup?.(reference(r));
    } catch {
      throw new ServiceError('UNAVAILABLE');
    }
    const checked = payments.operations.getPaymentIntent.output.safeParse(record);
    if (!checked.success) throw new ServiceError('UNAVAILABLE');
    const intent = checked.data;
    const { sourceId, grossPaise, benefitPaise, discountPaise, cashDuePaise } = intent;
    const k = key(r.slot.allocation, intent.obligationId);
    if (intent.sourceType !== 'BOOKING' || sourceId !== r.value.bookingId
      || (obligationId && intent.obligationId !== obligationId)
      || (r.obligationId && intent.obligationId !== r.obligationId)
      || (obligations.has(k) && obligations.get(k) !== sourceId)
      || grossPaise !== r.slot.allocation.slot.pricePaise || grossPaise !== benefitPaise + discountPaise + cashDuePaise
      || (['CONFIRMED','COMMITTED'].includes(intent.status) && !intent.receiptId)) throw new ServiceError('CONFLICT');
    if (r.paymentVersion !== undefined && intent.version < r.paymentVersion) throw new ServiceError('VERSION_CONFLICT');
    r.paymentVersion = intent.version;
    r.obligationId = intent.obligationId;
    obligations.set(k, sourceId);
    return intent;
  }

  function close(r: Reservation, state: 'EXPIRED' | 'CANCELLED' | 'RELEASED', recovery: Closed = 'PENDING',
    reason?: Reservation['reason']) {
    const old = r.value;
    if (old.owner !== 'PLATFORM' || (old.state !== 'HELD' && old.state !== 'CONFIRMED')) return;
    const { bookingId, slotId, resourceId, label, kind, startsAt, endsAt, pricePaise } = old;
    r.value = {
      bookingId, slotId, resourceId, label, kind, startsAt, endsAt, pricePaise,
      owner: 'PLATFORM', state, recovery, version: old.version + 1,
    };
    r.reason = reason ?? (state === 'EXPIRED' ? 'TIMEOUT' : state === 'CANCELLED' ? 'CANCELLED' : 'LOST_INVENTORY');
    r.slot.claims.delete(bookingId);
    if (recovery === 'PENDING') queue(r, state === 'RELEASED' ? 'REJECTED' : state);
  }

  function recover(r: Reservation, intent: Output<'getPaymentIntent'>) {
    const old = r.value;
    if (!('recovery' in old) || old.recovery === 'REVERSED') return;
    const decision = old.state === 'RELEASED' ? 'REJECTED' : old.state;
    const business = workKey(reference(r), decision);
    let recovery: Closed = 'PENDING';
    switch (intent.status) {
      case 'REVERSED':
        recovery = 'REVERSED';
        break;
      case 'PARTIALLY_REVERSED':
      case 'REVIEW':
        recovery = 'UNDER_REVIEW';
        break;
      case 'REJECTED':
      case 'EXPIRED':
        recovery = 'NONE_DUE';
        break;
      case 'REVERSING':
        break;
      default:
        queue(r, decision);
    }
    if (recovery !== 'PENDING' || intent.status === 'REVERSING') pending.delete(business);
    if (old.recovery !== recovery) r.value = { ...old, recovery, version: old.version + 1 };
  }

  function commit(r: Reservation, intent: Output<'getPaymentIntent'>, now: number, trace: string, cause: string) {
    if (r.value.owner !== 'PLATFORM' || r.value.state !== 'HELD') throw new ServiceError('CONFLICT');
    const { bookingId, version: revision, slotId, resourceId, label, kind, startsAt, endsAt, pricePaise } = r.value;
    const data = domain.emits['booking.confirmed'].parse({ bookingId, obligationId: intent.obligationId });
    const event = envelope.parse({
      specversion: '1.0', id: randomUUID(), source: '/services/' + domain.name, type: 'booking.confirmed', subject: bookingId,
      time: new Date(now).toISOString(), datacontenttype: 'application/json',
      tenantid: r.slot.allocation.tenant, campusid: r.slot.allocation.campus, entityversion: revision + 1,
      correlationid: trace, causationid: cause, schemaversion: version, data,
    });
    r.value = {
      ...data, slotId, resourceId, label, kind, startsAt, endsAt, pricePaise,
      state: 'CONFIRMED', owner: 'PLATFORM', version: revision + 1,
    };
    if (state) state.publish(event, bookingId);
    else events.push({ tower: r.slot.allocation.resource, event });
  }

  return {
    close, verify, recover, commit,
    outbox: (scope: Tower) => structuredClone(events.filter(({ tower, event }) =>
      event.tenantid === scope.tenant && event.campusid === scope.campus && tower === scope.resource
    ).map(item => item.event)),
    pendingDecisions: (scope: Tower) => structuredClone([...pending.values()].filter(({ ref }) =>
      ref.tenant === scope.tenant && ref.campus === scope.campus && ref.resource === scope.resource
    )),
  };
}
