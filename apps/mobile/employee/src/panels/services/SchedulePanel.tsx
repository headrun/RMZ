import { Check, DoorOpen } from 'lucide-react-native';
import { useState } from 'react';
import { StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import { campusTheme, Materialize, SpecularButton } from '@rmz/mobile-design-system';
import { ServiceGlyph } from '../../art/ServiceGlyph';
import {
  campusDay, campusSlots, campusTime, CONTACTS, EMPLOYEE, ROOMS, useCampus, useNow, type CampusSlot,
} from '../../domain';
import type { PanelProps } from '../../navigation';
import { Option, Selection } from './Selection';

const { colors, type } = campusTheme;
type Kind = 'invite' | 'room';

function Receipt({ kind, name, location, startsAt, close }: PanelProps & {
  kind: Kind;
  name: string;
  location: string;
  startsAt: number;
}) {
  const visitor = kind === 'invite';
  return (
    <View style={styles.body}>
      <Materialize style={styles.center}>
        <View aria-hidden><ServiceGlyph kind={kind} size={64} /></View>
        <Text accessibilityLiveRegion="polite" accessibilityRole="header" style={styles.title}>
          {visitor ? 'Demo invite created' : 'Demo room booked'}
        </Text>
      </Materialize>
      <Materialize index={1} style={styles.receipt}>
        <Text style={styles.name}>{name}</Text>
        <Text style={styles.summary}>{campusDay(startsAt)} · {campusTime(startsAt)} IST</Text>
        <Text style={styles.caption}>{location} · {EMPLOYEE.campus}</Text>
      </Materialize>
      <Materialize index={2} style={styles.footer}>
        <Text style={styles.caption}>
          {visitor ? 'Saved in Activity. No message was sent.' : 'Saved in Activity. No real room was reserved.'}
        </Text>
        <SpecularButton label="Done" onPress={close} />
      </Materialize>
    </View>
  );
}

export function SchedulePanel({ kind, close }: PanelProps & { kind: Kind }) {
  const visitor = kind === 'invite';
  const items = visitor ? CONTACTS : ROOMS;
  const invitations = useCampus((s) => s.invitations);
  const bookings = useCampus((s) => s.bookings);
  const save = useCampus((s) => visitor ? s.invite : s.bookRoom);
  const { width, fontScale } = useWindowDimensions();
  const stack = width < 335 || fontScale > 1.16;
  const now = useNow(60_000);
  const [item, setItem] = useState<(typeof items)[number]>(items[0]);
  const [saved, setSaved] = useState<number>();
  const [error, setError] = useState('');

  function occupied(startsAt: number) {
    return visitor
      ? invitations.some((i) => i.contact.id === item.id && i.startsAt === startsAt)
      : bookings.some((b) => b.startsAt === startsAt);
  }

  const slots = campusSlots(now);
  const [choice, setChoice] = useState<CampusSlot | undefined>(() => slots.find((s) => !occupied(s.startsAt)));
  const location = 'floor' in item ? `${item.floor} · ${EMPLOYEE.tower}` : EMPLOYEE.tower;
  if (saved != null) {
    return <Receipt kind={kind} name={item.name} location={location} startsAt={saved} close={close} />;
  }

  // A selected time inside the lead-time window stays valid until its start.
  // Never silently submit a later appointment if the sheet was left open.
  const expired = choice && choice.startsAt <= now;
  const available = choice && !expired && !occupied(choice.startsAt);
  const shown = choice && !expired && choice.startsAt < slots[0].startsAt
    ? [choice, ...slots.slice(0, 2)]
    : slots;
  const full = shown.every((s) => occupied(s.startsAt));
  const message = error || (expired ? 'That time has passed. Choose another time.'
    : full ? (visitor ? 'Already invited at all three times. Choose another visitor.' : 'You have a booking at each of these times.')
    : !available ? `Choose an available time for ${item.name}.`
    : '');

  function confirm() {
    if (!choice || !available) return;
    if (save(item.id, choice.startsAt)) setSaved(choice.startsAt);
    else {
      setChoice(undefined);
      setError('That time is no longer available. Choose another time.');
    }
  }

  return (
    <View style={styles.body}>
      <View style={styles.options}>
        {items.map((entry, index) => {
          const detail = 'company' in entry ? entry.company : `${entry.floor} · Seats ${entry.capacity}`;
          return (
            <Materialize key={entry.id} index={index}>
              <Option
                title={entry.name}
                detail={detail}
                label={`${entry.name}, ${detail}`}
                selected={entry.id === item.id}
                onPress={() => { setItem(entry); setError(''); }}
              >
                {'initials' in entry
                  ? <Text style={styles.initials}>{entry.initials}</Text>
                  : <DoorOpen color={colors.ink} size={21} />}
              </Option>
            </Materialize>
          );
        })}
      </View>
      <Materialize index={3} style={styles.schedule}>
        <View style={styles.heading}>
          <Text accessibilityRole="header" style={styles.section}>{visitor ? 'Arrival time' : 'Start time'}</Text>
          <Text style={styles.caption}>{visitor ? 'IST' : '30 min · IST'}</Text>
        </View>
        <View style={stack ? styles.options : styles.slots}>
          {shown.map((slot) => {
            const taken = occupied(slot.startsAt);
            const selected = !taken && choice?.startsAt === slot.startsAt;
            const reason = visitor ? 'already invited' : 'already booked';
            return (
              <View key={slot.startsAt} style={!stack && styles.column}>
                <Selection
                  label={taken ? `${slot.label}, ${reason}` : slot.label}
                  disabled={taken}
                  selected={selected}
                  onPress={() => { setChoice(slot); setError(''); }}
                >
                  <View style={[styles.timeBox, stack && styles.horizontal]}>
                    <View style={styles.day}>
                      {selected && <Check aria-hidden color={colors.lime} size={13} strokeWidth={3} />}
                      <Text style={[styles.caption, selected && styles.bright]}>{slot.day}</Text>
                    </View>
                    <Text style={[styles.time, selected && styles.bright, taken && styles.unavailable]}>{slot.time}</Text>
                    {taken && <Text style={styles.caption}>{visitor ? 'Invited' : 'Booked'}</Text>}
                  </View>
                </Selection>
              </View>
            );
          })}
        </View>
      </Materialize>
      <Materialize index={4} style={styles.footer}>
        <View style={styles.center}>
          <Text accessibilityLiveRegion="polite" style={styles.summary}>
            {message || (choice && `${item.name} · ${campusDay(choice.startsAt)} · ${choice.time}`)}
          </Text>
          <Text style={styles.caption}>
            {location} · {visitor ? 'No message will be sent' : 'Demo only'}
          </Text>
        </View>
        <SpecularButton
          label={visitor ? 'Create demo invite' : 'Book demo room'}
          disabled={!available}
          onPress={confirm}
        />
      </Materialize>
    </View>
  );
}

const styles = StyleSheet.create({
  body: { flexGrow: 1, gap: 20 },
  center: { alignItems: 'center', gap: 5 },
  options: { gap: 6 },
  initials: { color: colors.ink, fontWeight: '700', fontSize: 14 },
  schedule: { gap: 10 },
  heading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 },
  section: { ...type.heading, color: colors.ink },
  slots: { flexDirection: 'row', gap: 6 },
  column: { flex: 1 },
  timeBox: { alignItems: 'center', gap: 3, paddingVertical: 10, paddingHorizontal: 3 },
  horizontal: { flexDirection: 'row', justifyContent: 'center', flexWrap: 'wrap', gap: 12 },
  day: { flexDirection: 'row', alignItems: 'center', gap: 3 },
  time: { color: colors.ink, fontSize: 15, lineHeight: 19, fontWeight: '600', fontVariant: ['tabular-nums'] },
  unavailable: { color: colors.muted, textDecorationLine: 'line-through' },
  bright: { color: colors.onInk },
  caption: { ...type.caption, color: colors.muted, textAlign: 'center' },
  summary: { color: colors.ink, fontSize: 14, fontWeight: '500', lineHeight: 20, textAlign: 'center', fontVariant: ['tabular-nums'] },
  title: { ...type.title, color: colors.ink, textAlign: 'center' },
  name: { ...type.heading, color: colors.ink, textAlign: 'center' },
  receipt: {
    paddingVertical: 18, alignItems: 'center', gap: 6, borderColor: colors.rule,
    borderTopWidth: StyleSheet.hairlineWidth, borderBottomWidth: StyleSheet.hairlineWidth,
  },
  footer: { gap: 14, marginTop: 'auto' },
});
