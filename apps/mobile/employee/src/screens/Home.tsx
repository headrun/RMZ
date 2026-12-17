import { campusTheme, SpringPressable } from '@rmz/mobile-design-system';
import { CalendarDays, MapPin, UserRoundPlus, Utensils } from 'lucide-react-native';
import { StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import { campusGreeting, EMPLOYEE, useNow } from '../domain';
import { CampusPass } from '../home/CampusPass';
import { LiveActivity } from '../home/LiveActivity';
import type { ScreenProps } from '../navigation';
import { SectionTitle } from '../secondary/Elements';

const { colors, type, radii } = campusTheme;
const actions = [
  { kind: 'order', label: 'Food', Icon: Utensils },
  { kind: 'room', label: 'Book', Icon: CalendarDays },
  { kind: 'invite', label: 'Invite', Icon: UserRoundPlus },
  { kind: 'campus', label: 'Map', Icon: MapPin },
] as const;

function QuickActions({ open }: Pick<ScreenProps, 'open'>) {
  const { width, fontScale } = useWindowDimensions();
  const twoColumns = width < 310 || fontScale > 1.35;
  return (
    <View style={styles.actions}>
      {actions.map(({ kind, label, Icon }) => (
        <SpringPressable
          key={kind}
          accessibilityLabel={label}
          onPress={(event) => open(kind, event)}
          radius={radii.small}
          style={[styles.action, twoColumns && styles.wideAction]}
        >
          <Icon size={27} strokeWidth={campusTheme.stroke.icon} color={colors.ink} aria-hidden />
          <Text style={styles.label}>{label}</Text>
        </SpringPressable>
      ))}
    </View>
  );
}

function Greeting() {
  const hour = campusGreeting(useNow(60_000)).replace('Good ', '');
  const { width } = useWindowDimensions();
  return (
    <Text accessibilityRole="header" style={[styles.title, width < 360 && styles.narrowTitle]}>
      {hour[0].toUpperCase() + hour.slice(1)}, {EMPLOYEE.firstName}
    </Text>
  );
}

export function Home({ open, navigate }: ScreenProps) {
  return (
    <>
      <Greeting />
      <CampusPass onPress={(event) => open('pass', event)} />
      <QuickActions open={open} />
      <View style={styles.section}>
        <SectionTitle>Up next</SectionTitle>
        <SpringPressable accessibilityLabel="See all activity" onPress={() => navigate('activity')} style={styles.link}>
          <Text style={styles.more}>See all</Text>
        </SpringPressable>
      </View>
      <LiveActivity open={open} navigate={navigate} />
    </>
  );
}

const styles = StyleSheet.create({
  title: { ...type.display, color: colors.ink, marginBottom: 18 },
  narrowTitle: { ...type.title },
  actions: {
    flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', rowGap: 12,
    borderBottomWidth: campusTheme.stroke.rule, borderBottomColor: colors.rule, paddingVertical: 16,
  },
  action: { width: '24%', minHeight: 60, alignItems: 'center', justifyContent: 'center', gap: 7, backgroundColor: colors.paper },
  wideAction: { width: '48%' },
  label: { ...type.detail, fontWeight: '500', color: colors.ink, textAlign: 'center' },
  section: {
    marginTop: 6, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', columnGap: 8,
  },
  link: { minHeight: 44, paddingLeft: 8, justifyContent: 'center' },
  more: { ...type.detail, fontWeight: '600', color: colors.ink, textDecorationLine: 'underline' },
});
