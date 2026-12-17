import type { LucideIcon } from 'lucide-react-native';
import type { ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { PassIllustration } from './PassIllustration';
import { campusTheme } from './theme/glass_tokens';

const { colors, radii, spacing, stroke, type } = campusTheme;

export function CampusBrand({ label, trailing }: { label: string; trailing?: ReactNode }) {
  return (
    <View style={styles.brand}>
      <Text style={styles.wordmark}>RMZ</Text>
      <View style={styles.identity}>
        <Text style={styles.label}>{label}</Text>
        {trailing}
      </View>
    </View>
  );
}

/** Decorative masthead for operational sign-in and shift locks. */
export function CampusBanner({ icon: Icon }: { icon: LucideIcon }) {
  return (
    <View aria-hidden pointerEvents="none" style={styles.banner}>
      <View style={styles.elevation}><PassIllustration /></View>
      <View style={styles.mark}>
        <Icon color={colors.lime} size={32} strokeWidth={stroke.icon} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  brand: { flexDirection: 'row', flexShrink: 1, alignItems: 'center', gap: spacing.md, flexWrap: 'wrap' },
  wordmark: { ...type.heading, color: colors.ink, fontWeight: '900', letterSpacing: -1.2 },
  identity: {
    flexDirection: 'row', flexShrink: 1, alignItems: 'center', gap: spacing.xs,
    paddingStart: spacing.md, borderStartWidth: stroke.rule, borderStartColor: colors.ink,
  },
  label: { ...type.detail, fontWeight: type.label.fontWeight, color: colors.ink, flexShrink: 1 },
  banner: { width: '100%', aspectRatio: 3, borderRadius: radii.card, overflow: 'hidden', backgroundColor: colors.ink },
  elevation: { ...StyleSheet.absoluteFill, left: '15%' },
  mark: { position: 'absolute', top: spacing.md, left: spacing.md },
});
