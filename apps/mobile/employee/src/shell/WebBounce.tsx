import { springs, useGlassPreferences } from '@rmz/mobile-design-system';
import { useEffect, type PropsWithChildren } from 'react';
import Animated, {
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  type AnimatedRef,
} from 'react-native-reanimated';

const spring = { ...springs.fluid, reduceMotion: ReduceMotion.Never };

// Browsers don't all bounce on reaching the edge. Observe the gesture passively
// so the ScrollView retains its native momentum, keyboard support and zoom.
export function WebBounce({
  scroll,
  children,
}: PropsWithChildren<{ scroll: AnimatedRef<Animated.ScrollView> }>) {
  const { reduceMotion } = useGlassPreferences();
  const pull = useSharedValue(0);
  const style = useAnimatedStyle(() => ({ transform: [{ translateY: reduceMotion ? 0 : pull.get() }] }));

  useEffect(() => {
    if (reduceMotion) {
      pull.set(0);
      return;
    }
    const node: unknown = scroll.current?.getScrollableNode();
    if (!(node instanceof HTMLElement)) return;

    const atEdge = (dy: number) => dy > 0
      ? node.scrollTop <= 0
      : node.scrollTop + node.clientHeight >= node.scrollHeight - 1;
    let origin: number | undefined;
    const release = () => {
      origin = undefined;
      pull.set(withSpring(0, spring));
    };
    const start = (event: TouchEvent) => {
      if (event.touches.length === 1) origin = event.touches[0].clientY;
      else release();
    };
    const move = (event: TouchEvent) => {
      if (origin === undefined || event.touches.length !== 1) return;
      const y = event.touches[0].clientY;
      const distance = y - origin;
      if (!atEdge(distance)) {
        origin = y;
        pull.set(0);
      } else {
        pull.set(36 * Math.tanh(distance / 120));
      }
    };
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || !event.deltaY || !atEdge(-event.deltaY)) return;
      pull.set(18 * Math.tanh((pull.get() - event.deltaY / 12) / 18));
      release();
    };

    node.addEventListener('touchstart', start, { passive: true });
    node.addEventListener('touchmove', move, { passive: true });
    node.addEventListener('touchend', release);
    node.addEventListener('touchcancel', release);
    node.addEventListener('wheel', wheel, { passive: true });
    return () => {
      node.removeEventListener('touchstart', start);
      node.removeEventListener('touchmove', move);
      node.removeEventListener('touchend', release);
      node.removeEventListener('touchcancel', release);
      node.removeEventListener('wheel', wheel);
    };
  }, [pull, reduceMotion, scroll]);

  return <Animated.View style={style}>{children}</Animated.View>;
}
