import assert from 'node:assert/strict';
import test from 'node:test';

import { checkPresentation } from './presentation.mjs';

const mobile = 'apps/mobile/employee/src/Home.tsx';
const web = 'apps/web/visitor/src/Home.jsx';
const css = 'packages/web-ui/src/theme.css';
const shared = 'packages/mobile-design-system/src/GlossySurface.tsx';

function check(path, text, lines = [], rule = /packages\/design-tokens/) {
  const errors = checkPresentation([{ path, text }]);
  assert.deepEqual(errors.map((message) => message.split(': ').at(0)), lines.map((line) => `${path}:${line}`));
  for (const error of errors) assert.match(error, rule);
}

test('a replacement design can use opaque surfaces, new controls and different navigation', () => {
  const redesign = [
    { path: 'packages/design-tokens/src/brand.ts', text: "export const paper = '#fffaf0';" },
    { path: 'packages/mobile-design-system/src/ActionRow.tsx', text: `
      import { Pressable } from 'react-native';
      import { paper } from '@rmz/design-tokens';
      export const ActionRow = props => <Pressable {...props} style={{ backgroundColor: paper }} />;
    ` },
    { path: mobile, text: `
      import { ActionRow } from '@rmz/mobile-design-system';
      export const Home = ({ navigate }) => (
        <ActionRow accessibilityLabel="Show pass" onPress={() => navigate('pass')} />
      );
    ` },
    { path: css, text: '.navigation { background: var(--paper); display: grid; }' },
  ];
  assert.deepEqual(checkPresentation(redesign), []);
  const offToken = redesign.map((file) => ({
    ...file, text: file.text.replace('backgroundColor: paper', "backgroundColor: '#fffaf0'"),
  }));
  assert.match(checkPresentation(offToken).join('\n'), /ActionRow\.tsx:.*shared color/);
});

test('one palette owner for native styles, optical layers, SVG and web utilities', () => {
  check(mobile, [
    'const s = { color: "#FFF", borderColor: "#ffff" };',
    'const t = <Svg fill="#f0F011aa" />;',
    'const rim = `rgba(10,10,20,${alpha})`;',
    'const mask = "linear-gradient(#000 0 0, transparent)";',
    'const card = <View className="bg-[#384A9C]/60" />;',
    'const shadow = "0 1px 2px #0003";',
    'const classes = "shadow-[0_0_2px_#ff0]";',
    'const border = "border-[color:#abc]";',
  ].join('\n'), [1, 2, 3, 4, 5, 6, 7, 8]);
  check(shared, 'const glass = ["#456789", "hsla(0,0%,100%,0)"];', [1]);
  check(web, '<div className="hover:text-[oklch(0.2_0.1_30)]" />', [1]);
  check('packages/web-ui/tailwind.config.cjs', "exports.brand = '#cafe';", [1]);
  check('packages/design-tokens/src/index.ts', 'const accent = "#123";');
  check('packages/design-tokens/theme.css', ':root { --accent: rgb(0 0 0) }');
});

test('CSS inspects declarations, custom-property fallbacks and @apply, preserving line numbers', () => {
  check(css, [
    '/* #faa, rgb(0 0 0) */ #aaa:hover, #fff {',
    '  --local: #ccddee;',
    '  background: linear-gradient(',
    '     hsl(300deg 70% 50%),',
    '     var(--brand, #abc));',
    '  color: color(display-p3 1 0 0);',
    '  @apply bg-[#ced123];',
    '  box-shadow: 0 0 0 rgb(var(--brand) / 50%);',
    '  content: "#bbb"; fill: url(#eee);',
    '  border-color: currentColor;',
    '}',
  ].join('\n'), [2, 4, 5, 6, 7]);
});

test('named colors apply to paint and utilities while product names and icon labels stay valid', () => {
  check(shared, `
    const style = { backgroundColor: 'white' };
    const logo = <Svg stroke="DodgerBlue" />;
    const item = <Text className="hover:text-[red]">Orange</Text>;
    const product = { label: 'Orange', icon: 'Lime' };
    const body = <View className="bg-[transparent] text-[var(--red)]" />;
    const gradient = <LinearGradient colors={['red', colors.accent]} />;
  `, [2, 3, 4, 7]);
  check(css, '.box { color: rebeccapurple }\n.badge { @apply bg-[black] }', [1, 2]);
});

