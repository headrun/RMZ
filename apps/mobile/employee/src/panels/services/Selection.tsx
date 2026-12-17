import { campusTheme, SpringPressable } from '@rmz/mobile-design-system';
import { Check } from 'lucide-react-native';
import type { ReactNode } from 'react';
import { Platform, StyleSheet, Text, useWindowDimensions, View } from 'react-native';

const { colors, radii, type, stroke } = campusTheme;

interface SelectionProps {
  label: string;
  selected: boolean;
  onPress: () => void;
  disabled?: boolean;
  children: ReactNode;
}

export function Selection({ label, selected, onPress, disabled, children }: SelectionProps) {
  return (
    <SpringPressable
      accessibilityLabel={label}
      accessibilityState={{ selected }}
      aria-pressed={Platform.OS === 'web' ? selected : undefined}
      disabled={disabled}
      onPress={onPress}
      radius={radii.small}
      style={[styles.target, selected && styles.selected, disabled && styles.disabled]}
    >
      {children}
    </SpringPressable>
  );
}

interface OptionProps extends SelectionProps {
  title: string;
  detail: string;
  price?: number;
}

export function Option({ title, detail, price, children, label, selected, disabled, onPress }: OptionProps) {
  const { fontScale } = useWindowDimensions();
  return (
    <SpringPressable
      accessibilityLabel={label}
      accessibilityState={{ selected }}
      aria-pressed={Platform.OS === 'web' ? selected : undefined}
      disabled={disabled}
      onPress={onPress}
      radius={0}
      style={styles.row}
    >
      {fontScale <= 1.4 && <View aria-hidden style={styles.avatar}>{children}</View>}
      <View style={styles.copy}>
        <View style={styles.heading}>
          <Text style={styles.name}>{title}</Text>
          {price != null && <Text style={[styles.name, styles.price]}>₹{price}</Text>}
        </View>
        <Text style={styles.detail}>{detail}</Text>
      </View>
      <View aria-hidden style={[styles.indicator, selected && styles.chosen]}>
        {selected && <Check size={15} strokeWidth={3} color={colors.lime} />}
      </View>
    </SpringPressable>
  );
}

const styles = StyleSheet.create({
  target: {
    minHeight: 52, flexGrow: 1, justifyContent: 'center', backgroundColor: colors.paper,
    borderWidth: stroke.control, borderColor: colors.border,
  },
  selected: { backgroundColor: colors.ink, borderColor: colors.ink },
  disabled: { backgroundColor: colors.subtle, borderColor: colors.rule },
  row: {
    flexDirection: 'row', alignItems: 'center', paddingVertical: 14, gap: 14,
    borderBottomWidth: stroke.rule, borderBottomColor: colors.rule,
  },
  avatar: {
    minWidth: 40, minHeight: 40, alignItems: 'center', justifyContent: 'center',
    backgroundColor: colors.subtle, borderRadius: radii.pill,
  },
  copy: { flex: 1, gap: 2 },
  heading: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 6, justifyContent: 'space-between' },
  name: { ...type.label, flexShrink: 1, color: colors.ink },
  detail: { ...type.detail, color: colors.muted },
  price: { fontVariant: ['tabular-nums'] },
  indicator: {
    width: 22, height: 22, borderRadius: radii.pill, borderWidth: 1.5, borderColor: colors.border,
    alignItems: 'center', justifyContent: 'center',
  },
  chosen: { borderColor: colors.ink, backgroundColor: colors.ink },
});
