import { CampusField, SpecularButton, campusTheme } from '@rmz/mobile-design-system';
import { ClipboardList, Send, Upload, UserRound } from 'lucide-react-native';
import { useLayoutEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Body, Heading, Note, Stack } from '../ui';
import { Detail, Link, Picker, Row, Status, useService } from './controls';
import {
  channels, channelName, contact, guestLabel, readCsv, readRoster, rosterSample, safeContact, type Guest,
} from './roster';

const { colors, type, radii } = campusTheme;
const input = { autoComplete: 'off', autoCorrect: false, autoCapitalize: 'none', spellCheck: false } as const;
const pageSize = 8;

export function GuestPage<T>({ rows, render }: { rows: T[]; render: (row: T, index: number) => React.ReactNode }) {
  const [start, setStart] = useState(0);
  const at = Math.min(start, Math.max(0, Math.floor((rows.length - 1) / pageSize) * pageSize));
  const end = Math.min(rows.length, at + pageSize);
  return (
    <Stack>
      {rows.length > pageSize && <Status>Guests {at + 1}–{end} of {rows.length}</Status>}
      {rows.slice(at, end).map((row, i) => render(row, at + i))}
      {rows.length > pageSize && <Row>
        {at > 0 && <Link label="Previous guests" onPress={() => setStart(at - pageSize)} />}
        {end < rows.length && <Link label="Next guests" onPress={() => setStart(end)} />}
      </Row>}
    </Stack>
  );
}

export function GuestSummary({ guests }: { guests: Guest[] }) {
  return <GuestPage rows={guests} render={({ guestId, channel }) =>
    <Detail key={guestId} label={guestLabel(guestId)} value={channelName(channel)} icon={UserRound} />} />;
}

export function ImportList({ apply, cancel }: { apply: (guests: Guest[]) => void; cancel: () => void }) {
  const { busy, employee, active } = useService();
  const [result, setResult] = useState(() => readRoster(''));
  const [loading, setLoading] = useState(false);
  const { draft, guests, errors } = result;
  const fileGeneration = useRef(Symbol('idle'));
  if (!active && loading) setLoading(false);
  useLayoutEffect(() => {
    const invalid = Symbol('cancelled');
    return () => { fileGeneration.current = invalid; };
  }, [employee, active]);

  function chooseFile() {
    const pick = document.createElement('input');
    pick.type = 'file';
    pick.accept = '.csv,text/csv';
    const generation = Symbol('file');
    fileGeneration.current = generation;
    pick.onchange = () => {
      const file = pick.files?.[0];
      if (!file || generation !== fileGeneration.current || employee.signal.aborted) return;
      setLoading(true);
      void readCsv(file).then(employee.guard(data => {
        if (generation === fileGeneration.current) {
          setResult(data);
          setLoading(false);
        }
      }));
    };
    pick.click();
  }

  return (
    <Stack>
      <Heading>Paste a guest list</Heading>
      <Body>Use pilot addresses only. Guests 001 to 250 use guest-001@example.invalid through guest-250@example.invalid. Add a channel after a comma or leave it out for email.</Body>
      <Text selectable style={styles.samples}>{rosterSample}</Text>
      <Row>
        <Link label="Use sample list" icon={ClipboardList} onPress={() => { fileGeneration.current = Symbol('sample'); setLoading(false); setResult(readRoster(rosterSample)); }} />
        {typeof document !== 'undefined' && <Link label="Upload CSV file" icon={Upload} onPress={chooseFile} />}
      </Row>
      <Note>Up to 250 guests and 16 KB. The file stays on this device. Only reviewed guest IDs and channels go to the pilot.</Note>
      <CampusField label="Guest list" multiline {...input} editable={!busy && !loading} value={draft}
        onChangeText={value => setResult(readRoster(value))} error={errors.slice(0, 5).join('\n')} />
      <View accessibilityLiveRegion="polite">
        {errors.length > 5 && <Note>{errors.length - 5} more rows need correction.</Note>}
        <Status>{loading ? 'Checking file…' : guests.length + (guests.length === 1 ? ' guest ready' : ' guests ready')}</Status>
        {guests.length > 0 && <GuestSummary guests={guests} />}
      </View>
      <SpecularButton label="Use guest list" disabled={busy || loading || !guests.length || !!errors.length}
        onPress={() => apply(guests)} />
      <Link label="Cancel import" onPress={cancel} />
    </Stack>
  );
}

export function EditGuest({ guests, index, apply, cancel }: {
  guests: Guest[]; index: number; apply: (guests: Guest[]) => void; cancel: () => void;
}) {
  const { busy } = useService();
  const guest = guests[index];
  const [address, setAddress] = useState(guest ? contact(guest.guestId)?.sample ?? '' : '');
  const [channel, setChannel] = useState(guest?.channel ?? 'EMAIL');
  const selected = contact(address);
  const duplicate = guests.some((g, i) => i !== index && g.guestId === selected?.guestId);
  function save() {
    if (!selected || duplicate) return;
    const next = [...guests];
    next[index] = { guestId: selected.guestId, channel };
    apply(next);
  }
  return (
    <Stack>
      <Heading>{guest ? 'Row ' + (index + 1) + ' · ' + guestLabel(guest.guestId) : 'Add a guest'}</Heading>
      <Body>Use pilot@example.invalid, guest-b@example.invalid or a pilot ID from guest-001 to guest-250.</Body>
      <CampusField label="Pilot contact" {...input} value={address} editable={!busy}
        onChangeText={value => setAddress(safeContact(value))}
        error={duplicate ? 'Already on this list.' : address && !selected ? 'Enter a complete pilot contact.' : ''} />
      <Picker label="Delivery channel" values={channels} icon={Send} value={channel} select={setChannel} />
      <SpecularButton label={guest ? 'Save correction' : 'Add to list'} disabled={busy || !selected || duplicate} onPress={save} />
      {guest && guests.length > 1 && <Link label="Remove guest" danger onPress={() => apply(guests.filter((_, i) => i !== index))} />}
      <Link label="Cancel" onPress={cancel} />
    </Stack>
  );
}

const styles = StyleSheet.create({
  samples: { ...type.detail, color: colors.ink, padding: 12, backgroundColor: colors.subtle, borderRadius: radii.small },
});
