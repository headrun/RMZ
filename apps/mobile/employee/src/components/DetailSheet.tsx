import { StatusBar } from 'expo-status-bar';
import { ChevronLeft, QrCode, X } from 'lucide-react-native';
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
} from 'react';
import {
  AccessibilityInfo,
  BackHandler,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { GestureDetector, usePanGesture } from 'react-native-gesture-handler';
import Animated, {
  cancelAnimation,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';

import {
  campusTheme,
  springs,
  SpringPressable,
  useGlassPreferences,
} from '@rmz/mobile-design-system';

import type { Panel } from '../navigation';
import { AccountPanel } from '../panels/AccountPanel';
import { SosAction } from '../shell/CampusHeader';
import { sheetDragY, shouldDismissSheet } from './sheetMotion';

const { colors, type } = campusTheme;

export interface DetailSheetProps {
  visible: boolean;
  title: string;
  children: ReactNode;
  panel: Panel;
  /** Request that the parent set visible to false. */
  onDismiss: () => void;
  /** The parent can now discard the panel and its contents. */
  onClosed: () => void;
}

function trapWebFocus(dialog: HTMLElement, dismiss: () => void) {
  const opener = document.activeElement;
  // Re-query on Tab so actions that appear or become disabled inside a panel are respected.
  const controls = () => Array.from(dialog.querySelectorAll<HTMLElement>(
    'button, a[href], input, select, textarea, [tabindex], [contenteditable="true"]',
  )).filter((element) =>
    element.tabIndex >= 0 && !element.matches(':disabled, [aria-disabled="true"]') &&
    !element.closest('[inert], [hidden], [aria-hidden="true"]') && element.getClientRects().length > 0,
  );
  const focusFirst = () => controls()[0]?.focus({ preventScroll: true });
  function containFocus(event: FocusEvent) {
    if (event.target instanceof Node && !dialog.contains(event.target)) focusFirst();
  }
  function onKeyDown(event: KeyboardEvent) {
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    } else if (event.key === 'Tab') {
      const items = controls();
      const first = items[0];
      const last = items[items.length - 1];
      if (!dialog.contains(document.activeElement) ||
        document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    }
  }
  focusFirst();
  document.addEventListener('focusin', containFocus);
  document.addEventListener('keydown', onKeyDown, true);
  return () => {
    document.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('focusin', containFocus);
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
  };
}

// Keep the original form mounted behind the emergency page so an interruption
// never silently selects a different guest, time or room.
export function DetailSheet({ visible, title, panel, children, onDismiss, onClosed }: DetailSheetProps) {
  const { reduceMotion } = useGlassPreferences();
  const { height, width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const gutter = width < 360 ? 16 : 20;
  const [shortcuts, setShortcuts] = useState<('pass' | 'sos')[]>([]);
  const shortcut = shortcuts.at(-1);
  const active = shortcut ?? panel;
  const dark = active === 'pass';
  const safety = active === 'sos';
  const name = safety ? 'SOS demo' : dark ? 'Campus pass' : title;
  const [sheetHeight, setSheetHeight] = useState(0);
  const travel = sheetHeight || height;
  const position = useSharedValue(reduceMotion ? 0 : 1);
  const start = useSharedValue(0);
  const dragging = useSharedValue(false);
  const overlay = useRef<ComponentRef<typeof View>>(null);
  const heading = useRef<ComponentRef<typeof Text>>(null);
  const callbacks = useRef({ onDismiss, onClosed, shortcut });
  const prior = useRef(shortcuts);
  const details = useRef<ComponentRef<typeof ScrollView>>(null);
  const closing = useRef(false);
  const releaseVelocity = useRef(0);

  useLayoutEffect(() => {
    callbacks.current = { onDismiss, onClosed, shortcut };
    if (prior.current !== shortcuts) {
      details.current?.scrollTo({ y: 0, animated: false });
      if (Platform.OS === 'web' && overlay.current instanceof HTMLElement) {
        const previous = prior.current.at(-1);
        const selector = prior.current.length < shortcuts.length ? '[aria-label="Close"]'
          : previous === 'pass' ? '[aria-label="Show campus pass"]' : '[aria-label^="SOS demo"]';
        overlay.current.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
      } else if (heading.current) AccessibilityInfo.sendAccessibilityEvent(heading.current, 'focus');
      prior.current = shortcuts;
    }
  }, [shortcut, shortcuts, onDismiss, onClosed]);

  const dismiss = useCallback((velocity = 0) => {
    if (closing.current) return;
    if (callbacks.current.shortcut) {
      setShortcuts((stack) => stack.slice(0, -1));
      position.set(0);
      return;
    }
    closing.current = true;
    releaseVelocity.current = velocity;
    callbacks.current.onDismiss();
  }, [position]);

  useLayoutEffect(() => {
    if (Platform.OS === 'web' && overlay.current instanceof HTMLElement) {
      return trapWebFocus(overlay.current, dismiss);
    }
    if (Platform.OS === 'android') {
      const back = BackHandler.addEventListener('hardwareBackPress', () => {
        dismiss();
        return true;
      });
      return () => back.remove();
    }
  }, [dismiss]);

  useLayoutEffect(() => {
    closing.current = !visible;
    if (visible) releaseVelocity.current = 0;
    else Keyboard.dismiss();
  }, [visible]);

  useLayoutEffect(() => {
    if (visible && !sheetHeight) return;
    dragging.set(false);
    // A reopen can supersede a close after its UI-thread completion has already queued.
    let current = true;
    const complete = () => {
      if (!current) return;
      if (!visible) callbacks.current.onClosed();
      else {
        if (Platform.OS !== 'web' && heading.current) {
          AccessibilityInfo.sendAccessibilityEvent(heading.current, 'focus');
        }
      }
    };
    position.set(withSpring(visible ? 0 : 1, {
      ...springs.fluid,
      velocity: releaseVelocity.current,
      overshootClamping: true,
      reduceMotion: reduceMotion ? ReduceMotion.Always : ReduceMotion.Never,
    }, (finished) => {
      if (finished) scheduleOnRN(complete);
    }));
    return () => { current = false; };
  }, [dragging, sheetHeight, position, reduceMotion, visible]);

  const pan = usePanGesture({
    enabled: visible,
    activeOffsetY: [-6, 6],
    failOffsetX: [-20, 20],
    activeCursor: 'grabbing',
    onActivate: () => {
      'worklet';
      cancelAnimation(position);
      start.set(position.get());
      dragging.set(true);
    },
    onUpdate: ({ translationY }) => {
      'worklet';
      if (!dragging.get() || reduceMotion) return;
      const pull = start.get() * travel + translationY;
      position.set(sheetDragY(pull, travel) / travel);
    },
    onDeactivate: ({ translationY, velocityY, canceled }) => {
      'worklet';
      if (!dragging.get()) return;
      dragging.set(false);
      const velocity = velocityY / travel;
      if (shouldDismissSheet(translationY, velocityY, sheetHeight, canceled)) {
        scheduleOnRN(dismiss, velocity);
      } else if (!reduceMotion) {
        position.set(withSpring(0, {
          ...springs.fluid,
          velocity: canceled ? 0 : velocity,
          overshootClamping: true,
          reduceMotion: ReduceMotion.Never,
        }));
      }
    },
  });

  const slide = useAnimatedStyle(() => ({
    transform: [{ translateY: reduceMotion ? 0 : position.get() * travel }],
  }));
  const CloseIcon = dark ? X : ChevronLeft;
  return (
    <View
      ref={overlay}
      style={styles.overlay}
      role="dialog"
      aria-modal
      accessibilityViewIsModal
      accessibilityLabel={name}
      onAccessibilityEscape={() => dismiss()}
    >
      <StatusBar style={dark ? 'light' : 'dark'} />
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.fill}>
        <Animated.View
          pointerEvents={visible ? 'auto' : 'none'}
          onLayout={(event) => setSheetHeight(Math.ceil(event.nativeEvent.layout.height))}
          style={[
            styles.sheet, dark && styles.dark,
            { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right }, slide,
          ]}
        >
          <View style={[styles.actions, { paddingHorizontal: gutter }]}>
            <SpringPressable accessibilityLabel="Close" style={styles.close} onPress={() => dismiss()}>
              <CloseIcon size={28} strokeWidth={1.8} color={dark ? colors.onInk : colors.ink} />
            </SpringPressable>
            <GestureDetector gesture={pan} touchAction="none" userSelect="none">
              <View style={styles.gripArea} />
            </GestureDetector>
            {!dark && !safety && (
              <SpringPressable
                accessibilityLabel="Show campus pass"
                style={styles.pass}
                onPress={() => setShortcuts(['pass'])}
              >
                <QrCode size={22} strokeWidth={campusTheme.stroke.icon} color={colors.ink} />
              </SpringPressable>
            )}
            {!safety && (
              <SosAction dark={dark} onPress={() => setShortcuts(shortcut === 'pass' ? ['pass', 'sos'] : ['sos'])} />
            )}
          </View>
          <ScrollView
            ref={details}
            tabIndex={Platform.OS === 'web' ? 0 : undefined}
            role={Platform.OS === 'web' ? 'region' : undefined}
            aria-label={Platform.OS === 'web' ? `${name} details` : undefined}
            style={styles.fill}
            contentContainerStyle={[
              styles.content, { paddingHorizontal: gutter, paddingBottom: Math.max(24, insets.bottom) },
            ]}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            indicatorStyle={dark ? 'white' : 'black'}
          >
            <Text ref={heading} accessibilityRole="header" style={[styles.title, dark && styles.light]}>
              {name}
            </Text>
            <View
              style={shortcut ? styles.hidden : styles.body}
              aria-hidden={!!shortcut}
              accessibilityElementsHidden={!!shortcut}
              importantForAccessibility={shortcut ? 'no-hide-descendants' : 'auto'}
            >
              {panel !== 'pass' || !shortcut ? children : null}
            </View>
            {shortcut && <AccountPanel panel={shortcut} close={() => dismiss()} />}
          </ScrollView>
        </Animated.View>
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: { ...StyleSheet.absoluteFill, zIndex: 100 },
  fill: { flex: 1 },
  sheet: { flex: 1, backgroundColor: colors.paper },
  dark: { backgroundColor: colors.ink },
  actions: { flexDirection: 'row', alignItems: 'center', minHeight: 60 },
  gripArea: { flex: 1, minHeight: 54 },
  pass: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  close: { marginLeft: -8, width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  content: { flexGrow: 1, paddingTop: 6, gap: 20 },
  title: { ...type.display, color: colors.ink },
  light: { color: colors.onInk },
  hidden: { display: 'none' },
  body: { flexGrow: 1 },
});
