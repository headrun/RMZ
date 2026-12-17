import type { Input, Output } from '@rmz/contracts';
import { canConfirmEv, canControlEv } from '@rmz/employee-journeys';
import { campusTheme, EditorialPhoto, SpecularButton } from '@rmz/mobile-design-system';
import { BatteryCharging, CalendarDays, CarFront, Clock3, CreditCard, PlugZap, Zap } from 'lucide-react-native';
import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { price, useExpired, when } from '../commerce/shared';
import { Body, Card, Heading, Note, Stack } from '../ui';
import { Choice, Detail, Options, Page, Picker, Status, clock, date, useService, words } from './controls';
import { Settlement, VehicleInfo, vehicleHints, type Reservation, type TravelActions, type Vehicle } from './travel';

type Slot = Output<'listEvSlots'>['slots'][number];
type Billing = NonNullable<Input<'reserveEvSlot'>['billing']>;
type ChargeAction = NonNullable<Input<'reconcileEvSession'>['action']>;
const { colors, radii, spacing, type } = campusTheme;
const minutes = (slot: Slot) => (Date.parse(slot.endsAt) - Date.parse(slot.startsAt)) / 60_000;

function charger(slot: Slot) {
  return [words(slot.chargerId), slot.connector, slot.powerKw && slot.powerKw + ' kW'].filter(Boolean).join(' · ');
}

function SlotInfo({ slot, billing, quote }: { slot: Slot; billing?: Billing; quote?: boolean }) {
  const metered = billing === 'METERED';
  return (
    <View>
      <Detail icon={PlugZap} label="Charger" value={charger(slot)} />
      <Detail icon={Clock3} label={'Slot window · ' + minutes(slot) + ' min'} value={when(slot.startsAt, slot.endsAt)} />
      {metered
        ? <Detail icon={CreditCard} label="Metered rate"
          value={slot.ratePaisePerKwh ? price(slot.ratePaisePerKwh) + ' / kWh' : 'Rate unavailable'} />
        : slot.feePaise !== undefined
        ? <Detail icon={CreditCard} label="Flat rate per slot" value={price(slot.feePaise)} />
        : quote && <Note>Rate unavailable. Check the price after holding, before payment.</Note>}
      {quote && !metered && !!slot.benefitPaise &&
        <Detail icon={Zap} label="Eligible benefit" value={'−' + price(slot.benefitPaise)} />}
    </View>
  );
}

function ChargeControls({ row }: { row: Reservation }) {
  const { employee, busy, run, updated } = useService();
  const [stop, setStop] = useState(false);
  const started = useExpired(row.slot?.startsAt);
  const ended = useExpired(row.slot?.endsAt);
  const charging = row.state === 'CHARGING';
  function advance(action: ChargeAction) {
    run(() => employee.mobility.ev.advance({ id: row.id, expectedVersion: row.version, action }),
      result => updated('Charger · ' + words(result.state)));
  }
  if (row.state === 'REVIEW') return <Note>The charging team is reviewing this session. Refresh to check its status.</Note>;
  if (row.state !== 'CONFIRMED' && !charging && row.state !== 'INTERRUPTED') return null;
  if (!canControlEv(row)) return <Note>Refresh to check the reservation and payment status before using the charger.</Note>;
  if (row.state === 'CONFIRMED') {
    if (!row.slot || ended) return <Note>Check the reservation window with the charging team.</Note>;
    if (!started) return <Note>Start charging from {when(row.slot.startsAt)}.</Note>;
    return (
      <Stack>
        <Note>The pilot simulates charging. No physical charger will start.</Note>
        <SpecularButton label="Start test charging" disabled={busy} onPress={() => advance('START')} />
      </Stack>
    );
  }
  if (stop) return (
    <Stack>
      <Body>Stop the test session and get the final meter reading?</Body>
      <SpecularButton label="Confirm stop" tone="danger" disabled={busy} onPress={() => advance('STOP')} />
      <SpecularButton label="Keep session" tone="secondary" disabled={busy} onPress={() => setStop(false)} />
    </Stack>
  );
  return (
    <Stack>
      {charging ? ended ? (
        <Note>The reserved window has ended. Stop the session to collect the final reading.</Note>
      ) : (
        <>
          <SpecularButton label="Update meter" disabled={busy} onPress={() => advance('READ')} />
          <SpecularButton compact tone="secondary" label="Simulate interruption" disabled={busy}
            onPress={() => advance('INTERRUPT')} />
        </>
      ) : (
        <>
          <Note>Charging was interrupted. Your reservation and the last meter reading are preserved.</Note>
          {started && !ended && <SpecularButton label="Resume test charging" disabled={busy} onPress={() => advance('RESUME')} />}
        </>
      )}
      <SpecularButton tone="secondary" label="Stop charging" disabled={busy} onPress={() => setStop(true)} />
    </Stack>
  );
}

