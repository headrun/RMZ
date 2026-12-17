import { campusTheme, EditorialPhoto, SpecularButton, SpringPressable, type EditorialScene } from '@rmz/mobile-design-system';
import { ArrowRight, Check, ChevronRight, Clock3, RefreshCw, type LucideIcon } from 'lucide-react-native';
import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Body, ErrorNote, Heading, Note, Stack } from '../ui';

const { colors: c, type: t, radii } = campusTheme;
export type Open = (panel: 'help' | 'directions' | 'pass' | 'benefits' | 'payments', recordId?: string) => void;
export const ActiveContext = createContext(true);
export const OpenContext = createContext<Open | undefined>(undefined);
export type Navigation = (title: string, back: () => void) => () => void;
export const NavigationContext = createContext<Navigation | undefined>(undefined);

export function Step({ title, back }: { title: string; back: () => void }) {
  const navigate = useContext(NavigationContext);
  const latest = useRef(back);
  useLayoutEffect(() => { latest.current = back; }, [back]);
  useLayoutEffect(() => navigate?.(title, () => latest.current()), [title, navigate]);
  if (navigate) return null;
  return <Heading>{title}</Heading>;
}

export function Hero({ scene, wide = false }: { scene: EditorialScene; wide?: boolean }) {
  return <EditorialPhoto scene={scene} style={[styles.hero, wide && styles.wide]} />;
}

export function Glyph({ icon: Icon, inverse = false, size = 22 }: {
  icon: LucideIcon; inverse?: boolean; size?: number;
}) {
  return <Icon aria-hidden color={inverse ? c.onInk : c.ink} size={size} strokeWidth={1.75} />;
}

export function Segments<T extends string>({ items, value, change, disabled }: {
  items: { value: T; label: string }[]; value: T; change: (value: T) => void; disabled?: boolean;
}) {
  return (
    <View style={styles.segments}>
      {items.map(item => {
        const selected = item.value === value;
        return (
          <SpringPressable key={item.value} radius={radii.button} accessibilityLabel={item.label}
            accessibilityState={{ selected }} onPress={() => change(item.value)}
            style={[styles.segment, selected && styles.active]} disabled={disabled}>
            <Text style={[styles.segmentText, selected && styles.inverse]}>{item.label}</Text>
          </SpringPressable>
        );
      })}
    </View>
  );
}

export function Choice({ label, active, disabled, select }: {
  label: string; active: boolean; disabled?: boolean; select: () => void;
}) {
  return (
    <SpringPressable accessibilityLabel={label} accessibilityRole="radio" accessibilityState={{ checked: active }}
      disabled={disabled} onPress={select} radius={radii.small} style={[styles.row, styles.line]}>
      <View aria-hidden style={[styles.radio, active && styles.checked]}>
        {active && <View style={styles.center} />}
      </View>
      <Text style={[styles.flex, styles.label]}>{label}</Text>
    </SpringPressable>
  );
}

export function Entry({ title, detail, icon, scene, press, label, arrow = false }: {
  title: string; detail: string; icon?: LucideIcon; scene?: EditorialScene;
  press: () => void; label?: string; arrow?: boolean;
}) {
  return (
    <SpringPressable style={[styles.row, styles.line]} radius={radii.small} onPress={press}
      accessibilityLabel={label ?? title + ', ' + detail}>
      {scene && <EditorialPhoto scene={scene} style={styles.thumb} />}
      {icon && <View style={styles.entryIcon}><Glyph icon={icon} size={27} /></View>}
      <View style={styles.flex}>
        <Text style={styles.label}>{title}</Text>
        <Note>{detail}</Note>
      </View>
      <Glyph icon={arrow ? ArrowRight : ChevronRight} />
    </SpringPressable>
  );
}

export function Ledger({ title, value, icon, strong = false }: {
  title: string; value: string; icon?: LucideIcon; strong?: boolean;
}) {
  return (
    <View style={[styles.row, styles.line]}>
      {icon && <Glyph icon={icon} />}
      <Text style={[styles.flex, strong ? styles.bold : styles.name]}>{title}</Text>
      <Text selectable style={[strong ? styles.bold : styles.label, styles.amount]}>{value}</Text>
    </View>
  );
}

export function Info({ icon, children, inverse = false }: {
  icon: LucideIcon; children: ReactNode; inverse?: boolean;
}) {
  return (
    <View style={styles.row}>
      <Glyph icon={icon} inverse={inverse} />
      <Text style={[styles.flex, styles.name, inverse && styles.inverse]}>{children}</Text>
    </View>
  );
}

export function Empty({ icon, title, detail }: { icon: LucideIcon; title: string; detail: string }) {
  return (
    <View style={[styles.row, styles.line]}>
      <Glyph icon={icon} size={28} />
      <View style={styles.flex}><Text style={styles.label}>{title}</Text><Note>{detail}</Note></View>
    </View>
  );
}

