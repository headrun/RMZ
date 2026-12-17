import { campusTheme, SpecularButton } from '@rmz/mobile-design-system';
import { QuerySessionProvider, useGetParkingSession, type QuerySession } from '@rmz/query-hooks';
import {
  BatteryCharging, CalendarDays, CarFront, CircleCheck, CircleParking, Download, KeyRound, Layers, LogOut,
} from 'lucide-react-native';
import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { price, when } from '../commerce/shared';
import { useVisible } from '../commerce/tracking';
import { Body, ErrorNote, Heading, Note, Stack } from '../ui';
import { Charging, Reservations } from './charging';
import { Detail, Link, Page, Status, clock, useService, useSubpage, words } from './controls';
import { ParkingPlan } from './illustrations';
import {
  Settlement, TravelCheckout, VehicleInfo, vehicleHints,
  type ParkingSession as Session, type Payment, type TravelActions,
} from './travel';
import { ValetDropoff, ValetReturn } from './valet';
import type { OpenDirections } from './visitors';

export { valetEstimate } from './valet';

const { colors, spacing, type } = campusTheme;
const entry = { CAMPUS_PASS: 'Campus pass', FASTAG: 'FASTag', PLATE: 'Plate recognition' };
const bay = (row: Session) => row.level + ' · ' + words(row.bayId);
const landmark = (level: string) => level === 'B1' || level === 'B2' ? 'parking-' + level.toLowerCase() : undefined;

/** Explicit allowlist for a local plain-text copy, never the full session. */
export function receiptText({ enteredAt, exitedAt, settlement, payer }: Session) {
  if (payer !== 'EMPLOYEE' || settlement.state !== 'SETTLED') return;
  return [
    'Parking receipt', settlement.receiptId, 'Entry  ' + when(enteredAt),
    ...(exitedAt ? ['Exit  ' + when(exitedAt)] : []),
    'Fee  ' + price(settlement.feePaise), 'Benefit  ' + price(settlement.benefitPaise),
    'Total paid  ' + price(settlement.cashPaise),
  ].join('\n');
}

function VisitTimes({ row }: { row: Session }) {
  return (
    <>
      <Detail icon={CalendarDays} label="Entry" value={when(row.enteredAt)} />
      {row.exitedAt && <Detail icon={LogOut} label="Exit" value={when(row.exitedAt)} />}
    </>
  );
}

function ParkingReceipt({ id, done, ...actions }: TravelActions & { id: string; done: () => void }) {
  const { employee } = useService();
  const [failed, setFailed] = useState(false);
  const canSave = typeof document !== 'undefined' && typeof URL.createObjectURL === 'function'
    && 'download' in document.createElement('a');
  return (
    <Stack>
      <Page read={async () => {
        const row = await employee.mobility.parking(id);
        return { row, hints: await vehicleHints(employee, row.settlement.state === 'SETTLED' ? [row] : []) };
      }} refreshLabel="Refresh receipt">
        {({ row, hints }) => {
          const receipt = row.settlement;
          if (receipt.state !== 'SETTLED') return <Note>This session no longer has a settled receipt.</Note>;
          function download() {
            const content = receiptText(row);
            if (employee.signal.aborted || !content) return;
            setFailed(false);
            try {
              const link = document.createElement('a');
              const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
              try {
                link.download = 'parking-receipt.txt';
                link.href = url;
                link.click();
              } finally {
                setTimeout(() => URL.revokeObjectURL(url), 1000);
              }
            } catch {
              setFailed(true);
            }
          }
          return (
            <Stack>
              <View style={styles.amount}>
                <CircleCheck aria-hidden color={colors.ink} size={34} strokeWidth={1.75} />
                <Text style={styles.paid}>{price(receipt.cashPaise)}</Text>
                <Status>Settled</Status>
              </View>
              <View>
                <VehicleInfo hints={hints} vehicleId={row.vehicleId} />
                <Detail icon={CircleParking} label="Bay" value={bay(row)} />
                <VisitTimes row={row} />
                <Settlement {...actions} source={row} />
              </View>
              {canSave && <Link label="Download receipt" icon={Download} onPress={download} />}
              {failed && <Text accessibilityRole="alert" style={styles.reference}>Couldn’t start the download. Your receipt is still available here.</Text>}
            </Stack>
          );
        }}
      </Page>
      <SpecularButton label="Done" onPress={done} />
    </Stack>
  );
}

type SessionActions = TravelActions & { showReceipt: (id: string) => void };
type SessionProps = SessionActions & { row: Session; hints: Map<string, string> };
type Observer = { mobilityObserver?: QuerySession };