function ReservationCard({ row, hints, ...actions }: TravelActions & { row: Reservation; hints: Map<string, string> }) {
  const { employee, busy, run, updated } = useService();
  const [review, setReview] = useState(false);
  const expired = useExpired(row.holdExpiresAt);
  const started = useExpired(row.slot?.startsAt);
  const held = row.state === 'HELD';
  const change = { id: row.id, expectedVersion: row.version };
  const canCancel = (held && !expired) || (row.state === 'CONFIRMED' && !started);
  const meter = row.reading;
  const metered = row.billing === 'METERED';
  return (
    <Card>
      <Status>EV charging · {held && expired ? 'Check hold status' : words(row.state)}</Status>
      {meter && meter.latestWh >= meter.startWh ? (
        <View style={styles.meter}>
          <BatteryCharging aria-hidden color={colors.lime} size={34} />
          {row.state === 'COMPLETED' && <Text style={styles.complete}>Charge complete</Text>}
          <Text style={styles.kwh}>{(meter.latestWh - meter.startWh) / 1000} kWh</Text>
          <Text style={styles.asOf}>{row.state === 'COMPLETED' ? 'Final reading' : 'Last reading'} · {when(meter.asOf)}</Text>
          {metered && (row.state === 'CHARGING' || row.state === 'INTERRUPTED') && meter.runningPaise !== undefined &&
            <Text style={styles.asOf}>Cost so far · {price(meter.runningPaise)}</Text>}
          {row.state === 'COMPLETED' && row.settlement.state === 'SETTLED' &&
            <Text style={styles.asOf}>{metered ? 'Paid' : 'Prepaid'} · {price(row.settlement.cashPaise)}</Text>}
        </View>
      ) : <Heading>Reservation {row.id.slice(-8)}</Heading>}
      {held && (expired ? <Note>The hold window has ended. Refresh to see its current status.</Note> :
        <Body>Held until {when(row.holdExpiresAt)}</Body>)}
      <View>
        <VehicleInfo vehicleId={row.vehicleId} hints={hints} />
        {row.slot && <SlotInfo slot={row.slot} billing={row.billing} />}
      </View>
      <ChargeControls row={row} />
      {(row.state === 'CANCELLED' || row.state === 'EXPIRED') &&
        (row.settlement.state === 'PENDING' || row.settlement.state === 'UNPRICED')
        ? <Note>The slot has been released. If you started a payment, check Payments for its status.</Note>
        : <Settlement {...actions} source={row} />}
      {canConfirmEv(row, expired) &&
        <SpecularButton label="Confirm charging" disabled={busy} onPress={() => run(() => employee.mobility.ev.confirm(change),
          receipt => updated('Reservation · ' + words(receipt.state)))} />}
      {canCancel && (review ? (
        <Stack>
          <Body>Release this charging slot for someone else?</Body>
          {row.settlement.state === 'SETTLED' && <Note>Check Payments for any reversal after cancellation.</Note>}
          <SpecularButton compact tone="danger" label="Confirm cancellation" disabled={busy}
            onPress={() => run(() => employee.mobility.ev.cancel(change),
              receipt => updated('Reservation · ' + words(receipt.state)))} />
          <SpecularButton compact tone="secondary" label="Keep reservation" disabled={busy} onPress={() => setReview(false)} />
        </Stack>
      ) : <SpecularButton compact tone="secondary" label={held ? 'Cancel hold' : 'Cancel reservation'}
        disabled={busy} onPress={() => setReview(true)} />)}
    </Card>
  );
}

