import { useEffect, useRef, type ComponentRef, type ReactNode } from 'react';
import { AccessibilityInfo, Platform, StyleSheet, Text, View } from 'react-native';
import { CampusField, campusTheme, SpecularButton } from '@rmz/mobile-design-system';
import { ApiError } from '@rmz/api-clients';

export const { colors, spacing, stroke } = campusTheme;
const { radii, type } = campusTheme;
export const { success, warning } = colors;
export const styles = StyleSheet.create({
  screen: { flex: 1, minHeight: 0, backgroundColor: colors.paper },
  desk: { width: '100%', maxWidth: 1190, alignSelf: 'center', flex: 1, minHeight: 0, paddingHorizontal: spacing.xl },
  public: { flexGrow: 1, justifyContent: 'center', padding: spacing.xl },
  cover: { width: '100%', maxWidth: 480, alignSelf: 'center', gap: spacing.xl },
  header: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.md,
    paddingVertical: spacing.lg, borderBottomWidth: stroke.rule, borderBottomColor: colors.rule },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.sm },
  stack: { gap: spacing.md },
  section: { paddingVertical: spacing.xl, gap: spacing.lg },
  panel: { borderColor: colors.rule, borderTopWidth: stroke.rule, paddingVertical: spacing.lg, gap: spacing.lg },
  inside: { backgroundColor: colors.subtle, borderRadius: radii.small, padding: spacing.lg, gap: spacing.sm },
  stretch: { flex: 1, minWidth: 140, gap: spacing.xs },
  item: { gap: spacing.sm, paddingHorizontal: spacing.sm },
  selected: { borderColor: colors.ink, backgroundColor: colors.subtle, borderLeftWidth: stroke.focus },
  safety: { borderTopColor: colors.rule, borderTopWidth: stroke.rule, paddingTop: spacing.lg },
  badge: { ...type.label, color: colors.ink, flexShrink: 1 },
  hero: { ...type.display, color: colors.ink },
  title: { ...type.title, color: colors.ink },
  heading: { ...type.heading, color: colors.ink, flexShrink: 1 },
  text: { ...type.body, color: colors.ink },
  meta: { ...type.detail, color: colors.muted, flexShrink: 1 },
});

export function Action({ label, selected, disabled, onPress, icon }: {
  label: string; selected?: boolean; disabled?: boolean; onPress(): void; icon?: ReactNode;
}) {
  return <SpecularButton label={label} icon={icon} compact selected={selected} tone="secondary"
    disabled={disabled} onPress={onPress} />;
}

export function Notes({ label, value, onChange, disabled }: {
  label: string; value: string; onChange(value: string): void; disabled: boolean;
}) {
  return <CampusField multiline label={label} maxLength={1000} editable={!disabled} value={value}
    autoComplete="off" importantForAutofill="no" onChangeText={onChange} />;
}

export function Status({ children, alert = false }: { children: ReactNode; alert?: boolean }) {
  return <Text style={[styles.text, { color: alert ? warning : colors.muted }]} accessibilityLiveRegion="polite"
    accessibilityRole={alert ? 'alert' : undefined}>{children}</Text>;
}

/** Move focus on a change of view, never on a background queue refresh. */
export function Heading({ children, focus = true }: { children: ReactNode; focus?: boolean }) {
  const title = useRef<ComponentRef<typeof Text>>(null);
  useEffect(() => {
    const target = title.current;
    if (!focus || !target?.focus) return;
    target.focus();
    if (Platform.OS !== 'web') AccessibilityInfo.sendAccessibilityEvent(target, 'focus');
  }, [focus]);
  return <Text ref={title} accessible accessibilityRole="header" style={styles.title}>{children}</Text>;
}

export function ReadError({ error, retry }: { error: Error | null; retry(): Promise<unknown> }) {
  const denial = error instanceof ApiError && ['FORBIDDEN', 'NOT_FOUND', 'EXPIRED'].includes(error.code);
  return (
    <View style={styles.panel}>
      <Status alert>{denial ? 'This work is unavailable on your duty. Check with your shift lead.' :
        'Unable to verify this work. Check your connection and refresh.'}
        {error instanceof ApiError ? ' Reference ' + error.correlationId : ''}</Status>
      {!denial && <Action label="Try again" onPress={() => { void retry().catch(() => {}); }} />}
    </View>
  );
}
