import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { id } from '@rmz/contracts/core';
import type { Input, Output } from '@rmz/contracts';
import { SpecularButton } from '@rmz/mobile-design-system';
import { useGetEvReservation, useListEvReservations, useListEvSlots, useReconcileEvSession } from '@rmz/query-hooks';
import type { Desk } from './actions';
import { amount, Settlement } from './settlement';
import { Notice, Panel, QueuePage, Retry, ui } from './surface';

type Reading = Output<'getEvReservation'>;
type Action = NonNullable<Input<'reconcileEvSession'>['action']>;
const labels = {
  START: 'Start charging', READ: 'Read meter', INTERRUPT: 'Interrupt charging',
  RESUME: 'Resume charging', STOP: 'Stop charging',
};
const date = (instant: string) => new Date(instant).toLocaleString('en-IN',
  { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });

function Summary({ reading }: { reading: Reading }) {
  const { slot, slotId, state, vehicleId } = reading;
  return <View style={ui.stack}>
    <Text style={ui.text}>{vehicleId ? vehicleId + ' · ' : ''}{slot?.chargerId ?? slotId} · {state.toLowerCase()}</Text>
    {slot && <Notice>{date(slot.startsAt)} – {date(slot.endsAt)} IST</Notice>}
    {slot?.connector && <Notice>{slot.connector}{slot.powerKw ? ' · ' + slot.powerKw + ' kW' : ''}</Notice>}
    {reading.billing === 'METERED' && <Notice>Metered{slot?.ratePaisePerKwh ? ' · ' + amount(slot.ratePaisePerKwh) + ' per kWh' : ''}</Notice>}
  </View>;
}

function Reservations({ desk, open }: { desk: Desk; open(id: string): void }) {
  const [cursor, page] = useState<string>();
  const { data, isError, refetch, isFetching } = useListEvReservations({ cursor });
  if (isError) return <Retry refresh={refetch} />;
  if (!data) return <Notice>Checking reservations…</Notice>;
  return <>
    <Text style={ui.heading}>Reservations</Text>
    {!data.reservations.length && <Notice>No EV reservations for this facility.</Notice>}
    <QueuePage items={data.reservations} row={record => <View key={record.id} style={ui.strip}>
      <Summary reading={record} />
      <SpecularButton label="View meter" accessibilityLabel={'View meter ' + record.id} tone="secondary"
        disabled={desk.busy} onPress={() => open(record.id)} />
    </View>} />
    {data.nextCursor && <SpecularButton label="More reservations" tone="secondary" disabled={desk.busy}
      onPress={() => page(data.nextCursor)} />}
    <SpecularButton label="Refresh reservations" tone="secondary" disabled={desk.busy || isFetching}
      onPress={() => { if (cursor) page(undefined); else void refetch().catch(() => {}); }} />
  </>;
}

