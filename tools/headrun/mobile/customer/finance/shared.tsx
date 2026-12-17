import type { Input, Output } from '@rmz/contracts';
import type { Employee } from '@rmz/employee-journeys';
import { useCallback, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Text, View } from 'react-native';
import { Ledger, styles } from '../commerce/presentation';
import { format, price, Read, when } from '../commerce/shared';
import { Body, Note } from '../ui';

export type Payer = Input<'createPaymentIntent'>['sourceType'];
export type Source = Pick<Input<'createPaymentIntent'>, 'sourceType' | 'sourceId'>;
export type Intent = Output<'getPaymentIntent'>;
export type Item = Output<'listMyPaymentActivity'>['items'][number];
export type Method = Input<'startPaymentAttempt'>['method'];
export type Voucher = Output<'getPaymentBenefits'>['vouchers'][number];
export type Refund = Output<'getRefund'>;

export const names = {
  FOOD: 'Food order', BOOKING: 'Booking', EVENT: 'Event registration', EV: 'EV charging', PARKING: 'Parking',
};
export const methods = {
  UPI: 'UPI', CARD: 'Credit or debit card', MEAL_CARD: 'Meal card', FASTAG: 'FASTag', HOST_BILLING: 'Host billing',
};

export function Evaluation() {
  return <Note>Shared Headrun evaluation · Simulated payments and rewards. No real money moves.</Note>;
}

// Never carry a selected method, an open receipt or an unresolved action into
// another employee generation, including a replacement with the same principal.
export function Scoped({ employee, children }: { employee: Employee; children: ReactNode }) {
  const [session, reset] = useState({ employee, generation: 0 });
  const { signal } = employee;
  const locked = useSyncExternalStore(notify => {
    signal.addEventListener('abort', notify);
    return () => signal.removeEventListener('abort', notify);
  }, () => signal.aborted, () => true);
  if (session.employee !== employee) {
    reset({ employee, generation: session.generation + 1 });
    return null;
  }
  return locked ? null : <View key={session.generation}>{children}</View>;
}

export function statusLabel(intent: Intent) {
  const attempt = intent.latestAttempt;
  if ((intent.status === 'EXPIRED' || intent.status === 'REJECTED') &&
    (attempt?.status === 'PENDING' || attempt?.status === 'RESERVED')) return 'Checking payment';
  if (intent.status === 'OPEN' && attempt) {
    if (attempt.status === 'DECLINED') return methods[attempt.method] + ' declined';
    if (attempt.status === 'FAILED') return methods[attempt.method] + ' failed';
    return 'Checking payment';
  }
  return {
    OPEN: 'Awaiting payment', PENDING: 'Checking payment', REVIEW: 'Payment under review',
    CONFIRMED: 'Payment confirmed', COMMITTED: 'Payment complete', REVERSED: 'Reversed',
    PARTIALLY_REVERSED: 'Partly reversed', REVERSING: 'Reversal in progress',
    REJECTED: 'Payment rejected', EXPIRED: 'Payment expired',
  }[intent.status];
}

export function Breakdown({ item }: { item: Intent }) {
  const paid = item.status === 'COMMITTED' || item.status === 'CONFIRMED';
  const due = item.status === 'OPEN' && (!item.latestAttempt || ['FAILED', 'DECLINED'].includes(item.latestAttempt.status));
  return (
    <View>
      <Ledger title={names[item.sourceType]} value={price(item.grossPaise)} />
      {item.discountPaise > 0 && <Ledger title="Discount" value={'−' + price(item.discountPaise)} />}
      {item.benefitPaise > 0 && <Ledger title="Benefits" value={'−' + price(item.benefitPaise)} />}
      <Ledger strong title={paid ? 'Total paid' : due ? 'Total due' : 'Payment amount'} value={price(item.cashDuePaise)} />
      {item.latestAttempt && <Ledger title="Method" value={methods[item.latestAttempt.method]} />}
    </View>
  );
}

export function Identifier({ label, id }: { label: string; id: string }) {
  return (
    <View style={styles.group}>
      <Note>{label}</Note>
      <Text selectable style={styles.id}>{id}</Text>
    </View>
  );
}

const reasons = {
  EXPIRED: 'The hold expired before the payment could be applied.',
  CANCELLED: 'The original request was cancelled.',
  REJECTED: 'The original request was rejected.',
  ADJUSTMENT: 'The original payment was adjusted.',
};

export function refundStatus(item: Refund) {
  if (item.status === 'REVERSED') return item.cashPaise > 0 ? price(item.cashPaise) + ' refunded' : 'Reversal complete';
  return item.status === 'REVIEW' ? 'Refund under review' : 'Refund pending';
}

// A status read is not a provider event. Never substitute its time, a hold
// deadline or the posting of a rewards entry for a capture or refund time.
export function RefundEvent({ refund }: { refund: Refund }) {
  return (
    <View style={styles.group}>
      {refund.reason && <Body>{reasons[refund.reason]}</Body>}
      {refund.status === 'REVERSED' && refund.refundedAt && (
        <Ledger title={refund.cashPaise ? 'Refund completed' : 'Reversal completed'} value={when(refund.refundedAt)} />
      )}
    </View>
  );
}

export function PaymentEvents({ employee, intent }: { employee: Employee; intent: Intent }) {
  const { sourceType, obligationId, capturedAt, status } = intent;
  const read = useCallback(() => employee.checkout.history({ obligationId, limit: 100 }, sourceType),
    [employee, sourceType, obligationId]);
  const reversed = ['REVERSING', 'PARTIALLY_REVERSED', 'REVERSED'].includes(status);
  if (!capturedAt && !reversed) return null;
  return (
    <View style={styles.group}>
      {capturedAt && <Ledger title="Payment received" value={when(capturedAt)} />}
      {reversed && (
        <Read employee={employee} read={read}>
          {page => page.items.map(item => item.kind === 'REFUND' && (
            <View key={item.refund.refundId} style={styles.group}>
              <Body>{refundStatus(item.refund)}</Body>
              <RefundEvent refund={item.refund} />
              <Identifier label="Refund reference" id={item.refund.refundId} />
            </View>
          ))}
        </Read>
      )}
    </View>
  );
}

// Financial activity and hold expiry have different clocks. Use only explicit
// owner states here. Closed bookings do not expose an expiry timestamp.
export function HoldStatus({ employee, intent }: { employee: Employee; intent: Intent }) {
  const { sourceType, sourceId } = intent;
  const read = useCallback(async () => {
    if (sourceType === 'BOOKING') {
      const record = await employee.bookings.booking(sourceId);
      return { name: record.label, state: record.state, until: record.state === 'HELD' ? record.expiresAt : undefined };
    }
    if (sourceType === 'EVENT') {
      const record = await employee.community.events.registration(sourceId);
      return { name: names.EVENT, state: record.state, until: record.holdUntil };
    }
    const record = await employee.mobility.ev.reservation(sourceId);
    return { name: names.EV, state: record.state, until: record.holdExpiresAt };
  }, [employee, sourceId, sourceType]);
  if (sourceType !== 'BOOKING' && sourceType !== 'EVENT' && sourceType !== 'EV') return null;
  return (
    <Read employee={employee} read={read}>
      {({ name, state, until }) => (
        <View style={styles.group}>
          <Body>{name} · {state === 'EXPIRED' ? 'Hold expired' : format(state)}</Body>
          {until && (state === 'EXPIRED' || state === 'HELD') && <Note>Hold deadline · {when(until)}</Note>}
        </View>
      )}
    </Read>
  );
}
