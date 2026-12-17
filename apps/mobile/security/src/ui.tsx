import { campusTheme, SpecularButton } from '@rmz/mobile-design-system';
import { ApiError } from '@rmz/api-clients';
import type { ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { LucideIcon } from 'lucide-react-native';

export const { colors, spacing } = campusTheme;
const { radii, stroke, type } = campusTheme;

export function Action({ label, onPress, disabled, icon: Icon, tone = 'accent', name }: {
  label: string; onPress(): void; disabled?: boolean; icon?: LucideIcon;
  tone?: 'accent' | 'quiet' | 'urgent'; name?: string;
}) {
  const color = disabled ? colors.muted : tone === 'quiet' ? colors.ink : colors.onInk;
  return (
    <SpecularButton label={label} accessibilityLabel={name ?? label} disabled={disabled} onPress={onPress}
      tone={tone === 'urgent' ? 'danger' : tone === 'quiet' ? 'secondary' : 'primary'}
      icon={Icon && <Icon size={22} strokeWidth={stroke.icon} color={color} />} />
  );
}

export function Panel({ title, icon: Icon, urgent, children }: {
  title: string; icon: LucideIcon; urgent?: boolean; children: ReactNode;
}) {
  return (
    <View style={[styles.panel, urgent && styles.emergency]}>
      <View style={styles.row}>
        <View aria-hidden><Icon size={24} strokeWidth={stroke.icon} color={urgent ? colors.danger : colors.ink} /></View>
        <Text accessibilityRole="header" style={[styles.heading, urgent && styles.alert]}>{title}</Text>
      </View>
      {children}
    </View>
  );
}

export function Notice({ children, error }: { children: ReactNode; error?: boolean }) {
  return (
    <Text accessibilityLiveRegion={error ? 'assertive' : 'polite'} accessibilityRole={error ? 'alert' : undefined}
      style={[styles.body, error && styles.alert]}>{children}</Text>
  );
}

export function problem(error: unknown): string {
  if (!(error instanceof ApiError)) return 'Unable to verify. Contact the control room.';
  const messages: Partial<Record<ApiError['code'], string>> = {
    FORBIDDEN: 'Access denied. Check your assignment with the control room.',
    VERSION_CONFLICT: 'The record changed. Refresh and review before continuing.',
    CONFLICT: 'This action is no longer available. Refresh to check the result.',
    EXPIRED: 'Verification expired. Request a fresh scan.',
    UNAVAILABLE: 'Connection unavailable. Use the staffed procedure.',
  };
  const message = messages[error.code] ?? error.message;
  return message + ' Reference ' + error.correlationId + '.';
}

export function Loading({ error, refetch }: { error: unknown; refetch(): Promise<unknown> }) {
  if (!error) return <Notice>Checking current assignment…</Notice>;
  return <><Notice error>{problem(error)}</Notice><Action tone="quiet" label="Try again"
    onPress={() => { void refetch().catch(() => {}); }} /></>;
}

export function time(instant: string): string {
  return new Date(instant).toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true,
  }) + ' IST';
}

export const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.paper },
  bar: { backgroundColor: colors.paper, paddingVertical: spacing.sm, justifyContent: 'space-between',
    borderBottomColor: colors.rule, borderBottomWidth: stroke.rule },
  page: { width: '100%', alignSelf: 'center', maxWidth: 1120, gap: spacing.xxl,
    paddingHorizontal: spacing.xl, paddingTop: spacing.sm, paddingBottom: spacing.xxxl * 2 },
  panel: { gap: spacing.lg, paddingVertical: spacing.lg, borderTopWidth: stroke.rule, borderColor: colors.rule },
  emergency: { borderWidth: stroke.control, borderRadius: radii.card, paddingHorizontal: spacing.lg,
    backgroundColor: colors.dangerSoft, borderColor: colors.danger },
  column: { flexGrow: 1, flexShrink: 1, flexBasis: 340, gap: spacing.sm, minWidth: 0, maxWidth: '100%' },
  row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.md },
  columns: { alignItems: 'flex-start', gap: spacing.xxxl },
  rule: { borderTopWidth: stroke.rule, borderColor: colors.rule, paddingTop: spacing.md, gap: spacing.sm },
  grow: { flexGrow: 1, flexShrink: 1, minWidth: 0, gap: spacing.xs },
  heading: { ...type.heading, color: colors.ink, flexShrink: 1 },
  title: { ...type.display, color: colors.ink, flexShrink: 1 },
  eyebrow: { ...type.label, color: colors.danger },
  body: { ...type.body, color: colors.ink, flexShrink: 1 },
  muted: { ...type.detail, color: colors.muted, flexShrink: 1 },
  alert: { color: colors.danger },
  success: { color: colors.success },
});