function Meter({ desk, reference }: { desk: Desk; reference: string }) {
  const { data, isError, refetch, isFetching } = useGetEvReservation({ id: reference }, {
    poll: { kind: 'arrival', terminal: value => ['COMPLETED', 'EXPIRED', 'CANCELLED', 'REVIEW'].includes(value.state) },
  });
  const reconcile = useReconcileEvSession();
  const [now, setTime] = useState(Date.now);
  const slot = data?.slot;
  useEffect(() => {
    if (!slot || !desk.equipment.controlsMeter) return;
    const edge = [Date.parse(slot.startsAt), Date.parse(slot.endsAt)].find(value => value > now);
    if (edge === undefined) return;
    const timer = setTimeout(() => setTime(Date.now()), Math.min(2_147_483_647, Math.max(0, edge - Date.now())));
    return () => clearTimeout(timer);
  }, [desk.equipment.controlsMeter, now, slot]);
  if (isError || (data && data.id !== reference)) return <Retry refresh={refetch} />;
  if (!data) return <Notice>Checking charging session…</Notice>;
  const active = slot && Date.parse(slot.startsAt) <= now && Date.parse(slot.endsAt) > now;
  const funded = data.billing === 'METERED' ? data.settlement.state === 'UNPRICED' : data.settlement.state === 'SETTLED';
  const actions: Action[] = data.state === 'CONFIRMED' ? ['START'] :
    data.state === 'CHARGING' ? ['READ', 'INTERRUPT', 'STOP'] : ['RESUME', 'STOP'];
  return (
    <>
      <Summary reading={data} />
      <Notice>Reservation {data.id}</Notice>
      {data.reading && <Notice>Operator session {data.reading.providerSessionId}</Notice>}
      {data.reading && <Notice>Meter {data.reading.meterId} · {data.reading.startWh} to {data.reading.latestWh} Wh</Notice>}
      {data.reading && <Text style={ui.text}>Energy {((data.reading.latestWh - data.reading.startWh) / 1000).toFixed(3)} kWh</Text>}
      {data.billing === 'METERED' && data.reading?.runningPaise !== undefined && data.settlement.state === 'UNPRICED' &&
        <Notice>Meter charge so far {amount(data.reading.runningPaise)} · Billed at stop</Notice>}
      <Settlement value={data.settlement} />
      {['CHARGING', 'CONFIRMED', 'INTERRUPTED'].includes(data.state) && desk.can('reconcileEvSession') && (desk.equipment.controlsMeter ? <>
        {!active && <Notice>Charging controls require the booked time window. Refresh the meter when the slot begins.</Notice>}
        {!funded && <Notice>Payment must be verified before charging.</Notice>}
        {actions.map(action => <SpecularButton key={action} label={labels[action]}
          tone={action === 'START' || action === 'RESUME' ? 'primary' : 'secondary'}
          disabled={desk.busy || isFetching || !funded || (!active && action !== 'STOP')}
          onPress={() => void desk.command('reconcileEvSession', reference, reconcile,
            { id: reference, expectedVersion: data.version, action }, result =>
              desk.report('Meter confirmed · ' + result.state.toLowerCase()))} />)}
      </> : (
        <SpecularButton label="Reconcile operator reading" disabled={desk.busy || isFetching}
          onPress={() => void desk.command('reconcileEvSession', reference, reconcile,
            { id: reference, expectedVersion: data.version }, () => desk.report('Operator reading checked. Verify the current settlement.'))} />
      ))}
      <SpecularButton label="Refresh meter" tone="secondary" disabled={desk.busy || isFetching}
        onPress={() => void refetch().catch(() => {})} />
    </>
  );
}

function Slots() {
  const [from, start] = useState(() => new Date().toISOString());
  const [cursor, page] = useState<string>();
  const { data, isError, refetch } = useListEvSlots({ from, cursor });
  if (isError) return <Retry refresh={refetch} />;
  if (!data) return <Notice>Checking charger availability…</Notice>;
  return (
    <>
      {!data.slots.length && <Notice>No upcoming slots at this facility.</Notice>}
      <QueuePage items={data.slots} row={slot => (
        <Text key={slot.id} style={ui.text}>{slot.chargerId} · {date(slot.startsAt)} IST</Text>
      )} />
      {data.nextCursor && <SpecularButton label="More slots" tone="secondary" onPress={() => page(data.nextCursor)} />}
      <SpecularButton label="Refresh available slots" tone="secondary"
        onPress={() => { page(undefined); start(new Date().toISOString()); }} />
    </>
  );
}

export function Charging({ desk }: { desk: Desk }) {
  const [reference, select] = useState<string>();
  const read = desk.equipment.readCharger;
  const list = desk.can('getEvReservation') && desk.can('listEvReservations') && desk.equipment.controlsMeter;
  return (
    <Panel title="EV charging">
      {reference && <Meter key={reference} reference={reference} desk={desk} />}
      {list && (reference ? <SpecularButton label="Back to reservations" tone="secondary" disabled={desk.busy}
        onPress={() => { select(undefined); desk.report(''); }} /> : <Reservations desk={desk} open={select} />)}
      {desk.can('getEvReservation') && !list && (read ? (
        <>
          <SpecularButton label="Read charging session" disabled={desk.busy} onPress={() => void desk.perform(async () => {
            select(undefined);
            const ticket = await read(desk.authority, desk.shift.signal);
            if (!desk.shift.isCurrent()) return;
            if (ticket && id.safeParse(ticket).success) select(ticket);
            else desk.report('No verified charging session. Check the charger connection.');
          })} />
        </>
      ) : <Notice>Connect the assigned charger reader to check a reservation.</Notice>)}
      {!reference && desk.can('listEvSlots') && <><Text style={ui.heading}>Available slots</Text><Slots /></>}
    </Panel>
  );
}