function retrieving(row: Session) {
  return row.payer === 'EMPLOYEE' && row.state === 'PARKED' &&
    row.service.mode === 'VALET' && row.service.custody.state === 'REQUESTED';
}

function LiveReturn({ row, ...props }: SessionProps) {
  const matches = (current: Session) => current.id === row.id && current.payer === 'EMPLOYEE' &&
    current.vehicleId === row.vehicleId && current.version >= row.version && current.service.mode === 'VALET';
  const current = useGetParkingSession({ id: row.id }, {
    poll: { kind: 'handover', terminal: snapshot => !matches(snapshot) || !retrieving(snapshot) },
  });
  if (current.error) return <ErrorNote error={current.error} />;
  if (!current.isFetchedAfterMount || !current.data) return <Note>Checking valet status…</Note>;
  if (!matches(current.data)) return <Note>Refresh parking to check this vehicle.</Note>;
  return <ParkingCard {...props} row={current.data} />;
}

function ParkingStatus({ mobilityObserver, ...props }: SessionProps & Observer) {
  const { active } = useService();
  const visible = useVisible();
  if (!mobilityObserver || !retrieving(props.row)) return <ParkingCard {...props} />;
  if (!active || !visible) return null;
  return <QuerySessionProvider session={mobilityObserver}><LiveReturn {...props} /></QuerySessionProvider>;
}

function ParkingCard({ row, hints, showReceipt, ...actions }: SessionProps) {
  const { busy } = useService();
  const { open } = actions;
  const valet = row.service.mode === 'VALET';
  const destination = landmark(row.level);
  return (
    <Stack>
      <ParkingPlan title={bay(row)}
        occupied={row.state === 'PARKED' || row.state === 'EXIT_REQUESTED'}
        subtitle={row.state === 'PARKED' ? 'Parked since ' + clock(row.enteredAt) : words(row.state)} />
      <View>
        <VehicleInfo vehicleId={row.vehicleId} hints={hints} />
        <Detail icon={CarFront} label={valet ? 'Valet' : 'Self-parking'} value={entry[row.entryMethod]} />
        <VisitTimes row={row} />
      </View>
      {valet && <ValetReturn row={row} open={open} />}
      {!valet && row.state === 'PARKED' && open && destination && (
        <View style={styles.walk}>
          <SpecularButton label="Walk to my car" disabled={busy} onPress={() => open('directions', destination)} />
          <Note>Follow directions to {row.level}, then look for {words(row.bayId)}.</Note>
        </View>
      )}
      {row.payer === 'EMPLOYEE' && (
        <View>
          <Settlement {...actions} source={row} />
          {row.settlement.state === 'SETTLED' && (
            <SpecularButton tone="secondary" label="View receipt" disabled={busy} onPress={() => showReceipt(row.id)} />
          )}
        </View>
      )}
    </Stack>
  );
}

function Sessions({ id, ...actions }: SessionActions & Observer & { id?: string }) {
  const { employee } = useService();
  return (
    <Page read={async cursor => {
      const page = id ? { sessions: [await employee.mobility.parking(id)], nextCursor: undefined }
        : await employee.mobility.sessions({ cursor });
      return { ...page, hints: await vehicleHints(employee, page.sessions) };
    }} next={page => page.nextCursor} refreshLabel="Refresh parking">
      {({ sessions, hints }) => sessions.length
        ? sessions.map(row => <ParkingStatus key={row.id} row={row} hints={hints} {...actions} />)
        : <Stack>
          <ParkingPlan title="Headrun" subtitle="Self-parking & valet" occupied={false} />
          <Heading>No parking sessions yet</Heading>
          <Body>Your bay and entry time will appear here when parking staff record your arrival.</Body>
        </Stack>}
    </Page>
  );
}

function SelfParking() {
  const { employee, active } = useService();
  if (!active) return null;
  return (
    <Page read={cursor => employee.mobility.ev.vehicles({ cursor })} next={page => page.nextCursor}
      refreshLabel="Refresh vehicles">
      {({ vehicles }) => vehicles.length ? (
        <Stack>
          <Body>Show the parking attendant your vehicle ID for a simulated FASTag or plate reading.</Body>
          {vehicles.map(vehicle => (
            <View key={vehicle.id}>
              <Detail icon={CarFront} label="Vehicle" value={vehicle.plateHint} />
              <Note>Pilot vehicle ID</Note>
              <Text selectable style={styles.reference}>{vehicle.id}</Text>
            </View>
          ))}
        </Stack>
      ) : <Note>No registered vehicles are available for self-parking.</Note>}
    </Page>
  );
}

