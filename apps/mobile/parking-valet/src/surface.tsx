import type { ReactElement, ReactNode } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { FlashList } from '@shopify/flash-list';
import { campusTheme, SpecularButton } from '@rmz/mobile-design-system';

export const { colors, radii, stroke } = campusTheme;
const { spacing, type, target } = campusTheme;
export const ui = StyleSheet.create({
  safe: { flex: 1, minHeight: 0, backgroundColor: colors.paper },
  scroll: { flexGrow: 1, padding: spacing.xl, paddingBottom: spacing.xxxl * 2 },
  centered: { justifyContent: 'center', paddingBottom: spacing.xl },
  frame: { width: '100%', maxWidth: 1120, alignSelf: 'center', gap: spacing.xxl },
  entry: { maxWidth: 480, alignSelf: 'center', width: '100%', gap: spacing.xl },
  card: { paddingVertical: spacing.lg, borderTopWidth: stroke.rule, borderColor: colors.rule, gap: spacing.lg },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.md },
  bar: { justifyContent: 'space-between' },
  stack: { gap: spacing.md },
  stretch: { flexGrow: 1, flexShrink: 1, minWidth: 0, flexBasis: 160 },
  title: { ...type.display, color: colors.ink },
  heading: { ...type.heading, color: colors.ink, flexShrink: 1 },
  text: { ...type.label, color: colors.ink, flexShrink: 1 },
  note: { ...type.body, color: colors.muted, flexShrink: 1 },
  strip: { gap: spacing.sm, backgroundColor: colors.subtle, padding: spacing.lg, borderRadius: radii.small },
  capacity: { backgroundColor: colors.ink, padding: spacing.xl, borderRadius: radii.card, gap: spacing.lg },
  count: { ...type.title, color: colors.onInk, fontVariant: ['tabular-nums'] },
  measure: { ...type.detail, color: colors.mutedOnInk },
  level: { borderBottomColor: colors.rule, borderBottomWidth: stroke.rule, paddingBottom: spacing.md },
  sign: { ...type.label, color: colors.ink, textAlign: 'center', minWidth: target.minimum,
    paddingHorizontal: spacing.sm, paddingVertical: spacing.xs, borderWidth: stroke.control,
    borderColor: colors.ink, borderRadius: radii.small, flexShrink: 1 },
  option: { minHeight: target.standard, borderWidth: stroke.control, borderColor: colors.border,
    borderRadius: radii.button, padding: spacing.md, justifyContent: 'space-between' },
  selected: { borderColor: colors.ink, backgroundColor: colors.ink },
  selectedLabel: { color: colors.onInk },
  column: { flex: 1, minWidth: 0, gap: spacing.lg },
  split: { flexDirection: 'row', gap: spacing.xxxl, alignItems: 'flex-start' },
});

export function Page({ children, centered = false }: { children: ReactNode; centered?: boolean }) {
  return (
    <SafeAreaView style={ui.safe}>
      <KeyboardAvoidingView style={ui.safe} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
        <ScrollView contentContainerStyle={[ui.scroll, centered && ui.centered]} keyboardShouldPersistTaps="handled">
          <View style={ui.frame}>{children}</View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

export function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={ui.card}>
      <Text accessibilityRole="header" style={ui.heading}>{title}</Text>
      {children}
    </View>
  );
}

export function Notice({ children }: { children: ReactNode }) {
  return <Text accessibilityLiveRegion="polite" style={ui.note}>{children}</Text>;
}

// Keep forms outside recycled rows. Selection always resolves against the latest page.
export function QueuePage<T extends { id: string }>({ items, row }: {
  items: T[]; row: (item: T) => ReactElement;
}) {
  const { height } = useWindowDimensions();
  if (items.length <= 6) return <View style={ui.stack}>{items.map(row)}</View>;
  return (
    <View style={{ height: Math.min(480, Math.max(240, height * 0.45)) }}>
      <FlashList data={items} nestedScrollEnabled keyExtractor={item => item.id}
        renderItem={({ item }) => row(item)} ItemSeparatorComponent={Gap} />
    </View>
  );
}

function Gap() {
  return <View style={{ height: spacing.md }} />;
}

export function Retry({ refresh }: { refresh(): Promise<unknown> }) {
  return (
    <View style={ui.stack}>
      <Notice>Current details are unavailable. Check your connection and assignment.</Notice>
      <SpecularButton tone="secondary" label="Check again" onPress={() => void refresh().catch(() => {})} />
    </View>
  );
}
