import type { PressableProps } from 'react-native';

// React Native Web reads individual ARIA attributes instead of accessibilityState.
// Buttons expose a toggled state as pressed. Tabs and options expose selection.
export function webPressState(
  role: string,
  state: PressableProps['accessibilityState'],
  inactive: boolean,
  props: PressableProps & { 'aria-pressed'?: boolean | 'mixed' },
) {
  const toggle = role === 'button' && props['aria-selected'] == null;
  return {
    'aria-disabled': inactive,
    'aria-busy': props['aria-busy'] ?? state?.busy,
    'aria-checked': props['aria-checked'] ?? state?.checked,
    'aria-expanded': props['aria-expanded'] ?? state?.expanded,
    'aria-pressed': props['aria-pressed'] ?? (toggle ? state?.selected : undefined),
    'aria-selected': props['aria-selected'] ?? (toggle ? undefined : state?.selected),
  };
}
