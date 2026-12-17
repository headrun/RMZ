import type { ReactNode } from 'react';
import { StyleSheet, Text, View, type PressableProps, type StyleProp, type ViewStyle } from 'react-native';

import { SpringPressable } from './SpringPressable';
import { campusTheme } from './theme/glass_tokens';

const { actions, radii, spacing, stroke, target, type } = campusTheme;

export type SpecularButtonProps = {
  label: string;
  onPress: NonNullable<PressableProps['onPress']>;
  icon?: ReactNode;
  tone?: Exclude<keyof typeof actions, 'disabled'>;
  compact?: boolean;
  disabled?: boolean;
  /** When supplied, the control represents a choice within a group. */
  selected?: boolean;
  style?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  testID?: string;
};

/** Shared, opaque action. The public name remains compatible with existing app imports. */
export function SpecularButton({
  label, onPress, icon, tone = 'primary', compact = false, disabled = false, selected, style,
  accessibilityLabel = label, accessibilityHint, testID,
}: SpecularButtonProps) {
  const appearance = selected === undefined ? tone : selected ? 'primary' : 'secondary';
  const face = disabled ? actions.disabled : actions[appearance];
  const sos = appearance === 'sos' || appearance === 'sosOnInk';
  return (
    <SpringPressable
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={selected === undefined ? undefined : { selected }}
      disabled={disabled}
      onPress={onPress}
      testID={testID}
      radius={sos ? radii.small : radii.button}
      style={[
        styles.button,
        compact && styles.compact,
        sos && styles.sos,
        style,
        { backgroundColor: face.face, borderColor: face.edge },
      ]}
    >
      {icon != null && <View aria-hidden>{icon}</View>}
      <Text style={[styles.label, compact && styles.compactLabel, sos && styles.emphasis, { color: face.label }]}>
        {label}
      </Text>
    </SpringPressable>
  );
}

const styles = StyleSheet.create({
  button: {
    minHeight: target.standard,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    borderWidth: stroke.control,
  },
  compact: { minHeight: target.minimum, paddingHorizontal: spacing.lg, paddingVertical: spacing.sm },
  sos: { minHeight: target.minimum, paddingHorizontal: spacing.sm, paddingVertical: spacing.xs },
  label: { ...type.label, textAlign: 'center', flexShrink: 1 },
  compactLabel: { ...type.detail, fontWeight: type.label.fontWeight },
  emphasis: { fontWeight: type.heading.fontWeight },
});
