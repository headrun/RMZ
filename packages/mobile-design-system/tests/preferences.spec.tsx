import { afterEach, expect, jest, test } from '@jest/globals';
import { act, cleanup, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo, Text } from 'react-native';

import { GlassPreferencesProvider, useGlassPreferences, type GlassPreferences } from '../src';

afterEach(async () => {
  await cleanup();
  jest.restoreAllMocks();
});

function Display({ name }: { name: string }) {
  const { reduceMotion, reduceTransparency } = useGlassPreferences();
  return <Text>{[name, reduceMotion ? 'still' : 'motion', reduceTransparency ? 'opaque' : 'photo'].join(' · ')}</Text>;
}

test('employee choices affect only the signed-in subtree and clear with that session', async () => {
  const motion = jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
  const transparency = jest.spyOn(AccessibilityInfo, 'isReduceTransparencyEnabled').mockResolvedValue(false);
  function Session({ overrides }: { overrides?: Partial<GlassPreferences> }) {
    return (
      <GlassPreferencesProvider>
        <Display name="Duty" />
        <GlassPreferencesProvider overrides={overrides}>
          <Display name="Employee" />
        </GlassPreferencesProvider>
      </GlassPreferencesProvider>
    );
  }
  const { rerender } = await render(<Session overrides={{ reduceMotion: true }} />);
  expect(screen.getByText('Employee · still · photo')).toBeTruthy();
  expect(screen.getByText('Duty · motion · photo')).toBeTruthy();
  await rerender(<Session overrides={{ reduceTransparency: true }} />);
  expect(screen.getByText('Employee · motion · opaque')).toBeTruthy();
  expect(screen.getByText('Duty · motion · photo')).toBeTruthy();
  await rerender(<Session overrides={{ reduceMotion: true, reduceTransparency: true }} />);
  expect(screen.getByText('Employee · still · opaque')).toBeTruthy();
  await rerender(<Session />);
  expect(screen.getByText('Employee · motion · photo')).toBeTruthy();
  expect(motion).toHaveBeenCalledTimes(1);
  expect(transparency).toHaveBeenCalledTimes(1);
});

test('device changes take precedence over false choices and remain current under forced reductions', async () => {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  jest.spyOn(AccessibilityInfo, 'isReduceTransparencyEnabled').mockResolvedValue(true);
  const events = jest.spyOn(AccessibilityInfo, 'addEventListener');
  const tree = (reduce: boolean) => (
    <GlassPreferencesProvider overrides={{ reduceMotion: reduce, reduceTransparency: reduce }}>
      <GlassPreferencesProvider overrides={{ reduceMotion: false, reduceTransparency: false }}>
        <Display name="Employee" />
      </GlassPreferencesProvider>
    </GlassPreferencesProvider>
  );
  const { rerender } = await render(tree(false));
  expect(screen.getByText('Employee · still · opaque')).toBeTruthy();
  const changes = (key: 'reduceMotionChanged' | 'reduceTransparencyChanged') => {
    const subscriptions = events.mock.calls.filter(([event]) => event === key);
    expect(subscriptions).toHaveLength(1);
    return subscriptions[0][1];
  };
  const onMotion = changes('reduceMotionChanged');
  const onTransparency = changes('reduceTransparencyChanged');
  await act(() => onMotion(false));
  expect(screen.getByText('Employee · motion · opaque')).toBeTruthy();
  await rerender(tree(true));
  await act(() => onTransparency(false));
  expect(screen.getByText('Employee · still · opaque')).toBeTruthy();
  await rerender(tree(false));
  expect(screen.getByText('Employee · motion · photo')).toBeTruthy();
  await act(() => {
    onMotion(true);
    onTransparency(true);
  });
  expect(screen.getByText('Employee · still · opaque')).toBeTruthy();
});
