import { CampusBrand, campusTheme, SpringPressable } from '@rmz/mobile-design-system';
import { Bell, ChevronDown, QrCode } from 'lucide-react-native';
import { memo } from 'react';
import { type GestureResponderEvent, StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import { EMPLOYEE, useCampus } from '../domain';
import type { ScreenProps } from '../navigation';

const { colors, radii, type } = campusTheme;

export function SosAction({ onPress, dark }: { onPress: (event: GestureResponderEvent) => void; dark?: boolean }) {
  const active = useCampus((s) => s.sosAt !== null);
  const danger = dark ? colors.dangerOnInk : colors.danger;
  return (
    <SpringPressable
      radius={radii.small}
      accessibilityLabel={active ? 'SOS demo active' : 'SOS demo'}
      onPress={onPress}
      style={styles.sos}
    >
      <View style={[styles.outline, { borderColor: danger }, active && { backgroundColor: danger }]}>
        <Text style={[styles.emergency, { color: active ? (dark ? colors.ink : colors.white) : danger }]}>SOS</Text>
      </View>
    </SpringPressable>
  );
}

type HeaderProps = Pick<ScreenProps, 'open'> & {
  top: number;
  inset: number;
  showPass: boolean;
  hasPassCard: boolean;
};

export const CampusHeader = memo(function CampusHeader({ top, inset, open, showPass, hasPassCard }: HeaderProps) {
  const { width } = useWindowDimensions();
  const unread = useCampus((s) => s.notifications.filter((item) => !item.read).length);
  return (
    <View style={[styles.row, { paddingTop: top + 8, paddingHorizontal: inset }]}>
      <SpringPressable
        radius={radii.small}
        onPress={(event) => open('campus', event)}
        accessibilityLabel={`Your campus, ${EMPLOYEE.campus}`}
        style={styles.identity}
      >
        <CampusBrand
          label={EMPLOYEE.campus.replace(/^RMZ /, '')}
          trailing={(!showPass || width >= 350) && <ChevronDown color={colors.ink} size={16} />}
        />
      </SpringPressable>
      {showPass && (
        <SpringPressable
          accessibilityLabel={hasPassCard ? 'Show campus pass in header' : 'Show campus pass'}
          style={styles.icon}
          onPress={(event) => open('pass', event)}
        >
          <QrCode color={colors.ink} size={22} strokeWidth={1.75} />
        </SpringPressable>
      )}
      <SpringPressable
        accessibilityLabel={unread ? `Notifications, ${unread} unread` : 'Notifications'}
        onPress={(event) => open('notifications', event)}
        style={styles.icon}
      >
        <Bell color={colors.ink} size={22} strokeWidth={1.75} />
        {unread > 0 && <View aria-hidden style={styles.dot} />}
      </SpringPressable>
      <SosAction onPress={(event) => open('sos', event)} />
    </View>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', paddingBottom: 8, backgroundColor: colors.paper },
  identity: { flex: 1, minWidth: 0, minHeight: 44, justifyContent: 'center' },
  icon: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  dot: {
    position: 'absolute', width: 10, height: 10, borderRadius: radii.pill, right: 9, top: 8,
    backgroundColor: colors.ink, borderColor: colors.paper, borderWidth: 1.5,
  },
  sos: { minHeight: 44, minWidth: 48, justifyContent: 'center', alignItems: 'center' },
  outline: { borderWidth: 1.25, borderRadius: radii.small, paddingHorizontal: 7, paddingVertical: 3 },
  emergency: { ...type.detail, fontWeight: '700' },
});
