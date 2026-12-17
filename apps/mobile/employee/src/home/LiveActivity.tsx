import { campusTheme, SpringPressable } from '@rmz/mobile-design-system';
import { CarFront, ChevronRight } from 'lucide-react-native';
import type { ReactNode } from 'react';
import { type GestureResponderEvent, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { campusDay, campusTime, useCampus, useNow } from '../domain';
import type { ScreenProps } from '../navigation';

const { colors, type } = campusTheme;

function ActivityRow({ label, onPress, lead, children }: {
  label: string;
  onPress: (event: GestureResponderEvent) => void;
  lead: ReactNode;
  children: ReactNode;
}) {
  const { fontScale, width } = useWindowDimensions();
  const stack = fontScale > 1.25 || width < 300;
  return (
    <SpringPressable
      accessibilityLabel={label}
      accessibilityLiveRegion="polite"
      onPress={onPress}
      radius={0}
      style={styles.row}
    >
      <View style={[styles.content, stack && styles.stack]}>
        <View style={stack ? undefined : styles.lead}>{lead}</View>
        <View style={styles.details}>{children}</View>
      </View>
      <ChevronRight aria-hidden size={20} color={colors.ink} />
    </SpringPressable>
  );
}

function Upcoming({ navigate }: Pick<ScreenProps, 'navigate'>) {
  const bookings = useCampus((state) => state.bookings);
  const invitations = useCampus((state) => state.invitations);
  const now = useNow(60_000);
  const upcoming = [...bookings, ...invitations].filter((event) => event.startsAt > now)
    .sort((a, b) => a.startsAt - b.startsAt);
  return upcoming.slice(0, 2).map((item) => {
    const title = 'room' in item ? `${item.room.name} booked` : `Visit with ${item.contact.name}`;
    const detail = 'room' in item ? item.room.floor : item.contact.company;
    const time = campusTime(item.startsAt);
    return (
      <ActivityRow
        key={item.id}
        label={`${title}, ${campusDay(item.startsAt)}, ${time}`}
        onPress={() => navigate('activity')}
        lead={<Text style={styles.time}>{time}</Text>}
      >
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.detail}>{detail}{campusDay(now) !== campusDay(item.startsAt) && ' · Tomorrow'}</Text>
      </ActivityRow>
    );
  });
}

export function LiveActivity({ open, navigate }: ScreenProps) {
  const order = useCampus((state) => state.order);
  const parking = useCampus((state) => state.parking);
  const status = order?.status === 'ready' ? 'Ready for pickup' : 'Preparing';
  return (
    <>
      {order && (
        <ActivityRow
          label={`Order #${order.number}, ${order.item.name} from ${order.outlet}, ${status}`}
          onPress={(event) => open('order', event)}
          lead={<Text style={styles.time}>{campusTime(order.readyAt)}</Text>}
        >
          <View style={styles.line}>
            <Text style={styles.title}>{order.item.name}</Text>
            <Text style={styles.number}>#{order.number}</Text>
          </View>
          <View style={styles.line}>
            <Text style={styles.detail}>{order.outlet}</Text>
            <Text style={styles.status}>{status}</Text>
          </View>
        </ActivityRow>
      )}
      <Upcoming navigate={navigate} />
      {parking && (
        <ActivityRow
          label={`Parking, ${parking.level}, Bay ${parking.space}, ${parking.plate}`}
          onPress={(event) => open('parking', event)}
          lead={<CarFront size={26} color={colors.ink} strokeWidth={campusTheme.stroke.icon} aria-hidden />}
        >
          <Text style={styles.title}>{parking.level} · Bay {parking.space}</Text>
          <Text style={styles.detail}>{parking.plate}</Text>
        </ActivityRow>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  row: {
    backgroundColor: colors.paper, flexDirection: 'row', gap: 8, alignItems: 'center', paddingVertical: 13,
    borderBottomWidth: campusTheme.stroke.rule, borderBottomColor: colors.rule,
  },
  content: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 14 },
  stack: { flexDirection: 'column', alignItems: 'flex-start', gap: 5 },
  lead: {
    width: '26%', minHeight: 38, justifyContent: 'center',
    borderRightColor: colors.rule, borderRightWidth: 1, paddingRight: 5,
  },
  time: { ...type.detail, color: colors.ink, fontVariant: ['tabular-nums'], fontWeight: '700' },
  details: { flexShrink: 1, gap: 2 },
  line: { flexDirection: 'row', alignItems: 'baseline', flexWrap: 'wrap', columnGap: 8 },
  title: { ...type.label, color: colors.ink, flexShrink: 1 },
  number: { ...type.caption, color: colors.muted },
  detail: { ...type.detail, color: colors.muted },
  status: { ...type.caption, color: colors.success, fontWeight: '600' },
});
