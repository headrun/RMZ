import type { Output } from '@rmz/contracts';
import { campusTheme, EditorialPhoto, SpecularButton, SpringPressable } from '@rmz/mobile-design-system';
import { CarFront, Check, CircleHelp, Clock3, CreditCard, EyeOff, KeyRound, MapPin } from 'lucide-react-native';
import { useEffect, useRef, useState } from 'react';
import { AppState, StyleSheet, Text, View } from 'react-native';
import { useExpired, when } from '../commerce/shared';
import { Body, Card, Heading, Note, Stack } from '../ui';
import { Detail, Link, Page, Picker, Status, clock, useService, words } from './controls';
import type { ParkingSession, Vehicle } from './travel';
import type { OpenDirections } from './visitors';

const { colors, radii, spacing, type } = campusTheme;
type Custody = Extract<ParkingSession['service'], { mode: 'VALET' }>['custody'];
type Dropoff = Output<'listValetDropoffs'>['dropoffs'][number];

// The pilot estimate is indicative. Only the valet's handover can mark a car returned.
export function valetEstimate(custody: Custody) {
  if (custody.state === 'PARKED') return 'Pilot estimate · 5 min from request';
  if (custody.state === 'REQUESTED' && custody.readyAt) return 'Ready · ' + clock(custody.readyAt) + ' IST';
  if (custody.state !== 'REQUESTED' || !custody.requestedAt) return 'Check with the valet desk';
  const estimate = new Date(Date.parse(custody.requestedAt) + 5 * 60_000);
  return 'Pilot estimate · ' + clock(estimate.toISOString()) + ' IST';
}

function ReturnPin({ id }: { id: string }) {
  const { employee, busy, run } = useService();
  const generation = useRef(0);
  const [code, reveal] = useState<Output<'getValetPin'>>();
  const expired = useExpired(code?.expiresAt);

  useEffect(() => {
    function invalidate() { generation.current++; }
    function hide() {
      invalidate();
      reveal(undefined);
    }
    const subscription = AppState.addEventListener('change', state => {
      if (state !== 'active') hide();
    });
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', hide);
    if (typeof window !== 'undefined') window.addEventListener?.('pagehide', hide);
    return () => {
      invalidate();
      subscription.remove();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', hide);
      if (typeof window !== 'undefined') window.removeEventListener?.('pagehide', hide);
    };
  }, []);
  useEffect(() => {
    if (!code) return;
    // Keep a short reveal window even if the server credential is valid longer.
    const timer = setTimeout(() => reveal(undefined), Math.min(30_000, Math.max(0, Date.parse(code.expiresAt) - Date.now())));
    return () => clearTimeout(timer);
  }, [code]);

  if (!code || expired) return (
    <Stack>
      <Note>Show the PIN only when you collect your car. It hides after 30 seconds.</Note>
      <SpecularButton label="Show return PIN" disabled={busy} onPress={() => {
        const request = ++generation.current;
        run(() => employee.mobility.pin(id), result => {
          if (request === generation.current && result.id === id && Date.parse(result.expiresAt) > Date.now()) reveal(result);
        });
      }} />
    </Stack>
  );
  return (
    <Stack>
      <View style={styles.secret}>
        <Text style={styles.inverse}>Return PIN</Text>
        <Text style={styles.code} accessibilityLabel={code.pin.split('').join(' ')}>{code.pin}</Text>
        <Text style={styles.caption}>Valid until {when(code.expiresAt)}</Text>
        <Text style={styles.caption}>Share only with the valet handing back your car.</Text>
      </View>
      <Link icon={EyeOff} label="Hide return PIN" onPress={() => reveal(undefined)} />
    </Stack>
  );
}

export function ValetReturn({ row, open }: { row: ParkingSession; open?: OpenDirections }) {
  const { employee, busy, run, updated, active } = useService();
  if (row.service.mode !== 'VALET' || row.payer !== 'EMPLOYEE') return null;
  const { custody } = row.service;
  if (custody.state === 'RETURNED' || row.state !== 'PARKED') {
    return <Detail icon={KeyRound} label="Valet handover" value={words(custody.state)} />;
  }
  return (
    <Stack>
      <View>
        <Detail icon={KeyRound} label="Valet handover" value={custody.readyAt ? 'Car is ready' : words(custody.state)} />
        <Detail icon={Clock3} label="Collection" value={valetEstimate(custody)} />
        <Detail icon={MapPin} label="Collect at" value="Tower A lobby" name="Directions to lobby"
          onPress={open && (() => open('directions', 'lobby-a'))} />
      </View>
      {custody.state === 'PARKED'
        ? <SpecularButton label="Request valet return" disabled={busy} onPress={() =>
          run(() => employee.mobility.valet({ id: row.id, expectedVersion: row.version }), result => {
            if (result.service.mode === 'VALET') updated('Valet status · ' + words(result.service.custody.state));
          })} />
        : !custody.readyAt
          ? <Note>The return PIN will be available when the valet marks your car ready.</Note>
          : active && <ReturnPin key={row.id + '/' + row.version} id={row.id} />}
      {open && <Link label="Contact valet" icon={CircleHelp} onPress={() => open('help', 'valet-' + row.id)} />}
    </Stack>
  );
}

