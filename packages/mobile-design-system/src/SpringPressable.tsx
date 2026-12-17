import * as Haptics from 'expo-haptics';
import { useEffect, useState, type ReactNode } from 'react';
import {
  Platform,
  Pressable,
  StyleSheet,
  View,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, {
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';

import { useGlassPreferences } from './preferences';
import { webPressState } from './pressState';
import { campusTheme, springs } from './theme/glass_tokens';

const { colors, interaction, radii, stroke } = campusTheme;
const AnimatedPressable = Animated.createAnimatedComponent(Pressable);
const pressSpring = { ...springs.snappy, reduceMotion: ReduceMotion.Never };
const pressScaleDelta = 1 - interaction.pressScale;

export type SpringPressableProps = Omit<PressableProps, 'style' | 'children'> & {
  children: ReactNode;
  radius?: number;
  style?: StyleProp<ViewStyle>;
};

export function SpringPressable({
  children,
  radius = radii.button,
  style,
  disabled,
  accessibilityRole = 'button',
  accessibilityState,
  onPressIn,
  onPressOut,
  onFocus,
  onBlur,
  ...props
}: SpringPressableProps) {
  const { reduceMotion } = useGlassPreferences();
  const inactive = Boolean(disabled || accessibilityState?.disabled || props['aria-disabled']);
  const [focused, setFocused] = useState(false);
  const held = useSharedValue(false);
  const pressure = useSharedValue(0);
  const transform = StyleSheet.flatten(style)?.transform;

  if (inactive && focused) setFocused(false);

  useEffect(() => {
    if (inactive) held.set(false);
    if (inactive || reduceMotion) pressure.set(0);
  }, [held, inactive, pressure, reduceMotion]);

  const scaleStyle = useAnimatedStyle(() => {
    const scale = inactive || reduceMotion ? 1 : 1 - pressScaleDelta * pressure.get();
    return {
      transform: typeof transform === 'string'
        ? `${transform} scale(${scale})`
        : [...(transform ?? []), { scale }],
    };
  });
  const staticFeedback = useAnimatedStyle(() => ({ opacity: held.get() ? 1 : 0 }));

  function release() {
    held.set(false);
    pressure.set(inactive || reduceMotion ? 0 : withSpring(0, pressSpring));
  }

  return (
    <AnimatedPressable
      {...props}
      {...(Platform.OS === 'web' && webPressState(props.role ?? accessibilityRole, accessibilityState, inactive, props))}
      accessibilityRole={accessibilityRole}
      accessibilityState={{ ...accessibilityState, disabled: inactive }}
      disabled={inactive}
      focusable={!inactive && props.focusable !== false}
      tabIndex={inactive || props.focusable === false ? -1 : props.tabIndex}
      onFocus={(event) => {
        setFocused(Platform.OS !== 'web' || !!document.activeElement?.matches(':focus-visible'));
        onFocus?.(event);
      }}
      onBlur={(event) => {
        setFocused(false);
        release();
        onBlur?.(event);
      }}
      onPressIn={(event) => {
        if (inactive) return;
        held.set(true);
        if (!reduceMotion) pressure.set(withSpring(1, pressSpring));
        // Expo resolves silently on web when no haptic device is available.
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
        onPressIn?.(event);
      }}
      onPressOut={(event) => {
        release();
        onPressOut?.(event);
      }}
      style={[
        styles.continuous,
        { borderRadius: radius },
        style,
        focused && !inactive && styles.focus,
        scaleStyle,
      ]}
    >
      {children}
      {/* Contrasting edges remain visible on both the light canvas and dark pass. */}
      {!inactive && focused && (
        <View aria-hidden pointerEvents="none" style={[styles.ring, { borderRadius: radius }]}>
          <View style={[styles.innerRing, { borderRadius: Math.max(0, radius - stroke.focus) }]} />
        </View>
      )}
      {!inactive && reduceMotion && (
        <Animated.View aria-hidden pointerEvents="none" style={[styles.press, { borderRadius: radius }, staticFeedback]}>
          <View style={[styles.pressInner, { borderRadius: Math.max(0, radius - stroke.focus) }]} />
        </Animated.View>
      )}
    </AnimatedPressable>
  );
}

const styles = StyleSheet.create({
  continuous: { borderCurve: 'continuous' },
  focus: {
    outlineColor: colors.focus,
    outlineStyle: 'solid',
    outlineWidth: stroke.focus,
    outlineOffset: 3,
  },
  ring: { ...StyleSheet.absoluteFill, borderWidth: stroke.focus, borderColor: colors.ink },
  innerRing: { flex: 1, borderWidth: stroke.focus, borderColor: colors.white },
  press: { ...StyleSheet.absoluteFill, borderWidth: stroke.focus, borderColor: colors.white },
  pressInner: { flex: 1, borderWidth: stroke.focus, borderColor: colors.ink },
});