export function Reservations({ focusId, ...actions }: TravelActions & { focusId?: string }) {
  const { employee } = useService();
  return (
    <Page read={async cursor => {
      const page: Output<'listEvReservations'> = focusId
        ? { reservations: [await employee.mobility.ev.reservation(focusId)] }
        : await employee.mobility.ev.history({ cursor });
      return { ...page, hints: await vehicleHints(employee, page.reservations) };
    }} next={page => page.nextCursor} refreshLabel="Refresh reservations">
      {({ reservations, hints }) => reservations.length
        ? reservations.map(row => <ReservationCard key={row.id} row={row} hints={hints} {...actions} />)
        : <Note>You haven’t reserved a charging slot yet.</Note>}
    </Page>
  );
}

function PickSlot({ slots, asOf, vehicle, done }: { slots: Slot[]; asOf: string; vehicle: Vehicle; done: () => void }) {
  const { employee, busy, run, updated } = useService();
  const [selectedDay, setDay] = useState('');
  const [connector, setConnector] = useState('');
  const [power, setPower] = useState('');
  const [duration, setDuration] = useState('');
  const [slot, select] = useState<Slot>();
  const [billing, setBilling] = useState<Billing>('PREPAID');
  const ended = useExpired(slot?.endsAt);
  if (!slots.length) return <Note>No upcoming charging slots are available.</Note>;
  const days = [...new Set(slots.map(row => date(row.startsAt)))];
  const current = selectedDay || days[0];
  const today = slots.filter(row => date(row.startsAt) === current);
  const plugs = [...new Set(today.flatMap(row => row.connector ? [row.connector] : []))];
  const compatible = today.filter(row => !connector || row.connector === connector);
  const powers = [...new Set(compatible.flatMap(row => row.powerKw ? [String(row.powerKw)] : []))];
  const powered = compatible.filter(row => !power || String(row.powerKw) === power);
  const lengths = [...new Set(powered.map(minutes))].sort((a, b) => a - b);
  const times = powered.filter(row => !duration || String(minutes(row)) === duration);
  const chargers = [...new Set(times.map(row => row.chargerId))];
  return (
    <Stack>
      <View>
        <Picker label="Date" icon={CalendarDays} values={days.map(day => [day, day] as const)} value={current}
          select={day => { select(undefined); setDay(day); setConnector(''); setPower(''); setDuration(''); }} />
        {plugs.length > 0 && <Picker label="Connector" icon={PlugZap} value={connector}
          values={[['', 'All connectors'], ...plugs.map(plug => [plug, plug] as const)]}
          select={plug => { select(undefined); setConnector(plug); setPower(''); setDuration(''); }} />}
        {powers.length > 0 && <Picker label="Power" icon={Zap} value={power}
          values={[['', 'All power levels'], ...powers.map(kw => [kw, kw + ' kW'] as const)]}
          select={kw => { select(undefined); setPower(kw); setDuration(''); }} />}
        <Picker label="Duration" icon={Clock3} value={duration}
          values={[['', 'All durations'], ...lengths.map(length => [String(length), length + ' min'] as const)]}
          select={length => { select(undefined); setDuration(length); }} />
      </View>
      <Heading>Start time</Heading>
      {chargers.map(id => {
        const options = times.filter(row => row.chargerId === id);
        return (
          <View key={id} style={styles.times}>
            <Status>{charger(options[0])} · {minutes(options[0])} min</Status>
            <View style={styles.grid}>
              {options.map(row => (
                <View key={row.id} style={styles.time}>
                  <Choice name={charger(row) + ' · ' + when(row.startsAt, row.endsAt)}
                    label={Date.parse(row.startsAt) <= Date.parse(asOf) ? 'Now' : clock(row.startsAt)}
                    selected={row.id === slot?.id} onSelect={() => { select(row); setBilling('PREPAID'); }} />
                </View>
              ))}
            </View>
          </View>
        );
      })}
      {slot && (
        <View>
          {slot.ratePaisePerKwh !== undefined && !slot.benefitPaise &&
            <Options<Billing> label="Billing" value={billing} select={setBilling}
              values={[['PREPAID', 'Prepay slot'], ['METERED', 'Pay per kWh']]} />}
          <SlotInfo slot={slot} billing={billing} quote />
          <Detail icon={CarFront} label="Vehicle" value={vehicle.plateHint} />
        </View>
      )}
      <Note>{ended ? 'This window has closed. Refresh slots to choose another time.'
        : slot && billing === 'METERED'
          ? 'Holds last up to five minutes. Pay for the energy used after the charger reports its final reading.'
          : 'Holds last up to five minutes. Review the pilot payment and confirm before your hold expires.'}</Note>
      <SpecularButton label="Hold charging slot" disabled={!slot || ended || busy} onPress={() => {
        if (!slot || ended) return;
        run(() => employee.mobility.ev.reserve({ vehicleId: vehicle.id, slotId: slot.id, expectedVersion: slot.version,
          ...(billing === 'METERED' && { billing }) }),
          receipt => {
            updated(words(slot.chargerId) + ' · ' + when(slot.startsAt, slot.endsAt) + '. Held until ' + when(receipt.holdExpiresAt) + '.');
            done();
          });
      }} />
    </Stack>
  );
}

