import { Text, View } from 'react-native';
import type { Output } from '@rmz/contracts';
import { Notice, ui } from './surface';

export type Ticket = Output<'getParkingSession'>;
const currency = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
export const amount = (paise: number) => currency.format(paise / 100);

const funding = {
  UNPRICED: 'Awaiting the automatic fee',
  SETTLED: 'Payment confirmed',
  PENDING: 'Payment pending. Do not collect again.',
  UNPAID: 'Payment failed. Await the authorised recovery request.',
  REQUESTED: 'Payment requested from payer',
  ESCALATED: 'Outstanding balance sent to Finance',
  REVERSED: 'Payment reversed. Refer to Finance.',
  REVIEW: 'Finance review in progress',
} as const;

export function Settlement({ value }: { value: Ticket['settlement'] }) {
  return (
    <View style={ui.strip}>
      <Text style={ui.text}>{funding[value.state]}</Text>
      <Notice>Obligation {value.obligationId}</Notice>
      {value.state !== 'UNPRICED' && (
        <>
          <Text style={ui.text}>Fee {amount(value.feePaise)}</Text>
          <Notice>Benefits {amount(value.benefitPaise)} · Payer {amount(value.cashPaise)}</Notice>
        </>
      )}
      {value.state === 'SETTLED' && <Text style={ui.text}>Receipt {value.receiptId}</Text>}
    </View>
  );
}
