import { ApiError } from '@rmz/api-clients';
import type { Input, Output } from '@rmz/contracts';
import { campusTheme, EditorialPhoto, SpecularButton } from '@rmz/mobile-design-system';
import { DoorOpen, MapPin, Package } from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useExpired, when } from '../commerce/shared';
import { Body, Card, Heading, Note, Stack } from '../ui';
import { Detail, Link, Page, useService, words } from './controls';
import type { OpenDirections } from './visitors';

const { colors, type, radii } = campusTheme;
type Parcel = Output<'listParcels'>['parcels'][number];
type Reason = Input<'requestParcelPickupCode'>['reason'];
type Code = Output<'getParcelPickupCode'>;

// Only the foreground page holds the challenge. Dismissal, expiry, a new
// snapshot, a background tab or a pass overlay all require a fresh lookup.
function Collection({ parcel }: { parcel: Parcel }) {
  const { employee, busy, run, updated } = useService();
  const [proof, setProof] = useState<Code>();
  const [replace, setReplace] = useState<Reason>();
  const expired = useExpired(proof?.expiresAt);
  if (expired && proof) {
    setProof(undefined);
    setReplace('EXPIRED');
  }

  function lookup() {
    run(async () => {
      try {
        return await employee.parcels.pickupCode(parcel.id);
      } catch (error) {
        if (error instanceof ApiError) {
          if (error.code === 'NOT_FOUND') return 'INITIAL' as const;
          if (error.code === 'EXPIRED') return 'EXPIRED' as const;
          if (error.code === 'RATE_LIMITED') return 'LOST' as const;
        }
        throw error;
      }
    }, result => {
      if (typeof result === 'string') setReplace(result);
      else if (result.version !== parcel.version) updated('Parcel details changed. Check the latest status.');
      else setProof(result);
    });
  }

  if (replace) return (
    <Stack>
      <Note>{replace === 'INITIAL' ? 'Request a code when you’re ready to collect.' :
        replace === 'EXPIRED' ? 'Your code has expired.' : 'Replacing the code will invalidate the old one.'}</Note>
      <SpecularButton label={replace === 'INITIAL' ? 'Request collection code' : 'Replace collection code'}
        disabled={busy} onPress={() => {
          const reason = replace;
          setReplace(undefined);
          run(() => employee.parcels.requestCode({ id: parcel.id, expectedVersion: parcel.version, reason }),
            () => updated('Code requested. Show it only at the collection desk.'));
        }} />
      <Link label="Cancel code request" onPress={() => setReplace(undefined)} />
    </Stack>
  );

  if (!proof || expired) return (
    <SpecularButton label="Show collection code" disabled={busy} onPress={lookup} />
  );
  return (
    <Stack>
      <View style={styles.challenge}>
        <Text style={styles.subtitle}>Collection code</Text>
        <Text style={styles.code} accessibilityLabel={proof.pickupCode.split('').join(' ')}>{proof.pickupCode}</Text>
        <Text style={styles.subtitle}>Valid until {when(proof.expiresAt)}</Text>
      </View>
      <Note>Show this code and your campus pass to reception. Staff verify both before handing over the parcel.</Note>
      <SpecularButton label="Hide collection code" tone="secondary" onPress={() => setProof(undefined)} />
      <Link label="Replace a lost code" onPress={() => { setProof(undefined); setReplace('LOST'); }} />
    </Stack>
  );
}

function ParcelCard({ parcel, open }: { parcel: Parcel; open?: OpenDirections }) {
  const { employee, busy, run, updated, active } = useService();
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || !document.hidden);
  const reference = parcel.id.slice(-8);
  const approved = parcel.release === 'APPROVED';
  const [deciding, setDeciding] = useState(false);
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const visibility = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, []);

  function decide(decision: 'APPROVED' | 'DECLINED') {
    setDeciding(true);
    run(() => employee.parcels.decide({ id: parcel.id, expectedVersion: parcel.version, decision }),
      row => updated('Release ' + row.release.toLowerCase() + ' for parcel ' + reference + '.'));
  }

  return (
    <Card>
      <Heading>{parcel.state === 'HELD' ? 'Parcel waiting' : 'Parcel collected'}</Heading>
      <View>
        <Detail icon={MapPin} label="Collection point" value={parcel.locationId === 'desk-a' ? 'Tower A reception' : words(parcel.locationId)} />
        <Detail icon={Package} label="Parcel reference" value={reference} />
        <Detail icon={DoorOpen} label="Release" value={words(parcel.release)} />
      </View>
      {parcel.state === 'HELD' && (
        <Stack>
          {!approved && <SpecularButton label="Approve release" disabled={busy}
            accessibilityLabel={'Approve release for parcel ' + reference} onPress={() => decide('APPROVED')} />}
          {approved && parcel.custody.state !== 'ACCEPTED' && <Note>Wait for reception to accept custody, then refresh.</Note>}
          {approved && parcel.custody.state === 'ACCEPTED' && active && visible && !deciding &&
            <Collection parcel={parcel} />}
          {parcel.release !== 'DECLINED' && <Link label="Decline release" name={'Decline release for parcel ' + reference}
            danger onPress={() => decide('DECLINED')} />}
          {open && parcel.locationId === 'desk-a' && <Link label="Directions to reception"
            onPress={() => open('directions', 'lobby-a')} />}
          {open && <Link label="Code help" onPress={() => open('help', 'parcel-' + parcel.id)} />}
        </Stack>
      )}
    </Card>
  );
}

export function Parcels({ recordId, open }: { recordId?: string; open?: OpenDirections }) {
  const { employee } = useService();
  const [focus, setFocus] = useState(recordId);
  return (
    <Stack>
      <EditorialPhoto scene="parcel" style={styles.photo} />
      <Page key={focus ?? ''} read={cursor => employee.parcels.list({ cursor, parcelId: focus })}
        next={page => page.nextCursor} refreshLabel="Refresh parcels">
        {({ parcels }) => parcels.length ? parcels.map(parcel => <ParcelCard key={parcel.id} parcel={parcel} open={open} />) :
          focus ? <Note>This parcel is unavailable.</Note> :
            <Stack><Heading>No parcels yet</Heading><Body>Deliveries appear here when reception logs them for you.</Body></Stack>}
      </Page>
      {focus && <Link label="All parcels" onPress={() => setFocus(undefined)} />}
      <Note>Only approve parcels you expect. Collection requires a separate check at the desk.</Note>
    </Stack>
  );
}

const styles = StyleSheet.create({
  photo: { width: '100%', aspectRatio: 1.85, borderRadius: radii.card },
  challenge: { padding: 18, backgroundColor: colors.ink, borderRadius: radii.card, gap: 10 },
  code: { ...type.display, fontVariant: ['tabular-nums'], color: colors.onInk, letterSpacing: 2 },
  subtitle: { ...type.detail, color: colors.mutedOnInk },
});