function ChargingForm({ vehicles, done }: { vehicles: Vehicle[]; done: () => void }) {
  const { employee } = useService();
  const [vehicle, setVehicle] = useState(vehicles[0]);
  const [from] = useState(() => new Date().toISOString());
  if (!vehicle) return <Note>No vehicles are eligible for charging.</Note>;
  return (
    <View>
      <Picker icon={CarFront} label="Vehicle" value={vehicle.id} values={vehicles.map(row => [row.id, row.plateHint] as const)}
        select={id => setVehicle(vehicles.find(row => row.id === id) ?? vehicle)} />
      <Page read={cursor => employee.mobility.ev.slots({ cursor, from })} next={page => page.nextCursor}
        refreshLabel="Refresh slots">
        {({ slots, asOf }) => <PickSlot key={vehicle.id} slots={slots} asOf={asOf} vehicle={vehicle} done={done} />}
      </Page>
    </View>
  );
}

export function Charging({ done }: { done: () => void }) {
  const { employee } = useService();
  return (
    <View>
      <EditorialPhoto scene="parking" style={styles.photo} />
      <Page read={cursor => employee.mobility.ev.vehicles({ cursor })} next={page => page.nextCursor}
        refreshLabel="Refresh vehicles">
        {({ vehicles }) => <ChargingForm vehicles={vehicles} done={done} />}
      </Page>
    </View>
  );
}

const styles = StyleSheet.create({
  photo: { width: '100%', aspectRatio: 1.85, borderRadius: radii.card },
  meter: { backgroundColor: colors.ink, gap: spacing.sm, padding: spacing.lg, borderRadius: radii.card },
  complete: { ...type.heading, color: colors.onInk },
  kwh: { ...type.display, color: colors.onInk },
  asOf: { ...type.detail, color: colors.mutedOnInk },
  times: { gap: spacing.sm },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  time: { minWidth: 90, maxWidth: '100%', flexGrow: 1, borderWidth: 1, borderColor: colors.border,
    borderRadius: radii.small },
});
