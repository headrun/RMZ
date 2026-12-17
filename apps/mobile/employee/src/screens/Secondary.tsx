import {
  CampusSearch, campusTheme, EditorialPhoto, SpecularButton, SpringPressable,
} from '@rmz/mobile-design-system';
import { ArrowUpRight, Bell, Building2, CarFront, MapPin, Siren } from 'lucide-react-native';
import { useState } from 'react';
import { Image, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { ServiceGlyph } from '../art/ServiceGlyph';
import { EMPLOYEE, MENU, ROOMS, useCampus } from '../domain';
import { CampusPass } from '../home/CampusPass';
import type { ScreenProps } from '../navigation';
import { EntryList, ScreenTitle, type Entry } from '../secondary/Elements';

export { Activity } from '../secondary/Activity';

const { colors, radii, type, stroke } = campusTheme;

export function Explore({ open }: ScreenProps) {
  const [query, setQuery] = useState('');
  const parking = useCampus((s) => s.parking);
  const order = useCampus((s) => s.order);
  const search = query.trim().toLowerCase();
  const services: (Entry & { terms: string })[] = [
    {
      id: 'order', panel: 'order', title: 'Food & drink', icon: <ServiceGlyph kind="order" />,
      detail: !order ? 'Browse menu' : order.status === 'ready' ? 'Ready for pickup' : `Track #${order.number}`,
      terms: 'cafe café indigo pickup ' + MENU.map((item) => item.name).join(' '),
    },
    {
      id: 'rooms', panel: 'room', title: 'Meeting rooms', icon: <ServiceGlyph kind="room" />,
      detail: `${ROOMS.length} rooms · ${EMPLOYEE.tower}`, terms: 'book ' + ROOMS.map((room) => room.name).join(' '),
    },
    {
      id: 'parking', panel: 'parking', title: 'Parking', icon: <ServiceGlyph kind="parking" />,
      detail: parking ? `Bay ${parking.bay}` : 'View parking', terms: 'car vehicle',
    },
    {
      id: 'visitors', panel: 'invite', title: 'Visitors', detail: 'Invite a guest',
      icon: <ServiceGlyph kind="invite" />, terms: 'reception lobby',
    },
    {
      id: 'map', panel: 'campus', title: 'Campus directory', detail: EMPLOYEE.campus,
      icon: <MapPin color={colors.ink} strokeWidth={stroke.icon} />, terms: 'map directions ' + EMPLOYEE.city,
    },
  ];
  const matches = services.filter(({ title, detail, terms }) =>
    [title, detail, terms].join(' ').toLowerCase().includes(search));
  return (
    <View style={styles.screen}>
      <ScreenTitle>Campus</ScreenTitle>
      <CampusSearch
        label="Find a place or service"
        value={query}
        onChangeText={setQuery}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
      />
      {!search && (
        <SpringPressable accessibilityLabel="Open map" radius={radii.card} style={styles.map} onPress={(event) => open('campus', event)}>
          <EditorialPhoto scene="map" />
          <View style={styles.openMap}>
            <Text style={styles.mapTitle}>Open map</Text>
            <ArrowUpRight size={18} color={colors.ink} aria-hidden />
          </View>
        </SpringPressable>
      )}
      {matches.length ? <EntryList entries={matches} open={open} /> : (
        <View style={styles.empty}>
          <Text accessibilityLiveRegion="polite" style={styles.body}>No places or services found.</Text>
          <SpecularButton label="Clear search" tone="secondary" onPress={() => setQuery('')} />
        </View>
      )}
    </View>
  );
}

export function Profile({ open }: ScreenProps) {
  const { fontScale } = useWindowDimensions();
  const unread = useCampus((s) => s.notifications.filter((item) => !item.read).length);
  const parking = useCampus((s) => s.parking);
  const active = useCampus((s) => s.sosAt !== null);
  const entries: Entry[] = [
    {
      id: 'campus', panel: 'campus', icon: <Building2 color={colors.ink} strokeWidth={stroke.icon} />,
      title: 'My workplace', detail: `${EMPLOYEE.tower} · ${EMPLOYEE.city}`,
    },
    {
      id: 'parking', panel: 'parking', icon: <CarFront color={colors.ink} strokeWidth={stroke.icon} />,
      title: 'Vehicle & parking', detail: parking?.plate,
    },
    {
      id: 'notifications', panel: 'notifications', icon: <Bell color={colors.ink} strokeWidth={stroke.icon} />,
      title: 'Notifications', detail: unread ? `${unread} unread messages` : 'All caught up',
    },
    {
      id: 'sos', panel: 'sos', icon: <Siren color={colors.danger} strokeWidth={stroke.icon} />,
      title: active ? 'SOS demo active' : 'SOS demo', detail: 'No alert will be sent',
    },
  ];
  return (
    <View style={styles.screen}>
      <ScreenTitle>Me</ScreenTitle>
      <View style={[styles.identity, fontScale > 1.35 && styles.stacked]}>
        <Image accessible={false} source={require('../../assets/priya.jpg')} style={styles.portrait} />
        <View style={styles.name}>
          <Text style={styles.nameText}>{EMPLOYEE.name}</Text>
          <Text style={styles.body}>{EMPLOYEE.company} · {EMPLOYEE.campus}</Text>
        </View>
      </View>
      <CampusPass compact onPress={(event) => open('pass', event)} />
      <EntryList entries={entries} open={open} />
      <SpringPressable accessibilityLabel="Sign out" onPress={(event) => open('signOut', event)} style={styles.link}>
        <Text style={styles.signOut}>Sign out</Text>
      </SpringPressable>
      <Text style={styles.body}>Signing out clears activity for this fictional account.</Text>
    </View>
  );
}

export function SignedOut() {
  const returnToDemo = useCampus((s) => s.returnToDemo);
  return (
    <SafeAreaView style={styles.safe}>
      <ScrollView contentContainerStyle={styles.welcome}>
        <EditorialPhoto scene="campus" style={styles.landscape} />
        <View style={styles.intro}>
          <ScreenTitle>You’re signed out</ScreenTitle>
          <Text style={styles.body}>
            Your activity has been cleared. Open a fresh demo with a fictional employee account.
          </Text>
          <SpecularButton label="Open demo" onPress={returnToDemo} />
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { gap: 14 },
  map: {
    aspectRatio: 2, backgroundColor: colors.subtle, overflow: 'hidden',
    alignItems: 'flex-end', justifyContent: 'flex-end', padding: 12,
  },
  openMap: {
    flexDirection: 'row', gap: 4, alignItems: 'center', backgroundColor: colors.white, paddingHorizontal: 12,
    paddingVertical: 8, borderRadius: radii.small,
  },
  mapTitle: { ...type.detail, fontWeight: '700', color: colors.ink, flexShrink: 1 },
  empty: { gap: 20, marginTop: 20 },
  identity: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  stacked: { flexDirection: 'column', alignItems: 'flex-start' },
  portrait: { width: 84, height: 84, borderRadius: radii.pill },
  name: { flexShrink: 1, gap: 4 },
  nameText: { ...type.heading, color: colors.ink },
  body: { ...type.detail, color: colors.muted },
  link: { minHeight: 44, alignSelf: 'flex-start', justifyContent: 'center' },
  signOut: { ...type.label, color: colors.ink, textDecorationLine: 'underline' },
  safe: { flex: 1 },
  welcome: { flexGrow: 1, justifyContent: 'center', paddingBottom: 28, gap: 30 },
  landscape: { width: '100%', aspectRatio: 1.56 },
  intro: { gap: 18, paddingHorizontal: 20 },
});
