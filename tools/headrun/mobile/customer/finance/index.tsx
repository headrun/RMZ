import type { Employee } from '@rmz/employee-journeys';
import { SpecularButton } from '@rmz/mobile-design-system';
import { CircleHelp, ReceiptText, Undo2 } from 'lucide-react-native';
import { useCallback, useState } from 'react';
import { View } from 'react-native';
import {
  Entry, Ledger, Link, NavigationContext, Status, Step, type Navigation,
} from '../commerce/presentation';
import { Pages, price, Read, when } from '../commerce/shared';
import { Body, Heading, Note, Stack } from '../ui';
import type { Open } from '../widgets';
import { Benefits } from './benefits';
import { Payment } from './checkout';
import {
  Evaluation, HoldStatus, Identifier, methods, names, RefundEvent, refundStatus, Scoped, statusLabel, type Item, type Payer,
} from './shared';

export { Checkout } from './checkout';

type Props = {
  open: Open;
  panel: 'payments' | 'benefits';
  recordId?: string;
  employee: Employee;
  close: () => void;
  onPage: Navigation;
};
type RecordLink = { sourceType: Payer; obligationId: string; refundId?: string };
type Select = (detail: RecordLink) => void;

// EV and parking share the same verified facility grant. Reading it twice
// would duplicate their payments and, in particular, their refund entries.
const groups = [
  ['FOOD', 'Food'], ['BOOKING', 'Bookings'], ['EVENT', 'Events'], ['PARKING', 'Parking & EV'],
] as const;

function target(recordId?: string): RecordLink | undefined {
  if (!recordId) return;
  const [sourceType, obligationId, ...extra] = recordId.split('/');
  if (extra.length || !obligationId || !Object.hasOwn(names, sourceType)) return;
  return { sourceType: sourceType as Payer, obligationId };
}

export default function Finance({ employee, panel, recordId, open, close, onPage }: Props) {
  return (
    <Scoped employee={employee}>
      <NavigationContext.Provider value={onPage}>
        {panel === 'benefits' ? <Benefits employee={employee} open={open} /> : (
          <Payments key={recordId} employee={employee} recordId={recordId} open={open} close={close} />
        )}
      </NavigationContext.Provider>
    </Scoped>
  );
}

function Payments({ employee, recordId, open, close }: Pick<Props, 'employee' | 'recordId' | 'open' | 'close'>) {
  const [stack, setStack] = useState<RecordLink[]>(() => {
    const initial = target(recordId);
    return initial ? [initial] : [];
  });
  const [revision, refresh] = useState(0);
  function select(item: RecordLink) { setStack([...stack, item]); }
  function back() {
    if (recordId && stack.length === 1) close();
    else setStack(stack.slice(0, -1));
  }
  const current = stack.at(-1);
  if (current) {
    const { sourceType, obligationId, refundId } = current;
    return (
      <Stack>
        <Step title={refundId ? 'Refund' : 'Payment'} back={back} />
        {refundId ? <RefundDetail employee={employee} payer={sourceType} obligationId={obligationId}
          refundId={refundId} select={select} open={open} /> :
          <Payment employee={employee} sourceType={sourceType} obligationId={obligationId} />}
        <Link label="Get help" icon={CircleHelp} press={() => open('help')} />
        <Link label={stack.length > 1 ? 'Back to refund' : recordId ? 'Done' : 'Back to payments'} press={back} />
      </Stack>
    );
  }
  return (
    <Stack>
      <Evaluation />
      {recordId && <Body>That payment link is unavailable. Choose a payment below.</Body>}
      <Note>Open a payment to check its latest status. If a reply was interrupted, check Activity for the original request.</Note>
      <Link label="Refresh payments" press={() => refresh(n => n + 1)} />
      {groups.map(([payer, title]) => (
        <View key={payer + revision}>
          <Heading>{title}</Heading>
          <Group employee={employee} payer={payer} select={select} />
        </View>
      ))}
      <Link label="Benefits & rewards" press={() => open('benefits')} />
    </Stack>
  );
}

