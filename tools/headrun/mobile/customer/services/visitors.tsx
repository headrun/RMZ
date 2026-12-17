import type { Output } from '@rmz/contracts';
import { CampusField, campusTheme, EditorialPhoto, SpecularButton } from '@rmz/mobile-design-system';
import { CalendarDays, CarFront, Clock3, MapPin, Package, Send, UserRound, UsersRound } from 'lucide-react-native';
import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useExpired, when } from '../commerce/shared';
import { useCustomerScope } from '../Scope';
import { Body, Card, Heading, Note, Stack } from '../ui';
import { Detail, Link, Options, Page, Picker, Row, Status, useService, useSubpage, words } from './controls';
import { GuestLink } from './guest-link';
import { Invitation, placeName, visitTime, windows, type Start } from './invitation';
import { channels, channelName, contact, guestLabel, type Guest, type Channel } from './roster';
import { GuestPage } from './roster-editor';
import { VisitReader } from './tracking';

const { colors, type, radii } = campusTheme;
type Visit = Output<'listExpectedVisitors'>['visits'][number];
type Member = Visit['members'][number];
export type OpenDirections = (panel: 'directions' | 'payments' | 'help', recordId?: string) => void;
type Reinvite = { reinvite: (guests: Guest[]) => void; open?: OpenDirections };

function VisitMember({ id, member, expired }: { id: string; member: Member; expired: boolean }) {
  const { employee, busy, run, updated } = useService();
  const [action, setAction] = useState<'revoke' | 'resend'>();
  const [channel, setChannel] = useState<Channel>(member.channel ?? 'EMAIL');
  const label = guestLabel(member.guestId);
  const active = !expired && (member.state === 'EXPECTED' || member.state === 'PENDING_APPROVAL');
  const failed = member.delivery === 'FAILED';
  const canReissue = active && member.state === 'EXPECTED' && (failed || member.delivery === 'DELIVERED');
  const version = { id, memberId: member.memberId, expectedVersion: member.version };
  const confirm = action === 'revoke';
  return (
    <Stack>
      <View style={styles.member}>
        <UserRound aria-hidden size={23} strokeWidth={1.75} color={colors.ink} />
        <View style={styles.memberText}>
          <Status>{label} · {words(member.state)}</Status>
          <Note>Delivery · {words(member.delivery)}{member.channel ? ' · ' + channelName(member.channel) : ''}</Note>
          {member.state === 'ARRIVED' && <Note>Your guest has checked in.</Note>}
          {member.delivery === 'UNKNOWN' && <Note>Check with reception before sending another invitation.</Note>}
        </View>
      </View>
      {!expired && member.state === 'CHECKED_OUT' &&
        <Note>Only a guest with outstanding services can reopen them. Entry stays closed.</Note>}
      {!expired && ['EXPECTED', 'ARRIVED', 'CHECKED_OUT'].includes(member.state) && !action &&
        <GuestLink id={id} memberId={member.memberId} label={label} />}
      {canReissue && action === 'resend' ? (
        <Stack>
          <Picker label="Resend via" icon={Send} values={channels} value={channel} select={setChannel} />
          <Note>Only {label} will receive a replacement in the simulator. Other guests are unchanged.</Note>
          <SpecularButton label={'Resend to ' + label + ' only'} disabled={busy || (!failed && channel === member.channel)}
            onPress={() => run(() => employee.visitors.reissue({ ...version, channel }), result =>
              updated(label + ' · Simulated delivery · ' + words(result.delivery)))} />
          <Link label="Cancel resend" onPress={() => setAction(undefined)} />
        </Stack>
      ) : active && (
        <Row>
          {canReissue && !confirm && <Link label={failed ? 'Resend invitation' : 'Change channel'}
            name={(failed ? 'Resend invitation for ' : 'Change channel for ') + label}
            onPress={() => setAction('resend')} />}
          <SpecularButton compact tone={confirm ? 'danger' : 'secondary'} disabled={busy}
            label={confirm ? 'Confirm revocation' : 'Revoke invitation'}
            accessibilityLabel={(confirm ? 'Confirm revocation for ' : 'Revoke invitation for ') + label}
            onPress={() => {
              if (!confirm) return setAction('revoke');
              run(() => employee.visitors.revoke(version), () => updated('Invitation revoked for ' + label + '.'));
            }} />
          {confirm && <SpecularButton compact tone="secondary" label="Keep invitation" disabled={busy}
            onPress={() => setAction(undefined)} />}
        </Row>
      )}
    </Stack>
  );
}

