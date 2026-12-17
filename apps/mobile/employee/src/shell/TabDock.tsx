import { campusTheme, SpringPressable } from '@rmz/mobile-design-system';
import { Building2, Clock3, Sun, UserRound } from 'lucide-react-native';
import { memo } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { ScreenProps, Tab } from '../navigation';

const tabs = [
  { key: 'home', name: 'Today', Icon: Sun },
  { key: 'explore', name: 'Campus', Icon: Building2 },
  { key: 'activity', name: 'Activity', Icon: Clock3 },
  { key: 'profile', name: 'Me', Icon: UserRound },
] as const;

const { colors, type, radii } = campusTheme;

type DockProps = Pick<ScreenProps, 'navigate'> & {
  tab: Tab;
  bottom: number;
  inset: number;
};

export const TabDock = memo(function TabDock({ tab, bottom, inset, navigate }: DockProps) {
  return (
    <View
      accessibilityRole="tablist"
      accessibilityLabel="Main navigation"
      style={[styles.row, { paddingHorizontal: inset, paddingBottom: bottom }]}
    >
      {tabs.map(({ key, name, Icon }) => {
        const active = key === tab;
        return (
          <SpringPressable
            key={key}
            radius={radii.small}
            accessibilityRole="tab"
            accessibilityLabel={name}
            accessibilityState={{ selected: active }}
            aria-selected={active}
            style={styles.tab}
            onPress={() => navigate(key)}
          >
            <View aria-hidden>
              <Icon
                size={24}
                color={colors.ink}
                strokeWidth={active ? 2.35 : 1.65}
                fill={active && (key === 'home' || key === 'profile') ? colors.ink : 'none'}
              />
            </View>
            <Text style={[styles.label, active && styles.selected]}>{name}</Text>
          </SpringPressable>
        );
      })}
    </View>
  );
});

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row', borderTopColor: colors.rule, borderTopWidth: StyleSheet.hairlineWidth,
    backgroundColor: colors.white, paddingTop: 6,
  },
  tab: { flex: 1, minHeight: 50, alignItems: 'center', justifyContent: 'center', gap: 3 },
  label: { ...type.caption, textAlign: 'center', color: colors.ink, fontWeight: '500' },
  selected: { fontWeight: '800' },
});
