import { campusTheme, EditorialPhoto, PassIllustration, SpringPressable } from '@rmz/mobile-design-system';
import { ChevronDown, ChevronRight, QrCode, type LucideIcon } from 'lucide-react-native';
import { StyleSheet, Text, View } from 'react-native';

import { useDisplay } from './Display';
import { useCustomerScope } from './Scope';
import { Note } from './ui';

const { colors, type, stroke, radii, spacing } = campusTheme;
export const titles = {
  pass: 'Campus pass', sos: 'Test SOS', alerts: 'Notifications', room: 'Book a space',
  order: 'Food', events: 'Events', retail: 'Shops & offers', community: 'Community',
  parking: 'Parking & EV', invite: 'Visitors', parcels: 'Parcels', repairs: 'Repairs',
  help: 'Help desk', directions: 'Directions', shuttles: 'Shuttles', lost: 'Lost & found',
  history: 'Access history', privacy: 'Privacy & data', campus: 'Headrun pilot', accessibility: 'Accessibility',
  payments: 'Payments & refunds', benefits: 'Benefits & rewards', incidents: 'Test SOS status',
  formats: 'Other pass formats', membership: 'Access review',
} as const;
export type Panel = keyof typeof titles;
export type Open = (panel: Panel, recordId?: string) => void;
type RowProps = { title: string; detail?: string; icon?: LucideIcon; go: () => void; expanded?: boolean };

export function Row({ title, detail, icon: Icon, go, expanded }: RowProps) {
  const Arrow = expanded ? ChevronDown : ChevronRight;
  return (
    <SpringPressable accessibilityLabel={[title, detail].filter(Boolean).join(', ')}
      accessibilityState={expanded === undefined ? {} : { expanded }} onPress={go} radius={0} style={styles.row}>
      {Icon && <View aria-hidden style={styles.icon}><Icon color={colors.ink} size={26} strokeWidth={stroke.icon} /></View>}
      <View style={styles.copy}>
        <Text style={styles.rowTitle}>{title}</Text>
        {detail && <Note>{detail}</Note>}
      </View>
      <Arrow aria-hidden size={21} color={colors.ink} />
    </SpringPressable>
  );
}

export function PassLink({ open, compact = false }: { open: Open; compact?: boolean }) {
  const { scale, contrast, reduceTransparency } = useDisplay();
  const { canRequestPass } = useCustomerScope();
  if (!canRequestPass) {
    return <Row title="Check pass access" detail="Pilot QR unavailable" icon={QrCode} go={() => open('membership')} />;
  }
  const solid = scale > 1 || contrast || reduceTransparency;
  return (
    <SpringPressable accessibilityLabel="Show pass" accessibilityHint="Open your temporary pilot campus pass"
      radius={radii.card} onPress={() => open('pass')} style={[styles.pass, solid ? styles.accessible : compact ? styles.strip : styles.hero]}>
      {solid ? null : compact ? <View aria-hidden style={styles.building}><PassIllustration /></View> : (
        <>
          <EditorialPhoto scene="campus" testID="customer-campus-photo" shade />
          <View style={styles.badge}>
            <View aria-hidden style={styles.dot} />
            <Text style={styles.badgeText}>Pilot access</Text>
          </View>
        </>
      )}
      <View style={styles.passLine}>
        <Text style={[styles.passTitle, compact && !solid && styles.stripTitle]}>Campus pass</Text>
        <View aria-hidden style={styles.code}>
          <QrCode size={compact ? 24 : 30} strokeWidth={2.4} color={colors.ink} />
        </View>
      </View>
    </SpringPressable>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row', alignItems: 'center', gap: spacing.lg, minHeight: 52, paddingVertical: 11,
    borderBottomWidth: stroke.rule, borderBottomColor: colors.rule,
  },
  rowTitle: { ...type.label, color: colors.ink },
  icon: { width: 34, alignItems: 'center' },
  copy: { flex: 1, gap: 2 },
  pass: { overflow: 'hidden', backgroundColor: colors.ink, paddingHorizontal: spacing.lg, paddingVertical: spacing.md },
  hero: { width: '100%', aspectRatio: 1.36, justifyContent: 'space-between' },
  strip: { minHeight: 72, justifyContent: 'center' },
  accessible: { minHeight: 98, justifyContent: 'center' },
  building: { ...StyleSheet.absoluteFill, left: '42%', right: '14%' },
  passLine: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
  passTitle: { ...type.title, fontSize: 28, fontWeight: '700', flexShrink: 1, color: colors.onInk },
  stripTitle: { ...type.heading, fontSize: 21 },
  code: { borderRadius: radii.small, backgroundColor: colors.lime, padding: 7 },
  badge: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  dot: { width: 12, height: 12, borderRadius: radii.pill, backgroundColor: colors.lime },
  badgeText: { ...type.detail, fontWeight: '600', color: colors.onInk },
});
