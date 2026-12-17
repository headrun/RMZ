import {
  campusTheme, EditorialPhoto, PassIllustration, SpecularButton, SpringPressable,
} from '@rmz/mobile-design-system';
import { CheckCheck, LockKeyhole, MapPin, QrCode, Siren } from 'lucide-react-native';
import { memo, useState } from 'react';
import { Image, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import QRCode from 'react-native-qrcode-svg';

import { ServiceGlyph } from '../art/ServiceGlyph';
import { campusTime, demoPass, EMPLOYEE, ROOMS, useCampus, useNow, type Notification } from '../domain';
import type { Panel, PanelProps, Service } from '../navigation';

type AccountPanelProps = PanelProps & { panel: Exclude<Panel, Service> };
const { colors, radii, spacing, stroke, type } = campusTheme;

export function AccountPanel({ panel, close }: AccountPanelProps) {
  switch (panel) {
    case 'pass': return <Pass />;
    case 'notifications': return <Notifications />;
    case 'sos': return <Sos />;
    case 'campus': return <Campus />;
    case 'signOut': return <SignOut close={close} />;
  }
}

function EmployeeIdentity({ dark = false }: { dark?: boolean }) {
  return (
    <View style={styles.identity}>
      {!dark && <Image accessible={false} source={require('../../assets/priya.jpg')} style={styles.portrait} />}
      <View style={styles.copy}>
        <Text style={[styles.heading, dark && styles.light]}>{EMPLOYEE.name}</Text>
        <Text style={[styles.body, dark && styles.light]}>{EMPLOYEE.company} · {EMPLOYEE.tower}</Text>
        <Text style={[styles.detail, dark && styles.mutedLight]}>{EMPLOYEE.campus} · {EMPLOYEE.city}</Text>
      </View>
    </View>
  );
}

// The anonymous demo payload fits a 25×25 matrix at level M. Keep four blank
// modules on each edge. The timer refreshes without redrawing the code.
const PassCode = memo(function PassCode({ payload, unit }: { payload: string; unit: number }) {
  return (
    <View
      accessible
      testID="campus-pass-qr"
      accessibilityRole="image"
      accessibilityLabel="Demo QR code. Refreshes every 30 seconds. No gate access."
      style={[styles.qr, { padding: unit * 4 }]}
    >
      <QRCode value={payload} size={unit * 25} ecl="M" color={colors.ink} backgroundColor={colors.white} />
    </View>
  );
});

function Pass() {
  const { height, width } = useWindowDimensions();
  const [available, setAvailable] = useState(width - 56);
  const unit = Math.max(1, Math.min(height < 660 ? 7 : 9, Math.floor(available / 33)));
  const { payload, secondsLeft } = demoPass(useNow());
  return (
    <View style={styles.pass} onLayout={(e) => setAvailable(e.nativeEvent.layout.width)}>
      <EmployeeIdentity dark />
      <PassCode payload={payload} unit={unit} />
      <View style={styles.caption}>
        <View
          accessible
          accessibilityRole="timer"
          accessibilityLabel={`Refreshes in ${secondsLeft} ${secondsLeft === 1 ? 'second' : 'seconds'}`}
          style={styles.centerLine}
        >
          <View aria-hidden style={styles.dot} />
          <Text style={[styles.body, styles.light]}>Refreshes in {secondsLeft} s</Text>
        </View>
        <View style={styles.centerLine}>
          <LockKeyhole color={colors.mutedOnInk} size={17} aria-hidden />
          <Text style={[styles.detail, styles.mutedLight]}>Demo only · No gate access</Text>
        </View>
      </View>
      <View aria-hidden style={styles.facade}><PassIllustration /></View>
    </View>
  );
}

function Notice({ item }: { item: Notification }) {
  const markRead = useCampus((s) => s.markRead);
  const time = campusTime(item.at);
  const content = (
    <>
      <View aria-hidden style={styles.symbol}>
        {item.kind === 'sos' ? <Siren color={colors.danger} size={24} /> :
          item.kind === 'pass' ? <QrCode color={colors.ink} size={24} /> :
            <ServiceGlyph kind={item.kind} />}
      </View>
      <View style={styles.noticeText}>
        <View style={styles.line}>
          <Text style={styles.title}>{item.title}</Text>
          <Text style={styles.small}>{time}</Text>
        </View>
        <Text style={styles.detail}>{item.detail}</Text>
        <Text style={[styles.small, !item.read && styles.highlight]}>{item.read ? 'Read' : 'Mark as read'}</Text>
      </View>
    </>
  );
  if (item.read) return <View accessible style={styles.notice}>{content}</View>;
  return (
    <SpringPressable
      accessibilityLabel={`Mark as read: ${item.title}`}
      accessibilityHint={`${item.detail}, ${time}`}
      onPress={() => markRead(item.id)}
      radius={0}
      style={styles.notice}
    >
      {content}
    </SpringPressable>
  );
}

function Notifications() {
  const items = useCampus((s) => s.notifications);
  const markAllRead = useCampus((s) => s.markAllRead);
  const [onlyUnread, setOnlyUnread] = useState(false);
  const unread = items.filter((item) => !item.read);
  return (
    <View style={styles.stack}>
      <View style={styles.filters} accessibilityRole="tablist" accessibilityLabel="Filter notifications">
        {['All', 'Unread'].map((title, index) => {
          const selected = onlyUnread === Boolean(index);
          return (
            <SpringPressable
              key={title}
              accessibilityRole="tab"
              accessibilityLabel={title}
              accessibilityState={{ selected }}
              aria-selected={selected}
              radius={radii.small}
              onPress={() => setOnlyUnread(Boolean(index))}
              style={[styles.filter, selected && styles.chosen]}
            >
              <Text style={[styles.title, selected && styles.light]}>{title}</Text>
            </SpringPressable>
          );
        })}
      </View>
      <View style={styles.centerLine}>
        {!unread.length && <CheckCheck color={colors.success} size={22} aria-hidden />}
        <Text accessibilityLiveRegion="polite" style={styles.title}>
          {unread.length ? `${unread.length} unread` : 'All caught up'}
        </Text>
      </View>
      <View>{(onlyUnread ? unread : items).map((item) => <Notice key={item.id} item={item} />)}</View>
      {unread.length > 0 && (
        <SpringPressable accessibilityLabel="Mark all as read" style={styles.markAll} onPress={markAllRead}>
          <Text style={[styles.title, styles.highlight]}>Mark all as read</Text>
        </SpringPressable>
      )}
    </View>
  );
}

function Sos() {
  const started = useCampus((s) => s.sosAt);
  const latest = useCampus((s) => s.history.find((event) => event.kind === 'sos'));
  const start = useCampus((s) => s.startSos);
  const end = useCampus((s) => s.endSos);
  const active = started !== null;
  return (
    <View style={styles.stack}>
      <View style={[styles.simulation, active && styles.chosen]}>
        <Siren color={active ? colors.lime : colors.ink} size={34} aria-hidden />
        <Text accessibilityLiveRegion="polite" style={[styles.heading, active && styles.light]}>
          {active ? 'Simulation running' : latest ? 'Simulation ended' : 'Simulation only'}
        </Text>
        <Text style={[styles.body, active && styles.light]}>This test sends no messages and contacts no responders.</Text>
      </View>
      {latest && <Text style={styles.title}>{active ? 'Started' : 'Ended'} at {campusTime(latest.at)}</Text>}
      <Text style={styles.body}>
        {active
          ? 'Closing this page keeps the test running. Open SOS again to end it.'
          : 'The test records its start and end in Activity on this device.'}
      </Text>
      <SpecularButton
        label={active ? 'End SOS demo' : 'Start SOS demo'}
        tone={active ? 'danger' : 'primary'}
        onPress={active ? end : start}
      />
    </View>
  );
}

function Campus() {
  const parking = useCampus((s) => s.parking);
  const { width, fontScale } = useWindowDimensions();
  const compact = width < 360 || fontScale > 1.2;
  const places = [
    ...(parking ? [{ floor: parking.level, name: `Your parking · Bay ${parking.space}` }] : []),
    { floor: 'Ground floor', name: 'Café Indigo · Pickup' },
    ...ROOMS.map((room) => ({ floor: room.floor, name: `${room.name} · ${room.capacity} seats` })),
  ];
  return (
    <View style={styles.stack}>
      <View style={styles.map}>
        <EditorialPhoto scene="map" />
        <View style={styles.location}>
          <MapPin size={21} color={colors.lime} aria-hidden />
          <Text style={[styles.title, styles.light]}>{EMPLOYEE.tower}</Text>
        </View>
      </View>
      <View style={styles.copy}>
        <Text accessibilityRole="header" style={styles.heading}>{EMPLOYEE.campus}</Text>
        <Text style={styles.detail}>{EMPLOYEE.company} · {EMPLOYEE.tower} · {EMPLOYEE.city}</Text>
      </View>
      <View>
        {places.map(({ floor, name }) => (
          <View key={floor} style={[styles.place, compact && styles.compact]}>
            <Text style={[styles.detail, styles.floor]}>{floor}</Text>
            <Text style={styles.title}>{name}</Text>
          </View>
        ))}
      </View>
      <Text style={styles.detail}>Illustrative map · Location tracking is off</Text>
    </View>
  );
}

function SignOut({ close }: PanelProps) {
  const signOut = useCampus((s) => s.signOut);
  return (
    <View style={styles.stack}>
      <EmployeeIdentity />
      <Text style={styles.body}>
        Signing out clears your demo orders, bookings, invitations and activity. You can start a fresh demo anytime.
      </Text>
      <SpecularButton label="Sign out" tone="danger" onPress={() => { if (signOut()) close(); }} />
      <SpecularButton label="Cancel" tone="secondary" onPress={close} />
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: spacing.lg },
  copy: { gap: 2, flexShrink: 1, minWidth: 0 },
  identity: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  portrait: { width: 58, height: 58, borderRadius: radii.pill, backgroundColor: colors.subtle },
  heading: { ...type.heading, color: colors.ink },
  title: { ...type.label, color: colors.ink, flexShrink: 1 },
  body: { ...type.body, color: colors.ink, flexShrink: 1 },
  detail: { ...type.detail, color: colors.muted, flexShrink: 1 },
  small: { ...type.caption, color: colors.muted, fontVariant: ['tabular-nums'] },
  light: { color: colors.onInk },
  mutedLight: { color: colors.mutedOnInk },
  pass: { gap: spacing.xl, flexGrow: 1 },
  qr: { alignSelf: 'center', backgroundColor: colors.white },
  caption: { gap: spacing.sm },
  centerLine: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm },
  dot: { width: 12, height: 12, borderRadius: radii.pill, backgroundColor: colors.lime },
  facade: { marginTop: 'auto', marginHorizontal: -16, aspectRatio: 2.5 },
  filters: { flexDirection: 'row', borderWidth: stroke.control, borderColor: colors.border, borderRadius: radii.small },
  filter: { flex: 1, minHeight: 44, padding: 8, alignItems: 'center', justifyContent: 'center' },
  chosen: { backgroundColor: colors.ink },
  notice: {
    flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: spacing.md,
    borderBottomWidth: stroke.rule, borderBottomColor: colors.rule,
  },
  noticeText: { flex: 1, gap: 3, borderLeftWidth: stroke.rule, borderLeftColor: colors.rule, paddingLeft: spacing.md },
  symbol: { width: 32, alignItems: 'center' },
  line: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', flexWrap: 'wrap', gap: 4 },
  highlight: { color: colors.ink, fontWeight: '600', textDecorationLine: 'underline' },
  markAll: { alignSelf: 'flex-start', minHeight: 44, justifyContent: 'center' },
  simulation: { backgroundColor: colors.warningSoft, borderRadius: radii.card, padding: spacing.xl, gap: spacing.md },
  map: { aspectRatio: 1.65, overflow: 'hidden', borderRadius: radii.card, alignItems: 'center', justifyContent: 'center' },
  location: {
    flexDirection: 'row', alignItems: 'center', gap: spacing.sm,
    backgroundColor: colors.ink, borderRadius: radii.small, padding: spacing.sm,
  },
  place: {
    flexDirection: 'row', alignItems: 'center', paddingVertical: spacing.md, columnGap: spacing.sm, rowGap: spacing.xs,
    borderBottomWidth: stroke.rule, borderBottomColor: colors.rule,
  },
  compact: { flexDirection: 'column', alignItems: 'flex-start' },
  floor: { minWidth: '34%' },
});