function Group({ employee, payer, select }: { employee: Employee; payer: Payer; select: Select }) {
  const load = useCallback((page: { cursor?: string }) => employee.checkout.history({ ...page, limit: 5 }, payer),
    [employee, payer]);
  function row(item: Item) {
    if (item.kind === 'REFUND') {
      const { refundId, obligationId } = item.refund;
      return (
        <Entry key={refundId} icon={Undo2} title={refundStatus(item.refund)}
          detail={'Refund · ' + refundId.slice(-8)}
          press={() => select({ sourceType: payer, refundId, obligationId })} />
      );
    }
    const { sourceType, obligationId, cashDuePaise } = item.payment;
    const time = item.rewards ? when(item.rewards.postedAt) + ' · ' : '';
    return (
      <Entry key={obligationId} icon={ReceiptText} title={names[sourceType] + ' · ' + price(cashDuePaise)}
        detail={statusLabel(item.payment) + ' · ' + time + obligationId.slice(-8)}
        press={() => select({ sourceType, obligationId })} />
    );
  }
  return (
    <Pages employee={employee} read={load}>
      {items => items.length ? <View>{items.map(row)}</View> : <Note>No payments yet.</Note>}
    </Pages>
  );
}

function RefundDetail({ employee, payer, obligationId, refundId, select, open }: {
  employee: Employee; payer: Payer; obligationId: string; refundId: string; select: Select; open: Open;
}) {
  const load = useCallback(async () => ({
    refund: await employee.checkout.refund(obligationId, refundId, payer), checkedAt: new Date().toISOString(),
  }),
    [employee, obligationId, refundId, payer]);
  const original = useCallback(() => employee.checkout.history({ obligationId, limit: 100 }, payer),
    [employee, obligationId, payer]);
  return (
    <Stack>
      <Evaluation />
      <Read employee={employee} read={load}>
        {({ refund, checkedAt }, refresh) => {
          const done = refund.status === 'REVERSED';
          return (
            <Stack>
              <Status positive={done}>{refundStatus(refund)}</Status>
              <View>
                <Ledger title={done ? 'Cash refunded' : 'Cash to return'} value={price(refund.cashPaise)} />
                <Ledger title={done ? 'Benefits returned' : 'Benefits to return'} value={price(refund.benefitPaise)} />
                {done && <Ledger title="Points restored" value={String(refund.pointsRestored)} />}
                {done && <Ledger title="Points reversed" value={String(refund.pointsReversed)} />}
              </View>
              <Identifier label="Refund reference" id={refund.refundId} />
              <Identifier label="Payment reference" id={obligationId} />
              <Note>Last checked · {when(checkedAt)}</Note>
              <Read employee={employee} read={original}>
                {page => {
                  const row = page.items.find(item => item.kind === 'PAYMENT');
                  if (!row) return (
                    <Stack>
                      <RefundEvent refund={refund} />
                      <Note>Original payment details are unavailable.</Note>
                    </Stack>
                  );
                  const { sourceType, capturedAt, latestAttempt } = row.payment;
                  return (
                    <Stack>
                      <Body>{names[sourceType]} · {statusLabel(row.payment)}</Body>
                      <HoldStatus employee={employee} intent={row.payment} />
                      <View>
                        {latestAttempt?.status === 'CAPTURED' && <Ledger title="Original method" value={methods[latestAttempt.method]} />}
                        {row.rewards && <Ledger title="Payment opened" value={when(row.rewards.postedAt)} />}
                        {capturedAt && <Ledger title="Payment received" value={when(capturedAt)} />}
                        <RefundEvent refund={refund} />
                      </View>
                      <Link label="View original payment" press={() => select({ sourceType, obligationId })} />
                      {sourceType === 'BOOKING' && done &&
                        <SpecularButton label="Find another slot" onPress={() => open('room')} />}
                    </Stack>
                  );
                }}
              </Read>
              <SpecularButton label="Check refund status" tone="secondary" onPress={refresh} />
            </Stack>
          );
        }}
      </Read>
    </Stack>
  );
}
