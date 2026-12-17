import { useState, type ReactNode } from 'react';
import { StyleSheet, Text, View, type TextInputProps } from 'react-native';
import { CampusField, campusTheme, SpecularButton } from '@rmz/mobile-design-system';
import { ApiError } from '@rmz/api-clients';

export const { colors, spacing, stroke, target } = campusTheme;
const { type } = campusTheme;
export const styles = StyleSheet.create({
  page: { flex: 1, minHeight: 0, backgroundColor: colors.paper },
  public: { flexGrow: 1, justifyContent: 'center', padding: spacing.xl },
  cover: { alignSelf: 'center', width: '100%', maxWidth: 480, gap: spacing.xl },
  wrap: { flexGrow: 1, width: '100%', maxWidth: 1120, alignSelf: 'center', paddingHorizontal: spacing.xl },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.md },
  workspace: { flexGrow: 1, flexBasis: 0 },
  bar: { justifyContent: 'space-between', paddingVertical: spacing.lg },
  tabs: { paddingVertical: spacing.lg, gap: spacing.sm },
  stack: { gap: spacing.md },
  grow: { flex: 1, minWidth: 160, gap: spacing.xs },
  card: { paddingVertical: spacing.lg, gap: spacing.md, borderColor: colors.rule, borderTopWidth: stroke.rule },
  kicker: { ...type.label, color: colors.ink, flexShrink: 1 },
  title: { ...type.display, color: colors.ink },
  heading: { ...type.heading, color: colors.ink, flexShrink: 1 },
  text: { ...type.body, color: colors.ink, flexShrink: 1 },
  muted: { ...type.detail, color: colors.muted, flexShrink: 1 },
  warn: { ...type.label, color: colors.warning, flexShrink: 1 },
  ok: { ...type.label, color: colors.success, flexShrink: 1 },
});

export function Choice({ label, onPress, selected, disabled = false, name = label }: {
  label: string; onPress(): void; selected?: boolean; disabled?: boolean; name?: string;
}) {
  return <SpecularButton label={label} compact tone="secondary" selected={selected}
    disabled={disabled} onPress={onPress} accessibilityLabel={name} />;
}

export function Field({ label, ...props }: { label: string } & TextInputProps) {
  return <CampusField label={label} autoCapitalize="none" autoCorrect={false}
    autoComplete="off" importantForAutofill="no" {...props} />;
}

export function ReadState({ query, empty, children }: {
  query: { isError: boolean; isPending: boolean; error: Error | null; refetch(): Promise<unknown> };
  empty?: string; children?: ReactNode;
}) {
  if (query.isPending) return <Text accessibilityLiveRegion="polite" style={styles.muted}>Loading…</Text>;
  if (query.isError) {
    const denied = query.error instanceof ApiError && ['FORBIDDEN', 'UNAUTHENTICATED'].includes(query.error.code);
    return <View style={styles.stack}>
      <Text accessibilityRole="alert" style={styles.warn}>{denied
        ? 'Access denied. Check your duty with the shift lead.'
        : 'Could not refresh this section. Check the connection.'}</Text>
      {!denied && <Choice label="Try again" onPress={() => void query.refetch().catch(() => {})} />}
    </View>;
  }
  if (empty) return <Text style={styles.muted}>{empty}</Text>;
  return children;
}

export function usePages() {
  const [history, change] = useState<string[]>([]);
  return {
    cursor: history.at(-1),
    controls(next?: string | null) {
      return (
        <View style={styles.row}>
          {history.length > 0 && <Choice label="Previous page" onPress={() => change(history.slice(0, -1))} />}
          {next && <Choice label="Next page" onPress={() => change([...history, next])} />}
        </View>
      );
    },
  };
}

export const time = (instant: string) => new Date(instant).toLocaleTimeString('en-IN',
  { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
