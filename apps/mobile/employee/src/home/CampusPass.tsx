import {
  campusTheme, EditorialPhoto, PassIllustration, SpringPressable, useGlassPreferences,
} from '@rmz/mobile-design-system';
import { QrCode } from 'lucide-react-native';
import { type GestureResponderEvent, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { FRAME_WIDTH } from '../shell/layout';

const { colors, radii, type } = campusTheme;

export function CampusPass({ onPress, compact = false }: { onPress: (event: GestureResponderEvent) => void; compact?: boolean }) {
  const { reduceTransparency } = useGlassPreferences();
  const { width, height, fontScale } = useWindowDimensions();
  const minHeight = compact ? 76 : Math.max(178, Math.min(height * 0.33, (Math.min(width, FRAME_WIDTH) - 32) * 0.73));
  const solid = !compact && (reduceTransparency || fontScale > 1.15);
  return (
    <SpringPressable
      accessibilityLabel="Show campus pass"
      accessibilityHint="Demo only. No gate access."
      onPress={onPress}
      radius={radii.card}
      style={[styles.pass, { minHeight }, compact && styles.compact]}
    >
      {compact ? (
        <View aria-hidden style={styles.facade}><PassIllustration /></View>
      ) : (
        <>
          <View aria-hidden style={styles.art}>
            <EditorialPhoto scene="campus" shade={!solid} testID="campus-landscape" />
          </View>
          <View style={[styles.badge, solid && styles.solid]}>
            <View style={styles.dot} />
            <Text style={styles.active}>Active</Text>
          </View>
        </>
      )}
      <View style={[styles.footer, solid && styles.solid]}>
        <Text style={[styles.title, compact && styles.small]}>Campus pass</Text>
        <View aria-hidden testID="pass-glyph" style={styles.glyph}>
          <QrCode size={30} color={colors.ink} strokeWidth={2.4} />
        </View>
      </View>
    </SpringPressable>
  );
}

const styles = StyleSheet.create({
  pass: {
    backgroundColor: colors.ink, overflow: 'hidden', justifyContent: 'space-between', gap: 34,
  },
  compact: { justifyContent: 'center' },
  art: { ...StyleSheet.absoluteFill },
  facade: { position: 'absolute', right: 10, bottom: 0, width: '53%', aspectRatio: 2.6 },
  badge: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingVertical: 12 },
  dot: { width: 11, height: 11, borderRadius: radii.pill, backgroundColor: colors.lime },
  active: { ...type.detail, fontWeight: '600', color: colors.onInk },
  footer: {
    flexDirection: 'row', paddingVertical: 12, paddingHorizontal: 16, gap: 8,
    alignItems: 'center', justifyContent: 'space-between',
  },
  solid: { backgroundColor: colors.ink },
  title: { ...type.heading, color: colors.onInk, flexShrink: 1 },
  small: { ...type.label, color: colors.onInk, backgroundColor: colors.ink },
  glyph: { backgroundColor: colors.lime, borderRadius: radii.small, padding: 6 },
});