function Availability({ open }: { open?: OpenDirections }) {
  const { employee } = useService();
  return (
    <Page read={() => employee.mobility.availability()} refreshLabel="Refresh availability">
      {({ levels, asOf }) => (
        <View>
          <Heading>Availability</Heading>
          <Note>Updated {when(asOf)}</Note>
          {!levels.length && <Note>No parking levels are listed for this campus.</Note>}
          {levels.map(({ level, flexibleFree, fixedFree }) => {
            const destination = landmark(level);
            const free = flexibleFree + fixedFree + ' free · ' + flexibleFree + ' flexible · ' + fixedFree + ' fixed';
            return <Detail icon={Layers} key={level} label={level} value={free}
              name={level + ', ' + free + ', directions'}
              onPress={open && destination ? () => open('directions', destination) : undefined} />;
          })}
        </View>
      )}
    </Page>
  );
}

type Screen = { page: 'home' | 'vehicles' | 'dropoff' | 'charging' | 'reservations' } | { page: 'session' | 'reservation'; id: string };
const titles = {
  home: undefined, vehicles: 'Self-parking', dropoff: 'Valet', charging: 'EV charging', reservations: 'Reservations',
  session: 'Parking details', reservation: 'Charging details',
};

export function Parking({ recordId, open, mobilityObserver }: Observer & { recordId?: string; open?: OpenDirections }) {
  const { onPage, dismiss } = useService();
  const [screen, setScreen] = useState<Screen>(recordId ? { page: 'session', id: recordId } : { page: 'home' });
  const [receipt, setReceipt] = useState('');
  const [payment, setPayment] = useState<Payment>();
  function show(next: Screen) {
    dismiss();
    setScreen(next);
  }
  function back() {
    if (payment) {
      setPayment(undefined);
      show({ page: payment.sourceType === 'EV' ? 'reservation' : 'session', id: payment.sourceId });
    } else if (receipt) {
      dismiss();
      setReceipt('');
    } else show({ page: screen.page === 'reservation' ? 'reservations' : 'home' });
  }
  useSubpage(payment ? 'Payment' : receipt ? 'Parking receipt' : titles[screen.page], back);
  const actions = {
    open,
    showReceipt: (id: string) => { dismiss(); setReceipt(id); },
    checkout: (bill: Payment) => { dismiss(); setPayment(bill); },
  };
  if (receipt) return <ParkingReceipt id={receipt} done={back} {...actions} />;
  if (payment) return <TravelCheckout payment={payment} done={back} open={open} />;
  const { page } = screen;
  return (
    <Stack>
      {page !== 'home' && !onPage && <Link label="Parking" icon={CircleParking} onPress={() => show({ page: 'home' })} />}
      {(page === 'home' || page === 'session') && (
        <Sessions key={page} id={page === 'session' ? screen.id : undefined} {...actions} mobilityObserver={mobilityObserver} />
      )}
      {page === 'home' && (
        <>
          <View>
            <Detail icon={CarFront} label="Self-parking" onPress={() => show({ page: 'vehicles' })} />
            <Detail icon={KeyRound} label="Valet drop-off" onPress={() => show({ page: 'dropoff' })} />
            <Detail icon={BatteryCharging} label="EV charging" onPress={() => show({ page: 'charging' })} />
            <Detail icon={Layers} label="Reservations" onPress={() => show({ page: 'reservations' })} />
          </View>
          <Availability open={open} />
          <Note>For a simulated lane reading, open Self-parking to find your vehicle ID.</Note>
        </>
      )}
      {page === 'vehicles' && <SelfParking />}
      {page === 'dropoff' && <ValetDropoff showSession={id => show({ page: 'session', id })} />}
      {page === 'charging' && <Charging done={() => setScreen({ page: 'reservations' })} />}
      {(page === 'reservations' || page === 'reservation') && (
        <>
          <Reservations key={page} focusId={page === 'reservation' ? screen.id : undefined} {...actions} />
          <Detail icon={BatteryCharging} label="EV charging" onPress={() => show({ page: 'charging' })} />
          {page === 'reservation' && <Detail icon={Layers} label="All reservations" onPress={() => show({ page: 'reservations' })} />}
        </>
      )}
    </Stack>
  );
}

const styles = StyleSheet.create({
  amount: { gap: spacing.sm, alignItems: 'center', paddingVertical: spacing.md },
  paid: { ...type.display, color: colors.ink },
  walk: { gap: spacing.sm },
  reference: { ...type.detail, color: colors.muted },
});
