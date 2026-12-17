import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { AccessibilityInfo, Platform } from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';

export type GlassPreferences = {
  reduceMotion: boolean;
  reduceTransparency: boolean;
};

type ProviderProps = {
  children: ReactNode;
  /** Session choices can add reductions. Device and parent preferences always win. */
  overrides?: Partial<GlassPreferences>;
};

const defaults: GlassPreferences = {
  reduceMotion: false,
  reduceTransparency: false,
};
const Preferences = createContext<GlassPreferences | null>(null);

const mediaQueries = {
  reduceMotion: '(prefers-reduced-motion: reduce)',
  reduceTransparency: '(prefers-reduced-transparency: reduce)',
};

function preferenceQuery(key: keyof GlassPreferences) {
  if (Platform.OS === 'web' && typeof window !== 'undefined') {
    return window.matchMedia?.(mediaQueries[key]);
  }
}

export function GlassPreferencesProvider(props: ProviderProps) {
  const inherited = useContext(Preferences);
  // A signed-in subtree can supply overrides without a second set of device listeners.
  return inherited
    ? <EffectivePreferences {...props} source={inherited} />
    : <DevicePreferences {...props} />;
}

function EffectivePreferences({ source, overrides, children }: ProviderProps & { source: GlassPreferences }) {
  const reduceMotion = source.reduceMotion || overrides?.reduceMotion === true;
  const reduceTransparency = source.reduceTransparency || overrides?.reduceTransparency === true;
  const value = useMemo(() => ({ reduceMotion, reduceTransparency }), [reduceMotion, reduceTransparency]);
  return <Preferences.Provider value={value}>{children}</Preferences.Provider>;
}

function DevicePreferences(props: ProviderProps) {
  // Reanimated supplies the native value synchronously, before any entrance plays.
  const initialMotion = useReducedMotion();
  const [preferences, setPreferences] = useState<GlassPreferences>(() => ({
    reduceMotion: preferenceQuery('reduceMotion')?.matches ?? initialMotion,
    reduceTransparency: preferenceQuery('reduceTransparency')?.matches ?? false,
  }));

  useEffect(() => {
    function update(key: keyof GlassPreferences, value: boolean) {
      setPreferences((current) => current[key] === value ? current : { ...current, [key]: value });
    }

    if (Platform.OS === 'web') {
      const unsubscribe = (['reduceMotion', 'reduceTransparency'] as const).map((key) => {
        const query = preferenceQuery(key);
        if (!query) return;
        const refresh = () => update(key, query.matches);
        query.addEventListener('change', refresh);
        refresh();
        return () => query.removeEventListener('change', refresh);
      });
      return () => unsubscribe.forEach((remove) => remove?.());
    }

    function watch(
      key: keyof GlassPreferences,
      event: 'reduceMotionChanged' | 'reduceTransparencyChanged',
      read: () => Promise<boolean>,
    ) {
      // A change notification can arrive before the initial bridge call resolves.
      let waitingForInitial = true;
      const subscription = AccessibilityInfo.addEventListener(event, (value) => {
        waitingForInitial = false;
        update(key, value);
      });
      void read().then((value) => {
        if (waitingForInitial) update(key, value);
      }).catch(() => {
        // Keep the synchronous fallback when the platform cannot answer.
      });
      return () => {
        waitingForInitial = false;
        subscription.remove();
      };
    }

    const stopMotion = watch('reduceMotion', 'reduceMotionChanged', AccessibilityInfo.isReduceMotionEnabled);
    const stopTransparency = Platform.OS === 'ios'
      ? watch('reduceTransparency', 'reduceTransparencyChanged', AccessibilityInfo.isReduceTransparencyEnabled)
      : undefined;
    return () => {
      stopMotion();
      stopTransparency?.();
    };
  }, []);

  return <EffectivePreferences {...props} source={preferences} />;
}

export function useGlassPreferences() {
  return useContext(Preferences) ?? defaults;
}