function VisitCard({ visit, reinvite, open }: Reinvite & { visit: Visit }) {
  const { busy } = useService();
  const [attentionOnly, setAttentionOnly] = useState(false);
  const expired = useExpired(visit.endsAt);
  const reception = ['lobby-a', 'cafe-a'].includes(visit.meetingPlaceId) && !expired &&
    visit.members.some(member => member.state === 'EXPECTED' || member.state === 'ARRIVED');
  const ids = visit.members.map(member => member.guestId);
  const complete = ids.length === visit.totalMembers && new Set(ids).size === ids.length;
  const reusable = complete && !visit.members.some(member => member.state === 'REVOKED') && ids.every(id => contact(id));
  const delivered = visit.members.filter(member => member.delivery === 'DELIVERED').length;
  const attention = visit.members.filter(member => member.delivery === 'FAILED' || member.delivery === 'UNKNOWN');
  return (
    <Card>
      <Heading>{visit.groupLabel ?? guestLabel(visit.members[0]?.guestId ?? '')}</Heading>
      <Note>{placeName(visit.meetingPlaceId)} · {when(visit.startsAt, visit.endsAt)}</Note>
      <View style={styles.summary}>
        <Text style={styles.arrivals}>{visit.arrivalCount} of {visit.totalMembers} arrived</Text>
        <View style={styles.track}><View style={[styles.fill, { width: `${Math.min(100, 100 * visit.arrivalCount / visit.totalMembers)}%` }]} /></View>
        {complete && <Text style={styles.delivery}>{delivered} of {visit.totalMembers} delivered · Simulation</Text>}
      </View>
      {attention.length > 0 && <Link
        label={attentionOnly ? 'See all guests' : 'Needs attention · ' + attention.length}
        onPress={() => setAttentionOnly(!attentionOnly)} />}
      <GuestPage key={String(attentionOnly)} rows={attentionOnly ? attention : visit.members}
        render={member => <VisitMember key={[member.memberId, member.version, member.delivery].join('/')} id={visit.id} member={member} expired={expired} />} />
      {open && reception && (
        <SpecularButton label="Directions to reception" disabled={busy}
          onPress={() => open('directions', 'lobby-a')} />
      )}
      {reusable && <Stack>
        <SpecularButton tone="secondary" label={ids.length > 1 ? 'Re-invite group' : 'Re-invite guest'} disabled={busy}
          onPress={() => reinvite(visit.members.map(({ guestId, channel }) => ({ guestId, channel: channel ?? 'EMAIL' })))} />
        <Note>Review the guest list and time before creating a new invitation.</Note>
      </Stack>}
    </Card>
  );
}

function Visits({ visitId, reinvite, open }: Reinvite & { visitId?: string }) {
  const [focus, setFocus] = useState(visitId);
  // Keep the date range stable across pages so the server can validate its cursor.
  const [range] = useState(() => {
    const now = Date.now();
    return { from: new Date(now - 86_400_000).toISOString(), until: new Date(now + 7 * 86_400_000).toISOString() };
  });
  return (
    <Stack>
      <EditorialPhoto scene="service" style={styles.photo} />
      <Note>Yesterday through the next seven days. Arrival is confirmed when a guest checks in.</Note>
      <VisitReader key={focus ?? ''} input={{ ...range, visitId: focus }}>
        {({ visits }) => visits.length ? visits.map(visit => <VisitCard key={visit.id} visit={visit} reinvite={reinvite} open={open} />)
          : <Note>{focus ? 'This visit is unavailable in this period.' : 'No visits in this period.'}</Note>}
      </VisitReader>
      {focus && <Link label="See all visits" onPress={() => setFocus(undefined)} />}
    </Stack>
  );
}

