import {
  campusTheme, GlassPreferencesProvider, SpecularButton, SpringPressable, useGlassPreferences,
} from '@rmz/mobile-design-system';
import { Check, MapPinned, UserRound } from 'lucide-react-native';
import {
  createContext, useContext, useLayoutEffect, useRef, useState, type ComponentRef, type ReactNode,
} from 'react';
import { Platform, StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import { Body, Heading, Link, Note, Stack } from './ui';
import type { Open } from './widgets';

const { colors, radii, spacing, type, target } = campusTheme;
const web = Platform.OS === 'web';
const defaults = { size: 100, contrast: false, motion: false, transparency: false };
type Settings = typeof defaults;
type Controls = { value: Settings; save: (next: Settings) => void };
const Display = createContext<Controls>({ value: defaults, save: () => {} });
export function useDisplay() {
  const { value } = useContext(Display);
  const reduced = useGlassPreferences();
  const { fontScale } = useWindowDimensions();
  // Native Text already follows device scaling. Adapt layout and artwork
  // without applying another multiplier to the type itself.
  return { ...value, ...reduced, scale: web ? value.size / 100 : Math.max(1, fontScale) };
}

/** Scoped to one verified employee view. Sign-out, scope loss and pagehide
 * discard the entire tree. No device setting or persistent storage is changed. */
export function DisplayProvider({ children }: { children: ReactNode }) {
  const [value, save] = useState(defaults);
  const surface = useRef<ComponentRef<typeof View>>(null);
  useLayoutEffect(() => {
    // Web zoom reflows the controls and their text together. A transform
    // would leave hit areas and scroll extents at the original size.
    if (web && typeof HTMLElement !== 'undefined' && surface.current instanceof HTMLElement) {
      surface.current.style.zoom = value.size === 100 ? '' : String(value.size / 100);
      surface.current.style.filter = value.contrast ? 'contrast(1.25)' : '';
    }
  }, [value]);
  return (
    <Display.Provider value={{ value, save }}>
      <GlassPreferencesProvider overrides={{ reduceMotion: value.motion, reduceTransparency: value.transparency }}>
        <View ref={surface} testID="employee-display" style={styles.surface}>
          {children}
        </View>
      </GlassPreferencesProvider>
    </Display.Provider>
  );
}

function Toggle({ label, on, change }: { label: string; on: boolean; change: () => void }) {
  return (
    <SpringPressable radius={0} accessibilityRole="switch" accessibilityLabel={label}
      accessibilityState={{ checked: on }} style={styles.line} onPress={change}>
      <Text style={styles.label}>{label}</Text>
      <View aria-hidden style={[styles.rail, on && styles.on]}><View style={styles.knob} /></View>
    </SpringPressable>
  );
}

export function AccessibilityInfo({ open }: { open: Open }) {
  const { value, save } = useContext(Display);
  const { reduceMotion, reduceTransparency } = useGlassPreferences();
  const [draft, edit] = useState(value);
  const [notice, setNotice] = useState('');
  function change(next: Partial<Settings>) {
    setNotice('');
    edit({ ...draft, ...next });
  }
  function apply(next: Settings, message: string) {
    edit(next);
    save(next);
    setNotice(message);
  }
  const preview = draft.size / value.size;
  return (
    <Stack>
      <View>
        {web && <Toggle label="Larger text" on={draft.size > 100}
          change={() => change({ size: draft.size === 100 ? 115 : 100 })} />}
        {web && <Toggle label="High contrast" on={draft.contrast} change={() => change({ contrast: !draft.contrast })} />}
        <Toggle label="Reduce motion" on={draft.motion} change={() => change({ motion: !draft.motion })} />
        <Toggle label="Reduce transparency" on={draft.transparency}
          change={() => change({ transparency: !draft.transparency })} />
      </View>
      <Heading>Text size</Heading>
      {web ? <View style={styles.sizes} accessibilityRole="radiogroup" accessibilityLabel="Text size">
        {[100, 115, 130].map(size => (
          <SpringPressable key={size} accessibilityRole="radio" accessibilityLabel={size + '%'}
            accessibilityState={{ checked: size === draft.size }} onPress={() => change({ size })}
            style={[styles.size, size === draft.size && styles.checked]}>
            <Text style={[styles.amount, draft.size === size && styles.chosen]}>{size}%</Text>
          </SpringPressable>
        ))}
      </View> : <Body>Use your device’s accessibility settings to adjust text size and contrast.</Body>}
      <View style={[styles.sample, draft.contrast && styles.contrast]}>
        <UserRound aria-hidden color={draft.contrast ? colors.onInk : colors.ink} size={30} />
        <View style={styles.example}>
          <Text style={[styles.label, { fontSize: type.label.fontSize * preview, lineHeight: type.label.lineHeight * preview },
            draft.contrast && styles.chosen]}>Visitor check-in</Text>
          <Text style={[styles.caption, { fontSize: type.detail.fontSize * preview, lineHeight: type.detail.lineHeight * preview },
            draft.contrast && styles.chosen]}>Tower A · Reception</Text>
        </View>
      </View>
      <SpecularButton label="Save changes" onPress={() => apply(draft, 'Saved for this session.')} />
      {!!notice && (
        <View accessibilityLiveRegion="polite" style={styles.saved}>
          <Check aria-hidden color={colors.success} size={22} /><Body>{notice}</Body>
        </View>
      )}
      <Link label="Reset display settings" go={() => apply(defaults, 'Display settings reset.')} />
      <Note>These preferences apply to this session. Your device’s accessibility settings always take priority.</Note>
      <Note>Reduced motion is {reduceMotion ? 'on' : 'off'}. Reduced transparency is {reduceTransparency ? 'on' : 'off'}.</Note>
      {web && <>
        <Heading>Keyboard</Heading>
        <Body>Use Tab to move between controls, Enter to activate them and Escape to go back.</Body>
      </>}
      <SpecularButton tone="secondary" icon={<MapPinned aria-hidden color={colors.ink} size={23} />}
        label="Accessible directions" onPress={() => open('directions')} />
    </Stack>
  );
}

const styles = StyleSheet.create({
  surface: { flex: 1, backgroundColor: colors.paper },
  line: {
    flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: spacing.md,
    minHeight: target.standard, borderBottomWidth: 1, borderColor: colors.rule,
  },
  label: { ...type.label, flexShrink: 1, flexGrow: 1, color: colors.ink },
  caption: { ...type.detail, color: colors.muted },
  rail: {
    width: 54, height: 31, borderRadius: radii.pill, backgroundColor: colors.border,
    padding: 3, justifyContent: 'center', alignItems: 'flex-start',
  },
  on: { alignItems: 'flex-end', backgroundColor: colors.ink },
  knob: { height: 25, width: 25, borderRadius: radii.pill, backgroundColor: colors.white },
  sizes: { flexDirection: 'row', gap: spacing.sm },
  size: {
    minHeight: target.minimum, flex: 1, alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderColor: colors.border, backgroundColor: colors.paper,
  },
  checked: { borderColor: colors.ink, backgroundColor: colors.ink },
  amount: { ...type.label, color: colors.ink },
  chosen: { color: colors.onInk },
  sample: {
    flexDirection: 'row', alignItems: 'center', gap: spacing.md, backgroundColor: colors.subtle,
    padding: spacing.lg, borderRadius: radii.card,
  },
  contrast: { backgroundColor: colors.ink },
  example: { flex: 1, borderLeftColor: colors.border, borderLeftWidth: 1, paddingLeft: spacing.md },
  saved: { flexDirection: 'row', gap: spacing.sm, alignItems: 'center', flexWrap: 'wrap' },
});
