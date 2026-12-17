import { Bell, QrCode, Siren } from 'lucide-react-native';
import { useLayoutEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import Animated, {
  ReduceMotion, clamp, useAnimatedStyle, useSharedValue, withSpring,
} from 'react-native-reanimated';

import {
  Materialize, SpecularButton, SpringPressable, campusTheme, springs, useGlassPreferences,
} from '@rmz/mobile-design-system';
import { ServiceGlyph } from '../art/ServiceGlyph';
import { campusDay, campusTime, useCampus, useNow, type Activity as Event } from '../domain';
import type { ScreenProps } from '../navigation';
import { EntryList, ScreenTitle, SectionTitle, type Entry } from './Elements';

const { colors, type, stroke } = campusTheme;
const filters = ['Upcoming', 'Past'] as const;
type Filter = (typeof filters)[number];
type Actions = Pick<ScreenProps, 'open'>;

function ActivityFilter({ current, select }: { current: Filter; select: (filter: Filter) => void }) {
  const { reduceMotion } = useGlassPreferences();
  const index = filters.indexOf(current);
  const position = useSharedValue(index);
  const step = useSharedValue(0);

  useLayoutEffect(() => {
    position.set(reduceMotion ? index : withSpring(index, { ...springs.fluid, reduceMotion: ReduceMotion.Never }));
  }, [index, position, reduceMotion]);

  const slide = useAnimatedStyle(() => ({
    transform: [{ translateX: clamp(position.get(), 0, 1) * step.get() }],
  }));

  return (
    <View
      accessibilityRole="tablist"
      accessibilityLabel="Activity view"
      onLayout={({ nativeEvent }) => step.set(nativeEvent.layout.width / 2)}
      style={styles.tabs}
    >
      <Animated.View pointerEvents="none" aria-hidden style={[styles.selection, slide]} />
      {filters.map((filter) => (
        <SpringPressable
          key={filter}
          radius={0}
          accessibilityRole="tab"
          accessibilityLabel={filter}
          accessibilityState={{ selected: current === filter }}
          aria-selected={current === filter}
          onPress={() => select(filter)}
          style={styles.tab}
        >
          <Text style={[styles.filter, current === filter && styles.selected]}>{filter}</Text>
        </SpringPressable>
      ))}
    </View>
  );
}

function eventIcon(kind: Event['kind']) {
  if (kind === 'sos') return <Siren size={24} color={colors.danger} />;
  if (kind === 'pass') return <QrCode size={24} color={colors.ink} />;
  return <ServiceGlyph kind={kind} size={24} />;
}

function activityTime(at: number, now: number) {
  const date = campusDay(at);
  const day = date === campusDay(now) ? 'Today' : date === campusDay(now + 86_400_000) ? 'Tomorrow' : date;
  return `${day} · ${campusTime(at)}`;
}

function Current({ open }: Actions) {
  const parking = useCampus((s) => s.parking);
  const order = useCampus((s) => s.order);
  const sosAt = useCampus((s) => s.sosAt);
  const entries: Entry[] = [];
  if (sosAt !== null) entries.push({
    id: 'sos', panel: 'sos', time: campusTime(sosAt), title: 'SOS demo active',
    detail: 'No alert was sent',
  });
  if (order) entries.push({
    id: 'order', panel: 'order', title: order.item.name,
    time: campusTime(order.readyAt),
    detail: `#${order.number} · ${order.outlet}`,
    status: order.status === 'ready' ? 'Ready for pickup' : 'Preparing',
  });
  if (parking) entries.push({
    id: 'parking', panel: 'parking', time: campusTime(parking.enteredAt),
    title: `Bay ${parking.bay}`, detail: parking.plate, status: 'Parked',
  });
  if (!entries.length) return null;
  return (
    <Materialize index={2} style={styles.section}>
      <SectionTitle>Right now</SectionTitle>
      <EntryList entries={entries} open={open} />
    </Materialize>
  );
}

function Upcoming({ open }: Actions) {
  const bookings = useCampus((s) => s.bookings);
  const invitations = useCampus((s) => s.invitations);
  const now = useNow(60_000);
  const upcoming = [...bookings, ...invitations]
    .filter((item) => item.startsAt > now)
    .sort((a, b) => a.startsAt - b.startsAt)
    .map((item) => ({
      id: item.id,
      time: campusTime(item.startsAt),
      title: 'room' in item ? item.room.name : `Visit with ${item.contact.name}`,
      detail: 'room' in item ? `${item.room.floor} · ${item.room.capacity} seats` : item.contact.company,
      day: campusDay(item.startsAt) === campusDay(now) ? 'Today' : 'Tomorrow',
    }));
  return (
    <Materialize index={3} style={styles.section}>
      {upcoming.length ? [...new Set(upcoming.map((item) => item.day))].map((day) => (
        <View key={day}>
          <SectionTitle>{day}</SectionTitle>
          <EntryList entries={upcoming.filter((item) => item.day === day)} open={open} />
        </View>
      )) : (
        <>
          <SectionTitle>Visits & meetings</SectionTitle>
          <Text style={styles.empty}>No visits or meetings scheduled.</Text>
        </>
      )}
      <View style={styles.actions}>
        <SpecularButton label="Invite a guest" compact tone="secondary" style={styles.action} onPress={(event) => open('invite', event)} />
        <SpecularButton label="Book a room" compact tone="secondary" style={styles.action} onPress={(event) => open('room', event)} />
      </View>
    </Materialize>
  );
}

function History({ open }: Actions) {
  const history = useCampus((s) => s.history);
  const notifications = useCampus((s) => s.notifications);
  const now = useNow(60_000);
  const unread = new Set(notifications.filter((notice) => !notice.read).map((notice) => notice.id));
  const entries = history.map(({ id, kind, title, detail, at }) => ({
    id, icon: eventIcon(kind), title, detail,
    status: `${activityTime(at, now)}${unread.has(id) ? ' · Unread' : ''}`,
  }));
  return (
    <Materialize index={2} style={styles.section}>
      <View style={styles.historyHeader}>
        <SectionTitle>Recent activity</SectionTitle>
        <SpringPressable
          accessibilityLabel="View notifications"
          style={styles.notices}
          onPress={(event) => open('notifications', event)}
        >
          <Bell size={16} color={colors.ink} />
          <Text style={styles.link}>{unread.size ? `${unread.size} unread` : 'Notifications'}</Text>
        </SpringPressable>
      </View>
      <EntryList entries={entries} open={open} />
    </Materialize>
  );
}

export function Activity({ open }: ScreenProps) {
  const [filter, setFilter] = useState<Filter>('Upcoming');
  return (
    <View style={styles.screen}>
      <ScreenTitle>Activity</ScreenTitle>
      <Materialize index={1}>
        <ActivityFilter current={filter} select={setFilter} />
      </Materialize>
      {filter === 'Past' ? <History open={open} /> : (
        <>
          <Current open={open} />
          <Upcoming open={open} />
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { gap: 18 },
  tabs: { flexDirection: 'row', borderBottomWidth: stroke.rule, borderBottomColor: colors.rule },
  selection: { position: 'absolute', height: 3, bottom: 0, left: 0, width: '50%', backgroundColor: colors.ink },
  tab: { flex: 1, minHeight: 44, padding: 6, alignItems: 'center', justifyContent: 'center' },
  filter: { ...type.label, color: colors.muted, textAlign: 'center' },
  selected: { color: colors.ink, fontWeight: '700' },
  section: { gap: 12, marginTop: 4 },
  empty: { fontSize: 15, lineHeight: 21, color: colors.muted },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, marginTop: 4 },
  action: { flexBasis: 130, flexGrow: 1 },
  historyHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' },
  notices: { flexDirection: 'row', alignItems: 'center', gap: 5, minHeight: 44, paddingHorizontal: 6 },
  link: { color: colors.ink, fontSize: 14, fontWeight: '600', fontVariant: ['tabular-nums'] },
});
