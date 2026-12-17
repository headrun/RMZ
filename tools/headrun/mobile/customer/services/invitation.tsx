import type { Employee } from '@rmz/employee-journeys';
import { campusTheme, SpecularButton, SpringPressable } from '@rmz/mobile-design-system';
import { CalendarDays, Check, ClipboardList, MapPin, Send, UserRound, UsersRound } from 'lucide-react-native';
import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { when } from '../commerce/shared';
import { Heading, Note, Stack } from '../ui';
import { Detail, Link, Options, Picker, Row, useService, useSubpage, words } from './controls';
import { channels, channelName, contacts, guestLabel, type Guest } from './roster';
import { EditGuest, GuestPage, GuestSummary, ImportList } from './roster-editor';

const { colors, type, radii } = campusTheme;
export const windows = [['now', 'Now'], ['later', 'In 1 hour'], ['tomorrow', 'Tomorrow']] as const;
export type Start = typeof windows[number][0];
export function visitTime(start: Start) {
  const begins = Date.now() + { now: 0, later: 1, tomorrow: 24 }[start] * 3_600_000;
  return { startsAt: new Date(begins).toISOString(), endsAt: new Date(begins + 2 * 3_600_000).toISOString() };
}

type Review = Awaited<ReturnType<Employee['visitors']['review']>>;
const destinations = [['lobby-a', 'Tower A lobby'], ['cafe-a', 'Courtyard café']] as const;
export function placeName(id: string) {
  return destinations.find(([key]) => key === id)?.[1] ?? words(id);
}
const samples = contacts.slice(0, 2);
const sampleGuest = { guestId: samples[0].guestId, channel: 'EMAIL' } as const;
type Props = { initial?: Guest[]; done: (visitId: string) => void };

