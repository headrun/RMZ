import { useEffect, useRef, type ReactNode, type ComponentRef } from 'react';
import { AccessibilityInfo, Platform, StyleSheet, Text, View } from 'react-native';
import { campusTheme, SpecularButton } from '@rmz/mobile-design-system';
import { ApiError } from '@rmz/api-clients';

export const { colors, stroke } = campusTheme;
const { spacing, radii, type } = campusTheme;

/** Reorient focus when a task opens or returns from a disclosure, never on a poll. */
export function Heading({ children, focus = true }: { children: ReactNode; focus?: boolean }) {
  const node = useRef<ComponentRef<typeof Text>>(null);
  useEffect(() => {
    if (!focus || !node.current) return;
    if (Platform.OS === 'web') node.current.focus();
    else AccessibilityInfo.sendAccessibilityEvent(node.current, 'focus');
  }, [focus]);
  return <Text accessible ref={node} accessibilityRole="header" style={s.title}>{children}</Text>;
}

export function Notice({ children }: { children: string }) {
  useEffect(() => {
    if (Platform.OS === 'ios') AccessibilityInfo.announceForAccessibility(children);
  }, [children]);
  return <Text accessibilityLiveRegion="polite" style={s.notice}>{children}</Text>;
}

export function Issue({ error, retry }: { error?: Error | null; retry: () => void }) {
  return (
    <View style={s.card}>
      <Heading>Delivery unavailable</Heading>
      <Notice>{error instanceof ApiError ? error.message + ' Reference ' + error.correlationId
        : 'We could not verify your current delivery. Check with your dispatcher before continuing.'}</Notice>
      <SpecularButton label="Refresh delivery" tone="secondary" onPress={retry} />
    </View>
  );
}

export const s = StyleSheet.create({
  page: { flex: 1, minHeight: 0, backgroundColor: colors.paper },
  content: {
    padding: spacing.xl, paddingBottom: spacing.xxxl * 2, flexGrow: 1, gap: spacing.xl,
    width: '100%', maxWidth: 600, alignSelf: 'center',
  },
  centered: { justifyContent: 'center', maxWidth: 480 + spacing.xl * 2, paddingBottom: spacing.xl },
  header: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between',
    gap: spacing.md },
  textBlock: { flexShrink: 1, gap: spacing.xs },
  title: { ...type.display, color: colors.ink },
  heading: { ...type.heading, color: colors.ink, flexShrink: 1 },
  label: { ...type.detail, color: colors.muted },
  body: { ...type.body, color: colors.ink },
  card: { borderTopColor: colors.rule, borderTopWidth: stroke.rule, paddingTop: spacing.xl, gap: spacing.lg },
  stack: { gap: spacing.md },
  notice: { ...type.body, color: colors.ink },
  eyebrow: { ...type.label, color: colors.success },
  destination: { backgroundColor: colors.ink, padding: spacing.xl, borderRadius: radii.card, gap: spacing.sm },
  destinationHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  destinationLabel: { ...type.label, color: colors.onInk, flexShrink: 1 },
  floor: { ...type.body, color: colors.mutedOnInk },
  stop: { ...type.title, color: colors.onInk },
  divider: { borderTopColor: colors.rule, borderTopWidth: stroke.rule, paddingTop: spacing.lg, gap: spacing.md },
});
