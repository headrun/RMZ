import { campusTheme } from '@rmz/mobile-design-system';
import { StyleSheet, Text, View } from 'react-native';
import Svg, { Circle, G, Path, Rect } from 'react-native-svg';

const { colors, radii, type } = campusTheme;

// Illustrate the diagram on the card without inventing a bay assignment.
// The actual level and bay are always the server's human-readable labels.
export function ParkingPlan({ title, subtitle, occupied }: { title: string; subtitle: string; occupied: boolean }) {
  return (
    <View style={styles.parking}>
      <View style={styles.drawing} aria-hidden>
        <Svg width="100%" height="100%" viewBox="0 0 350 185" preserveAspectRatio="xMaxYMax slice">
          <G fill="none" stroke={colors.mint} strokeWidth={1.15} strokeLinejoin="round" opacity={0.9}>
            <Path d="M-12 167 323 29l96 46M-5 180 323 45l93 46M-8 183 77 220M369 107 94 220" />
            <Path d="M0 176 0 136 335 -2M-4 132 335 -7M0 168l248-102M-3 173l251-103" />
            <Path d="M4 178 88 217M36 164l82 39M68 151l82 39M100 138l82 39M132 125l82 39M164 112l82 39M196 99l82 39M228 86l82 39M260 73l82 39M292 60l82 39" />
            <Path d="M14 189 318 63M52 199 350 78" />
            {[[40, 161], [136, 122], [232, 83], [328, 44], [167, 200], [263, 161], [359, 122]].map(([x, y]) => (
              <G key={x} transform={'translate(' + x + ' ' + y + ')'}>
                <Path fill={colors.ink} d="M-7 0v-36l8-4 7 4V0L0 4Z" />
                <Path d="M-7-36 0-32 8-36M0-32V4" />
              </G>
            ))}
            <Path d="M118 172l19-8-9-1m9 1-4 6m103-46 19-8-9-1m9 1-4 6" strokeLinecap="round" />
          </G>
          {occupied && (
            <G>
              <Path d="m174 142 31-13 28 14-31 13z" fill={colors.lime} />
              <Path d="M203 143c-3-8-13-15-13-25a13 13 0 1 1 26 0c0 10-10 17-13 25Z" fill={colors.lime} stroke={colors.ink} strokeWidth={2} />
              <Circle cx={203} cy={118} r={5.5} fill={colors.ink} />
            </G>
          )}
        </Svg>
      </View>
      <View style={styles.planText}>
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.subtitle}>{subtitle}</Text>
      </View>
    </View>
  );
}

// A schematic of the approved pilot landmarks. Only connect points when
// directions were returned by the server, never infer a straight-line path.
const points: Record<string, readonly [number, number]> = {
  'room-b': [267, 73], 'room-c': [267, 53], 'shared-space-a': [313, 53],
  'sports-hall': [156, 113], 'studio-a': [188, 113], 'gym-a': [203, 113], 'court-a': [220, 113],
  'locker-l12': [143, 113], 'locker-l18': [130, 113], 'shower-step-free': [143, 93], 'shower-standard': [156, 93],
  'stop-a': [72, 183], 'stop-b': [27, 183], courtyard: [20, 57],
  'parking-b1': [193, 155], 'parking-b2': [193, 182],
  'lobby-a': [72, 155], 'lift-a': [156, 155], 'room-a': [246, 73], 'desk-a': [298, 73], 'cafe-a': [72, 57],
};
const trees = [
  [12, 16, 11], [32, 13, 8], [51, 14, 10], [115, 22, 8], [135, 13, 11], [160, 19, 12],
  [179, 12, 6], [192, 21, 9], [19, 115, 12], [31, 131, 9], [13, 152, 10], [15, 177, 12],
  [103, 193, 12], [127, 196, 9], [145, 184, 7], [220, 160, 8], [228, 182, 12], [246, 191, 10],
  [285, 176, 7], [309, 163, 12], [320, 186, 10], [341, 173, 9], [333, 146, 7],
];