export function Invitation({ done, initial }: Props) {
  const { employee, busy, run, updated } = useService();
  const [roster, setRoster] = useState<Guest[]>(initial ?? [sampleGuest]);
  const [editing, setEditing] = useState<number | 'import'>();
  const [start, setStart] = useState<Start>('now');
  const [place, setPlace] = useState<typeof destinations[number][0]>('lobby-a');
  const [confirmation, setConfirmation] = useState<{ result: Review; startsAt: string; endsAt: string }>();
  const channel = roster[0].channel;
  const mixed = roster.some(guest => guest.channel !== channel);
  const review = confirmation?.result;
  const group = roster.length > 1;
  const label = roster.length <= 2 ? roster.map(g => guestLabel(g.guestId)).join(' & ') : roster.length + ' guests';
  useSubpage(review?.state === 'REVIEWED' ? 'Review guests' : editing === 'import' ? 'Group invite' :
    editing !== undefined ? 'Guest details' : undefined,
  () => { setConfirmation(undefined); setEditing(undefined); });

  function apply(next: Guest[]) {
    setConfirmation(undefined);
    setRoster(next);
    setEditing(undefined);
  }

  function prepare() {
    const window = visitTime(start);
    run(() => employee.visitors.review({
      ...window, meetingPlaceId: place, guests: roster, ...(group ? { groupLabel: 'Pilot group' } : {}),
    }), result => setConfirmation({ result, ...window }));
  }

  if (editing === 'import') return <ImportList cancel={() => setEditing(undefined)} apply={apply} />;
  if (editing !== undefined) return <EditGuest guests={roster} index={editing} apply={apply} cancel={() => setEditing(undefined)} />;
  if (confirmation && review?.state === 'REVIEWED') return (
    <Stack>
      <Heading>{label}</Heading>
      <View>
        <Detail label="When" icon={CalendarDays} value={when(confirmation.startsAt, confirmation.endsAt)} />
        <Detail label="Meeting place" icon={MapPin} value={placeName(place)} />
        <Detail label="Delivery" icon={Send} value={mixed ? 'Per guest' : channelName(channel)} />
      </View>
      <GuestSummary guests={roster} />
      <Note>Delivery is simulated. SMS tests a failed delivery. No external invitations go out.</Note>
      <SpecularButton label="Create invitation" disabled={busy} onPress={() => {
        setConfirmation(undefined);
        run(review.send, receipt => {
          updated(receipt.members.length === 1 ? 'Invitation recorded.' : 'Group invitation recorded.');
          done(receipt.id);
        });
      }} />
      <Link label="Edit invitation" onPress={() => setConfirmation(undefined)} />
    </Stack>
  );

  return (
    <Stack>
      {initial && <Note>New invitation. Review the guests, start time and delivery method before creating it.</Note>}
      <Options values={[['one', 'One person'], ['group', 'Group']]}
        value={group ? 'group' : 'one'} select={size => {
          if (size === 'one') apply([roster[0]]);
          else if (!group) apply([...roster, {
            guestId: samples.find(guest => guest.guestId !== roster[0].guestId)!.guestId, channel,
          }]);
        }} />
      <View style={styles.guestList}>
        <Heading>Sample guests</Heading>
        <Row>{samples.map(({ guestId, label }) => {
          const selected = roster.some(row => row.guestId === guestId);
          return (
            <SpringPressable key={guestId} accessibilityLabel={label} disabled={busy || (!selected && roster.length >= 250)}
              accessibilityState={{ selected }} style={styles.guest}
              onPress={() => apply(!group ? [{ guestId, channel }] : selected ? roster.filter(row => row.guestId !== guestId) :
                [...roster, { guestId, channel }])}>
              <View style={[styles.avatar, selected && styles.active]}>
                <Text style={[styles.initials, selected && styles.activeText]}>{guestId === 'guest-b' ? 'GB' : 'PV'}</Text>
                {selected && <View style={styles.check}><Check size={14} color={colors.ink} strokeWidth={2.5} /></View>}
              </View>
              <Text style={styles.guestName}>{label}</Text>
            </SpringPressable>
          );
        })}</Row>
        <Row>
          <Link label="Paste list" icon={ClipboardList} onPress={() => setEditing('import')} />
          {typeof document !== 'undefined' && <Link label="Import CSV" onPress={() => setEditing('import')} />}
          {roster.length < 250 && <Link label="Add guest" onPress={() => setEditing(roster.length)} />}
        </Row>
      </View>
      <View>
        <Detail label={group ? 'Guests' : 'Guest'} icon={group ? UsersRound : UserRound} value={label} />
        <Picker icon={CalendarDays} label="Start time" values={windows} value={start} select={setStart} />
        <Picker icon={MapPin} label="Meeting place · 2 hours" values={destinations} value={place} select={setPlace} />
        <Picker icon={Send} label={group ? 'Send all via' : 'Send via'} values={channels}
          value={mixed ? '' : channel} placeholder="Per guest" select={value => {
            if (value) apply(roster.map(row => ({ ...row, channel: value })));
          }} />
      </View>
      <GuestPage rows={roster} render={({ guestId, channel }, index) =>
        <Detail key={guestId} icon={UserRound} label={guestLabel(guestId)} value={channelName(channel)}
          name={'Edit contact for ' + guestLabel(guestId)} onPress={() => setEditing(index)} />} />
      {roster.some(g => g.guestId === 'guest-b') && <Note>Guest B needs approval before the visit.</Note>}
      {review?.state === 'CORRECT' && review.issues.map(issue => (
        <Link key={issue.row} label={'Guest ' + issue.row + ' · ' + words(issue.reason) + ' · Edit contact'}
          onPress={() => setEditing(issue.row - 1)} />
      ))}
      <SpecularButton label="Review invitation" disabled={busy || !roster.length} onPress={prepare} />
    </Stack>
  );
}

const styles = StyleSheet.create({
  guestList: { gap: 12 },
  guest: { paddingHorizontal: 5, paddingVertical: 3, gap: 6, alignItems: 'center', maxWidth: '100%' },
  avatar: { borderRadius: radii.pill, minHeight: 58, minWidth: 58, alignItems: 'center',
    justifyContent: 'center', backgroundColor: colors.subtle, padding: 6 },
  active: { backgroundColor: colors.ink },
  initials: { ...type.label, color: colors.ink },
  activeText: { color: colors.onInk },
  check: { position: 'absolute', right: -1, bottom: -1, backgroundColor: colors.lime,
    alignItems: 'center', justifyContent: 'center', width: 21, height: 21, borderRadius: radii.pill },
  guestName: { ...type.detail, color: colors.ink },
});
