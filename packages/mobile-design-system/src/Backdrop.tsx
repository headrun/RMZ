import type { BlurViewProps } from 'expo-blur';
import { StyleSheet, View } from 'react-native';

import { campusTheme } from './theme/glass_tokens';

export type BackdropProps = {
  radius?: number;
  /** Accepted for compatibility. Opaque surfaces never sample the target. */
  targetRef?: BlurViewProps['blurTarget'];
};

export const BackdropTarget = View;

export function Backdrop({ radius = 0 }: BackdropProps) {
  return (
    <View
      aria-hidden
      pointerEvents="none"
      style={[StyleSheet.absoluteFill, { backgroundColor: campusTheme.colors.paper, borderRadius: radius }]}
    />
  );
}