test('references, order numbers, prose, comments, tokens and transparent remain legal', () => {
  check(web, `
    // color: '#123456'
    const toast = 'Order #284 confirmed';
    const label = 'Order: #284';
    const activityId = '#123';
    const fragment = '#bad';
    const item = document.querySelector('#abc');
    const link = <a href={'#def'} id="#abc" className="text-[var(--accent)]" />;
    const image = <path fill="url(#cafe)" xlinkHref="#ace" />;
    const src = 'https://example.com/room#abc';
    const style = { color: t.foreground, backgroundColor: 'transparent' };
  `);
});

test('native controls require a shared component, including renamed and namespace imports', () => {
  check(mobile, `
    import { Pressable as Hit } from 'react-native';
    import { TouchableOpacity } from 'react-native-gesture-handler';
    import * as Native from 'react-native';
    const link = <Native.Button />;
    const { TouchableHighlight: Tap } = require('react-native');
    const raw = Native['TouchableWithoutFeedback'];
    export { Button as HitButton } from 'react-native';
    const { Pressable: Shortcut } = await import('react-native');
    const child = <Native.Pressable>
      <Thing />
    </Native.Pressable>;
  `, [2, 3, 5, 6, 7, 8, 9, 10], /shared mobile control/);
  check(mobile, `
    import { View, ScrollView, type Pressable, type PressableProps } from 'react-native';
    import { SpringPressable, SpecularButton } from '@rmz/mobile-design-system';
    const view = <ScrollView><View><SpringPressable /><SpecularButton /></View></ScrollView>;
  `);
  check(shared, "import { Pressable } from 'react-native';");
  check(web, "import { Button } from '@rmz/web-ui';");
});

test('timing is checked in interaction handlers, leaving ambient and reduced motion intact', () => {
  check(mobile, `
    import { Animated as Motion, Easing } from 'react-native';
    import { withTiming as tween, withSpring } from 'react-native-reanimated';
    const show = () => tween(1, { easing: Easing.linear });
    function hide() { Motion.timing(opacity, config).start(); }
    const a = <SpringPressable onPress={show} onPressOut={hide}
      onPressIn={() => { x.value = tween(1); }}
      onFocus={() => { y.value = reduced ? 1 : withSpring(1, springs.snappy); }} />;
    const pan = Gesture.Pan().onEnd(() => { x.value = tween(0); });
    const ambient = withRepeat(tween(1, { duration: 8000 }), -1, true);
    const glow = { animationTimingFunction: cubicBezier(0.37, 0, 0.63, 1) };
    const props = { onPress: () => tween(0) };
  `, [4, 5, 7, 9, 12], /shared springs/);
});

test('mobile springs share physics while gesture and accessibility options stay local', () => {
  check(mobile, `
    import { withSpring, withSpring as animate } from 'react-native-reanimated';
    import { Animated } from 'react-native';
    withSpring(1, { stiffness: 420 });
    animate(1, { ...springs.snappy, damping: 20 });
    const custom = { mass: 0.85 } as const;
    Animated.spring(x, { ...custom, toValue: 1 }).start();
  `, [4, 5, 6], /shared spring preset/);
  check(mobile, `
    import { withSpring, ReduceMotion } from 'react-native-reanimated';
    import { springs } from '@rmz/mobile-design-system';
    const spring = { ...springs.fluid, reduceMotion: ReduceMotion.Never };
    position.set(withSpring(0, spring));
    position.set(withSpring(0, { ...springs.snappy, velocity, overshootClamping: true }));
    active.set(reduceMotion ? value : withSpring(value, springs.snappy));
    const parcel = { mass: 2, width: 100 };
  `);
});

test('paginated native lists use FlashList while bounded lists stay valid', () => {
  check(mobile, `
    import { FlatList as List, ScrollView } from 'react-native';
    import Animated from 'react-native-reanimated';
    import { FlashList } from '@shopify/flash-list';
    const orders = <List data={orders} onEndReached={load} />;
    const history = <Animated.FlatList data={events} onStartReached={load} />;
    const choices = <List data={['A', 'B']} />;
    const visitors = <FlashList data={visitors} onEndReached={load} />;
    const content = <ScrollView>{items}</ScrollView>;
  `, [5, 6], /FlashList/);
});