export function Status({ children, positive = false }: { children: ReactNode; positive?: boolean }) {
  return (
    <View accessibilityLiveRegion="polite" style={[styles.status, positive && styles.approved]}>
      {positive ? <View style={styles.check}><Glyph icon={Check} size={18} /></View> : <Glyph icon={Clock3} />}
      <Text style={[styles.flex, styles.label]}>{children}</Text>
    </View>
  );
}

export function Reference({ id }: { id: string }) {
  return (
    <View style={styles.reference}>
      <Note>Reference</Note>
      <Text selectable style={styles.id}>{id}</Text>
    </View>
  );
}

export function Pending({ error }: { error: unknown }) {
  return (
    <Stack>
      <Glyph icon={Clock3} size={42} />
      <Heading>Checking status</Heading>
      <ErrorNote error={error} />
    </Stack>
  );
}

export function Link({ label, press, disabled, icon }: {
  label: string; press: () => void; disabled?: boolean; icon?: LucideIcon;
}) {
  return (
    <SpringPressable style={styles.link} disabled={disabled} radius={radii.small} accessibilityLabel={label} onPress={press}>
      {icon && <Glyph icon={icon} size={18} />}
      <Text style={styles.linkText}>{label}</Text>
    </SpringPressable>
  );
}

export function Refresh({ onPress }: { onPress: () => void }) {
  return <Link label="Refresh" icon={RefreshCw} press={onPress} />;
}

export function Cancel({ onPress, disabled, kind }: {
  onPress: () => void; disabled: boolean; kind: 'booking' | 'registration';
}) {
  const [review, setReview] = useState(false);
  return review ? (
    <Stack>
      <Body>Release your place? Someone else may take it.</Body>
      <SpecularButton label="Confirm cancellation" tone="danger" onPress={onPress} disabled={disabled} />
      <Link label={'Keep ' + kind} press={() => setReview(false)} disabled={disabled} />
    </Stack>
  ) : <Link label={'Cancel ' + kind} press={() => setReview(true)} disabled={disabled} />;
}

export const styles = StyleSheet.create({
  hero: { width: '100%', aspectRatio: 1.8, borderRadius: radii.card, overflow: 'hidden' },
  wide: { aspectRatio: 2.35 },
  thumb: { width: '24%', aspectRatio: 1.4, borderRadius: radii.small, overflow: 'hidden' },
  title: { ...t.title, color: c.ink },
  bold: { ...t.heading, color: c.ink },
  name: { ...t.body, color: c.ink },
  label: { ...t.label, fontWeight: '700', color: c.ink },
  inverse: { color: c.onInk },
  mutedInverse: { ...t.detail, color: c.mutedOnInk },
  group: { gap: 6 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  line: { borderBottomWidth: 1, borderColor: c.rule, paddingVertical: 15 },
  flex: { flex: 1, gap: 3 },
  amount: { textAlign: 'right', maxWidth: '54%', fontVariant: ['tabular-nums'] },
  entryIcon: { paddingRight: 16, borderRightWidth: 1, borderColor: c.border, paddingVertical: 4 },
  segments: { flexDirection: 'row', flexWrap: 'wrap', borderRadius: radii.button, backgroundColor: c.subtle },
  segment: { minHeight: 44, flexGrow: 1, flexBasis: 75, justifyContent: 'center', paddingHorizontal: 6, paddingVertical: 9,
    borderRadius: radii.button },
  segmentText: { ...t.detail, color: c.ink, fontWeight: '700', textAlign: 'center' },
  active: { backgroundColor: c.ink },
  radio: { width: 24, height: 24, borderRadius: radii.pill, borderWidth: 2, borderColor: c.ink, alignItems: 'center', justifyContent: 'center' },
  checked: { backgroundColor: c.lime },
  center: { backgroundColor: c.ink, width: 12, height: 12, borderRadius: radii.pill },
  status: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 14, backgroundColor: c.subtle, borderRadius: radii.button },
  approved: { backgroundColor: c.mint },
  check: { backgroundColor: c.lime, borderRadius: radii.pill, width: 26, height: 26, alignItems: 'center', justifyContent: 'center' },
  reference: { borderTopWidth: 1, borderColor: c.rule, paddingTop: 12, gap: 4 },
  id: { ...t.detail, color: c.ink, fontVariant: ['tabular-nums'] },
  link: { flexDirection: 'row', alignSelf: 'center', alignItems: 'center', justifyContent: 'center', minHeight: 44, gap: 8 },
  linkText: { ...t.label, flexShrink: 1, color: c.ink, textDecorationLine: 'underline' },
  panel: { backgroundColor: c.ink, borderRadius: radii.card, padding: 18, gap: 14 },
});