function Vehicles() {
  const { employee, busy, run, updated } = useService();
  const gateId = useCustomerScope().resources?.gate;
  const { vehicles } = employee.visitors;
  const [start, setStart] = useState<Start>('now');
  const [kind, setKind] = useState<'CAB' | 'COURIER'>('CAB');
  const [number, setNumber] = useState('');
  const valid = !number || (Number(number) > 0 && Number(number) <= 250);
  const subjectRef = kind.toLowerCase() + '-' + (number ? number.padStart(3, '0') : 'a');
  if (!gateId) return <Note>Vehicle approval is unavailable for your campus access.</Note>;
  return (
    <Stack>
      <Stack>
        <Options values={[['CAB', 'Cab', CarFront], ['COURIER', 'Courier', Package]]} value={kind} select={setKind} />
        <View>
          <CampusField label="Pilot booking number" autoComplete="off" autoCorrect={false} value={number}
            placeholder="1–250 or leave blank for A" keyboardType="number-pad" maxLength={4} editable={!busy}
            onChangeText={value => setNumber(/^\d{0,3}$/.test(value) ? value : '×')}
            error={!valid ? 'Use 1 to 250, or clear the field for booking A.' : ''} />
          <Detail label="Pilot vehicle" value={subjectRef.toUpperCase()} icon={kind === 'CAB' ? CarFront : Package} />
          <Detail label="Booking" icon={CalendarDays} value={'booking-' + subjectRef} />
          <Detail label="Arrival gate" value={words(gateId)} icon={MapPin} />
          <Picker label="Start time" icon={CalendarDays} values={windows} value={start} select={setStart} />
          <Detail label="Access" value="One entry · 2 hours" icon={Clock3} />
        </View>
        <Note>Each pilot booking can be approved once. The gate team checks the vehicle separately.</Note>
        <SpecularButton label={'Pre-approve ' + kind.toLowerCase()} disabled={busy || !valid} onPress={() =>
          run(() => vehicles.approve({ bookingId: 'booking-' + subjectRef, subjectRef, kind, gateId, ...visitTime(start) }),
            permit => updated(words(subjectRef) + ' pre-approved · Permit ' + permit.id.slice(-8)))} />
      </Stack>
      <Heading>Active permits</Heading>
      <Page read={cursor => vehicles.permits({ cursor })} next={page => page.nextCursor} refreshLabel="Refresh permits">
        {({ permits }) => permits.length ? permits.map(permit => (
          <Card key={permit.id}>
            <Status>{words(permit.kind)} · {words(gateId)} · {permit.id.slice(-8)}</Status>
            <Body>{when(permit.startsAt, permit.endsAt)}</Body>
            <SpecularButton compact tone="secondary" disabled={busy} label={'Revoke ' + permit.kind.toLowerCase() + ' permit'}
              onPress={() => run(() => vehicles.revoke({ id: permit.id, expectedVersion: permit.version }),
                () => updated('Vehicle permit revoked.'))} />
          </Card>
        )) : <Note>No current permits.</Note>}
      </Page>
    </Stack>
  );
}

export function Visitors({ recordId, close, open }: { recordId?: string; close: () => void; open?: OpenDirections }) {
  const { onPage, dismiss } = useService();
  const [section, setSection] = useState<'invite' | 'visits' | 'vehicles'>(recordId ? 'visits' : 'invite');
  const [focus, setFocus] = useState(recordId);
  const [group, setGroup] = useState<Guest[]>();
  function edit(ids?: Guest[]) {
    dismiss();
    setGroup(ids);
    setFocus(undefined);
    setSection('invite');
  }
  useSubpage(section === 'invite' ? undefined : section === 'visits' ? 'My visits' : 'Gate approval',
    () => focus ? close() : edit());
  if (section !== 'invite') return (
    <Stack>
      {!onPage && <Link label="Invite" onPress={() => edit()} />}
      {section === 'visits' ? <Visits visitId={focus} reinvite={edit} open={open} /> : <Vehicles />}
    </Stack>
  );
  return (
    <Stack>
      <Invitation initial={group} done={id => { setFocus(id); setSection('visits'); }} />
      <View>
        <Detail label="My visits" icon={UsersRound} onPress={() => setSection('visits')} />
        <Detail label="Cab or courier" icon={CarFront} onPress={() => setSection('vehicles')} />
      </View>
    </Stack>
  );
}

const styles = StyleSheet.create({
  photo: { width: '100%', aspectRatio: 1.85, borderRadius: radii.card },
  summary: { padding: 18, backgroundColor: colors.ink, borderRadius: radii.card, gap: 14 },
  arrivals: { ...type.heading, color: colors.onInk },
  delivery: { ...type.detail, color: colors.mutedOnInk },
  track: { height: 6, backgroundColor: colors.border, borderRadius: radii.pill, overflow: 'hidden' },
  fill: { height: '100%', backgroundColor: colors.lime },
  member: { flexDirection: 'row', gap: 14, alignItems: 'center' },
  memberText: { flex: 1, gap: 4 },
});
