import type { Output } from '@rmz/contracts';
import { canFundEv, type Employee } from '@rmz/employee-journeys';
import { campusTheme, SpecularButton } from '@rmz/mobile-design-system';
import { CarFront, CreditCard, Receipt } from 'lucide-react-native';
import { useCallback } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { price, Read, useExpired } from '../commerce/shared';
import { Checkout } from '../finance';
import { Body, Heading, Note, Stack } from '../ui';
import { Detail, Link, Row, Status, useService, words } from './controls';
import type { OpenDirections } from './visitors';

const { colors, spacing, type } = campusTheme;
export type ParkingSession = Output<'getParkingSession'>;
export type Reservation = Output<'getEvReservation'>;
export type Vehicle = Output<'listMobilityVehicles'>['vehicles'][number];
type Bill = ParkingSession['settlement'];
export type Payment = {
  sourceType: 'EV' | 'PARKING'; sourceId: string; obligationId: string; billing?: Reservation['billing'];
};
export type TravelActions = { open?: OpenDirections; checkout: (payment: Payment) => void };

// Only look up vehicles named on this page of the employee's own records.
// Do not retain this mapping across refreshes, screens or grants.
export async function vehicleHints(employee: Employee, rows: { vehicleId?: string }[]) {
  const wanted = new Set(rows.flatMap(row => row.vehicleId ? [row.vehicleId] : []));
  const hints = new Map<string, string>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  while (wanted.size && !employee.signal.aborted) {
    const result = await employee.mobility.ev.vehicles({ cursor });
    for (const vehicle of result.vehicles) {
      if (wanted.delete(vehicle.id)) hints.set(vehicle.id, vehicle.plateHint);
    }
    cursor = result.nextCursor;
    if (!cursor || seen.has(cursor)) break;
    seen.add(cursor);
  }
  return hints;
}

export function VehicleInfo({ vehicleId, hints }: { vehicleId?: string; hints: Map<string, string> }) {
  return vehicleId ? <Detail icon={CarFront} label="Vehicle" value={hints.get(vehicleId) ?? 'Details unavailable'} /> : null;
}

function payableParking(bill: Bill) {
  return bill.state === 'REQUESTED' || bill.state === 'UNPAID';
}

function Fees({ receipt }: { receipt: Exclude<Bill, { state: 'UNPRICED' }> }) {
  return (
    <>
      <View style={styles.line}><Body>Fee</Body><Body>{price(receipt.feePaise)}</Body></View>
      {receipt.benefitPaise > 0 && (
        <View style={styles.line}><Body>Benefit</Body><Body>−{price(receipt.benefitPaise)}</Body></View>
      )}
    </>
  );
}

export function Settlement({ source, checkout, open }: TravelActions & { source: ParkingSession | Reservation }) {
  const { busy } = useService();
  const ev = 'slotId' in source;
  const expired = useExpired(ev && source.state === 'HELD' ? source.holdExpiresAt : undefined);
  const { settlement: receipt, id: sourceId } = source;
  const { obligationId } = receipt;
  const billing = ev ? source.billing ?? 'PREPAID' : undefined;
  const metered = billing === 'METERED';
  const sourceType = ev ? 'EV' : 'PARKING';
  const payable = ev ? canFundEv(source, expired) : payableParking(receipt);
  if (metered && receipt.state === 'UNPRICED') {
    return source.state === 'COMPLETED'
      ? <Note>Waiting for a verified final charge. Refresh reservations before paying.</Note>
      : <Detail icon={CreditCard} label="Payment" value="After the final meter reading" />;
  }
  if (receipt.state === 'UNPRICED') return <Detail icon={CreditCard} label="Fee" value="Pending" />;
  if (metered && receipt.state === 'PENDING' && !payable) {
    return <Note>Waiting for a verified final charge. Refresh reservations before paying.</Note>;
  }
  const history = open && <Link label="Payment details" icon={Receipt}
    onPress={() => open('payments', sourceType + '/' + obligationId)} />;
  if (receipt.state !== 'SETTLED') return (
    <View style={styles.bill}>
      {payable && (metered || receipt.benefitPaise > 0) && <Fees receipt={receipt} />}
      <Detail icon={CreditCard} label={payable ? 'Amount due' : 'Payment · ' + words(receipt.state)}
        value={price(receipt.cashPaise)} />
      {payable ? (
        <SpecularButton label={ev ? 'Review charging payment' : 'Review parking payment'} disabled={busy}
          onPress={() => checkout({ sourceType, sourceId, obligationId, billing })} />
      ) : (
        <>
          {receipt.state === 'PENDING' && <Note>Waiting for settlement. No further payment is needed while this is pending.</Note>}
          {(receipt.state === 'ESCALATED' || receipt.state === 'REVIEW') &&
            <Note>Finance is checking this payment. Keep the original reference for support.</Note>}
          {history}
        </>
      )}
    </View>
  );
  return (
    <View style={styles.bill}>
      <Row><Receipt aria-hidden size={23} color={colors.ink} strokeWidth={1.75} /><Heading>Receipt</Heading></Row>
      <Fees receipt={receipt} />
      <View style={[styles.line, styles.total]}><Status>Total paid</Status><Heading>{price(receipt.cashPaise)}</Heading></View>
      <Text selectable style={styles.reference}>{receipt.receiptId}</Text>
      {history}
    </View>
  );
}

type PaymentProps = { payment: Payment; done: () => void; open?: OpenDirections };

function CurrentCheckout({ payment, source, done, open }: PaymentProps & { source: ParkingSession | Reservation }) {
  const { employee } = useService();
  const expired = useExpired(source.state === 'HELD' ? source.holdExpiresAt : undefined);
  const bill = source.settlement;
  const eligible = 'payer' in source
    ? payment.sourceType === 'PARKING' && source.payer === 'EMPLOYEE' && payableParking(bill)
    : payment.sourceType === 'EV' && (source.billing ?? 'PREPAID') === payment.billing && canFundEv(source, expired);
  if (!eligible || bill.state === 'UNPRICED' || source.id !== payment.sourceId || bill.obligationId !== payment.obligationId) {
    return <Stack>
      <Note>The payment status has changed. Check the latest details before continuing.</Note>
      <SpecularButton label="View current status" onPress={done} />
    </Stack>;
  }
  return <Checkout employee={employee} sourceId={payment.sourceId} sourceType={payment.sourceType}
    obligationId={payment.obligationId} grossPaise={bill.feePaise} onDone={done}
    onHelp={open && (() => open('help'))} />;
}

export function TravelCheckout({ payment, done, open }: PaymentProps) {
  const { employee } = useService();
  const read = useCallback(() => payment.sourceType === 'EV'
    ? employee.mobility.ev.reservation(payment.sourceId) : employee.mobility.parking(payment.sourceId), [employee, payment]);
  return (
    <Read<ParkingSession | Reservation> employee={employee} read={read}>
      {source => <CurrentCheckout payment={payment} source={source} done={done} open={open} />}
    </Read>
  );
}

const styles = StyleSheet.create({
  bill: { gap: spacing.sm, paddingVertical: spacing.md },
  line: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: spacing.sm },
  total: { borderTopWidth: 1, borderColor: colors.rule, paddingTop: spacing.md },
  reference: { ...type.detail, color: colors.muted },
});