function DropoffForm({ vehicles, dropoffs, showSession, selected, choose }: {
  vehicles: Vehicle[]; dropoffs: Dropoff[]; showSession: (id: string) => void; selected?: string; choose: (id: string) => void;
}) {
  const { busy, run, employee, updated, dismiss } = useService();
  const [terms, showTerms] = useState(false);
  const [accepted, agree] = useState(false);
  const vehicle = vehicles.find(row => row.id === selected) ?? vehicles[0];
  const pending = dropoffs.find(row => row.vehicleId === vehicle?.id && row.state === 'REQUESTED');
  if (!vehicle) return <Note>No registered vehicles are available for valet drop-off.</Note>;
  return (
    <Stack>
      <EditorialPhoto scene="campus" style={styles.photo} />
      <Heading>Tower A · Drop-off</Heading>
      <View>
        <Picker label="Vehicle" icon={CarFront} value={vehicle.id} values={vehicles.map(row => [row.id, row.plateHint] as const)}
          select={id => { choose(id); agree(false); }} />
        <Detail icon={CreditCard} label="Valet fee" value="Calculated automatically at exit" />
      </View>
      {pending ? (
        <Card>
          <Status>Drop-off requested · {when(pending.requestedAt)}</Status>
          <Body>Meet the valet at Tower A. Your bay will appear after the team confirms handover.</Body>
        </Card>
      ) : (
        <Stack>
          <Detail label="View valet terms" icon={KeyRound} expanded={terms}
            onPress={() => showTerms(previous => !previous)} />
          {terms && <Body>Confirm your vehicle with the valet before handing over the keys. Request its return from Parking.
            Share your return PIN only at collection. The pilot calculates the fee at exit and simulates payment.</Body>}
          <SpringPressable accessibilityRole="checkbox" accessibilityLabel="Accept valet terms"
            accessibilityState={{ checked: accepted }} disabled={busy}
            onPress={() => { dismiss(); agree(!accepted); showTerms(true); }} style={styles.agreement}>
            <View aria-hidden style={[styles.box, accepted && styles.checked]}>
              {accepted && <Check size={19} color={colors.onInk} />}
            </View>
            <Text style={styles.label}>I agree to the pilot valet terms</Text>
          </SpringPressable>
          <SpecularButton label="Confirm drop-off" disabled={!accepted || busy} onPress={() => {
            if (accepted) run(() => employee.mobility.dropoff({ vehicleId: vehicle.id, termsAccepted: true }),
              result => updated('Valet drop-off · ' + words(result.state)));
          }} />
        </Stack>
      )}
      {dropoffs.map(row => {
        if (row === pending) return null;
        const plate = vehicles.find(item => item.id === row.vehicleId)?.plateHint;
        const id = row.sessionId;
        return <Detail key={row.id} icon={CarFront} label={plate ?? 'Valet drop-off'}
          value={words(row.state) + ' · ' + when(row.requestedAt)}
          name={id ? 'View valet parking · ' + when(row.requestedAt) : undefined}
          onPress={id && row.state === 'ACCEPTED' ? () => showSession(id) : undefined} />;
      })}
    </Stack>
  );
}

export function ValetDropoff({ showSession }: { showSession: (id: string) => void }) {
  const { employee } = useService();
  const [selected, choose] = useState<string>();
  return (
    <Page read={cursor => employee.mobility.ev.vehicles({ cursor })} next={page => page.nextCursor} refreshLabel="Refresh vehicles">
      {({ vehicles }) => (
        <Page read={cursor => employee.mobility.dropoffs({ cursor })} next={page => page.nextCursor}
          refreshLabel="Refresh drop-offs">
          {({ dropoffs }) => <DropoffForm vehicles={vehicles} dropoffs={dropoffs} showSession={showSession}
            selected={selected} choose={choose} />}
        </Page>
      )}
    </Page>
  );
}

const styles = StyleSheet.create({
  photo: { width: '100%', aspectRatio: 1.8, borderRadius: radii.card },
  agreement: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: campusTheme.target.minimum },
  box: { width: 24, height: 24, borderRadius: radii.small, borderWidth: 1, borderColor: colors.ink,
    alignItems: 'center', justifyContent: 'center' },
  checked: { backgroundColor: colors.ink },
  label: { ...type.label, color: colors.ink, flex: 1 },
  secret: { gap: spacing.sm, padding: spacing.lg, borderRadius: radii.card, backgroundColor: colors.ink },
  inverse: { ...type.label, color: colors.onInk },
  code: { ...type.display, letterSpacing: 3, fontVariant: ['tabular-nums'], color: colors.onInk },
  caption: { ...type.detail, color: colors.mutedOnInk },
});