export function CampusPlan({ from, to, steps, current }: {
  from: string; to: string; steps?: readonly string[]; current?: string;
}) {
  const active = current ? points[current] : undefined;
  const start = points[from];
  const destination = points[to];
  if (!start || !destination) return null;
  const path = steps?.every(id => points[id]) ? steps.map((id, index) => {
    const [x, y] = points[id];
    const via = index > 0 && ((id === 'room-a' && steps[index - 1] === 'lift-a') ||
      (id === 'lift-a' && steps[index - 1] === 'room-a')) ? 'L156 73 ' : '';
    return via + (index ? 'L' : 'M') + x + ' ' + y;
  }).join(' ') : undefined;
  return (
    <View style={styles.plan} aria-hidden>
      <Svg viewBox="0 0 350 204" width="100%" height="100%">
        <Rect width={350} height={204} fill={colors.mint} opacity={0.55} />
        <G stroke={colors.paper} strokeLinecap="round" strokeLinejoin="round" fill="none">
          <Path d="M-10 85Q83 91 101 31L120 -6M44 216Q74 182 100 178T181 118Q202 109 249 140T356 134M196 226V165Q193 129 231 123L360 108" strokeWidth={14} />
          <Path d="M181 215V172M267 189V121M5 54H81M126 81H167" strokeWidth={7} />
        </G>
        {trees.map(([x,y,r]) => (
          <G key={x + '-' + y}>
            <Circle cx={x + 3} cy={y + 4} r={r} fill={colors.ink} opacity={0.12} />
            <Circle cx={x} cy={y} r={r} fill={colors.mint} stroke={colors.success} strokeOpacity={0.5} />
            <Path d={'M' + x + ' ' + y + 'l-3 -4m3 4 4-2m-4 2v5'} stroke={colors.success} opacity={0.5} />
          </G>
        ))}
        <G fill={colors.paper} stroke={colors.border} strokeWidth={1.2}>
          <Path d="M40 30H104V116H133V40H331V106H182V173H40Z" transform="translate(5 5)" opacity={0.45} fill={colors.border} />
          <Path d="M40 30H104V116H133V40H331V106H182V173H40Z" />
          <Path d="M40 87H63m20 0h21M40 129h23m19 0h22v-13M104 173v-10m0-22v-12M133 116v25h14m17 0h18M133 93h14m17 0h18m1-53v25m0 16v25M222 40v23m0 18v25m50-66v23m0 18v25" />
          <G strokeWidth={0.7} opacity={0.8}>
            <Path d="M109 149h25v17h-25zM113 149v17m4-17v17m4-17v17m4-17v17m4-17v17M143 107h27v13h-27zm0 18h27v10h-27z" />
            <Path d="M193 48h20v12h-20zM285 48h30v10h-30zM285 90h30v10h-30zM54 39h36v6h-36zM53 72h36v6h-36z" />
          </G>
        </G>
        {path && <Path d={path} stroke={colors.ink} fill="none" strokeWidth={5} strokeLinejoin="round" />}
        <Circle cx={start[0]} cy={start[1]} r={7} fill={colors.white} stroke={colors.ink} strokeWidth={3} />
        {active && path && (
          <Circle cx={active[0]} cy={active[1]} r={10} fill={colors.lime} stroke={colors.ink} strokeWidth={3} />
        )}
        <G transform={'translate(' + destination[0] + ' ' + destination[1] + ')'}>
          <Path d="M0 0c-5-8-12-15-12-22a12 12 0 1 1 24 0C12-15 5-8 0 0Z" fill={colors.lime} stroke={colors.ink} strokeWidth={2.5} />
          <Circle cy={-22} r={4.5} fill={colors.ink} />
        </G>
      </Svg>
    </View>
  );
}

const styles = StyleSheet.create({
  parking: { minHeight: 200, borderRadius: radii.card, backgroundColor: colors.ink, overflow: 'hidden', padding: 18 },
  drawing: { position: 'absolute', bottom: 0, right: 0, width: '100%', aspectRatio: 350 / 185, maxHeight: 208 },
  planText: { alignSelf: 'flex-start', backgroundColor: colors.ink, paddingRight: 5, paddingBottom: 4, borderRadius: radii.small },
  title: { ...type.display, color: colors.onInk },
  subtitle: { ...type.detail, color: colors.mutedOnInk },
  plan: { width: '100%', aspectRatio: 350 / 204, backgroundColor: colors.subtle, borderRadius: radii.card, overflow: 'hidden' },
});
