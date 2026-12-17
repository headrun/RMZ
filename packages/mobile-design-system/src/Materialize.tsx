import { useEffect, useState, type ReactNode } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import Animated, {
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withSpring,
} from 'react-native-reanimated';

import { useGlassPreferences } from './preferences';
import { springs } from './theme/glass_tokens';

export type MaterializeProps = {
  children: ReactNode;
  index?: number;
  style?: StyleProp<ViewStyle>;
};

export function Materialize({ children, index = 0, style }: MaterializeProps) {
  const { reduceMotion } = useGlassPreferences();
  const progress = useSharedValue(reduceMotion ? 1 : 0);
  // Reordering an existing item should never replay its entrance.
  const [delay] = useState(() => Math.max(0, index) * 40);

  useEffect(() => {
    if (reduceMotion) {
      progress.set(1);
      return;
    }
    // The live provider owns motion changes, including switching motion back on.
    const entrance = withSpring(1, { ...springs.fluid, reduceMotion: ReduceMotion.Never });
    progress.set(withDelay(delay, entrance, ReduceMotion.Never));
  }, [delay, progress, reduceMotion]);

  const entranceStyle = useAnimatedStyle(() => {
    const amount = reduceMotion ? 1 : progress.get();
    return {
      // Clamp opacity when the entrance spring rebounds around 1.
      opacity: Math.min(1, Math.max(0, amount / 0.98)),
      transform: [{ translateY: 14 * (1 - amount) }, { scale: 0.97 + 0.03 * amount }],
    };
  });

  return <Animated.View style={[style, entranceStyle]}>{children}</Animated.View>;
}
