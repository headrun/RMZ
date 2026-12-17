import type { Employee } from '@rmz/employee-journeys';
import { SpecularButton } from '@rmz/mobile-design-system';
import { Ticket } from 'lucide-react-native';
import { useCallback, useState } from 'react';
import { Text, View } from 'react-native';
import { Entry, Ledger, Link, styles } from '../commerce/presentation';
import { Pages, price, Read, useExpired, when } from '../commerce/shared';
import { Body, Heading, Note, Stack, Title } from '../ui';
import type { Open } from '../widgets';
import { validUntil, voucherName } from './checkout';
import { Evaluation, type Item, type Voucher } from './shared';

type Props = { employee: Employee; open: Open };

export function Benefits({ employee, open }: Props) {
  const [revision, refresh] = useState(0);
  const food = useCallback(() => employee.checkout.history({ limit: 1 }, 'FOOD'), [employee]);
  const booking = useCallback(() => employee.checkout.history({ limit: 1 }, 'BOOKING'), [employee]);
  const parking = useCallback(() => employee.checkout.history({ limit: 1 }, 'PARKING'), [employee]);
  const activity = useCallback((page: { cursor?: string }) => employee.checkout.history({ ...page, limit: 10 }, 'FOOD'),
    [employee]);
  return (
    <Stack key={revision}>
      <Evaluation />
      <Read employee={employee} read={food}>
        {({ rewards }) => rewards ? (
          <Stack>
            <View style={styles.group}>
              <Title>{rewards.availablePoints} points</Title>
              {rewards.paisePerPoint > 0 && <Body>{price(rewards.paisePerPoint)} per point at food checkout</Body>}
            </View>
            <SpecularButton label="Browse food" onPress={() => open('order')} />
            <Vouchers kind="Food" items={rewards.vouchers} open={open} />
          </Stack>
        ) : <Note>Food vouchers and your points balance are unavailable.</Note>}
      </Read>
      <Read employee={employee} read={booking}>
        {({ rewards }) => rewards ? <Vouchers kind="Booking" items={rewards.vouchers} open={open} /> :
          <Note>Booking vouchers are unavailable.</Note>}
      </Read>
      <Read employee={employee} read={parking}>
        {({ rewards }) => rewards ? <Vouchers kind="Parking" items={rewards.vouchers} open={open} /> :
          <Note>Parking vouchers are unavailable.</Note>}
      </Read>
      <Heading>Points activity</Heading>
      <Pages employee={employee} read={activity}>
        {items => <LedgerEntries items={items} open={open} />}
      </Pages>
      <Link label="Refresh benefits" press={() => refresh(n => n + 1)} />
    </Stack>
  );
}

function Vouchers({ items, kind, open }: { items: Voucher[]; kind: 'Food' | 'Booking' | 'Parking'; open: Open }) {
  return (
    <View>
      <Heading>{kind} vouchers</Heading>
      {items.length === 0 ? <Note>No vouchers available.</Note> :
        items.map(item => <Offer key={item.voucherId} item={item} open={open} />)}
    </View>
  );
}

function Offer({ item, open }: { item: Voucher; open: Open }) {
  const expired = useExpired(item.expiresAt);
  const [show, toggle] = useState(false);
  const panel = item.useFor === 'FOOD' ? 'order' : item.useFor === 'BOOKING' ? 'room' : 'parking';
  if (expired || item.remainingUses === 0) return <Note>{voucherName(item)} · No longer available</Note>;
  return (
    <View>
      <Entry icon={Ticket} title={voucherName(item) + ' · ' + item.voucherId.slice(-6)}
        detail={item.remainingUses + ' left · Until ' + validUntil(item)}
        press={() => toggle(!show)} />
      {show && (
        <View style={styles.panel}>
          <Text style={[styles.title, styles.inverse]}>{voucherName(item)}</Text>
          <Text style={[styles.name, styles.inverse]}>
            {panel === 'parking' ? 'Check parking for eligible sessions and your final charge.' :
              'Choose this voucher at checkout to preview your total. Availability is checked again when you apply it.'}
          </Text>
          <SpecularButton tone="inverse" label={panel === 'order' ? 'Choose a meal' :
            panel === 'room' ? 'Choose a space' : 'Open parking'} onPress={() => open(panel)} />
        </View>
      )}
    </View>
  );
}

function LedgerEntries({ items, open }: { items: Item[]; open: Open }) {
  const rows = items.flatMap(item => {
    if (item.kind !== 'PAYMENT' || !item.rewards) return [];
    const { earned, spent, restored, reversed, postedAt } = item.rewards;
    if (!earned && !spent && !restored && !reversed) return [];
    const { obligationId, sourceType } = item.payment;
    return [
      <View key={obligationId}>
        <Note>{when(postedAt)} · {obligationId.slice(-8)}</Note>
        {earned > 0 && <Ledger title="Earned" value={'+' + earned} />}
        {spent > 0 && <Ledger title="Redeemed" value={'−' + spent} />}
        {restored > 0 && <Ledger title="Restored" value={'+' + restored} />}
        {reversed > 0 && <Ledger title="Reversed" value={'−' + reversed} />}
        <Link label={'Payment · ' + obligationId.slice(-8)} press={() => open('payments', sourceType + '/' + obligationId)} />
      </View>,
    ];
  });
  return rows.length ? <Stack>{rows}</Stack> : <Note>No points changes on this page.</Note>;
}
