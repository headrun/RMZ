import { memo } from 'react';
import Svg, { G, Path } from 'react-native-svg';

import { campusTheme } from './theme/glass_tokens';

const { ink, mint } = campusTheme.colors;

// The panes widen toward the viewer. Keeping each façade in one path also
// keeps this static, decorative artwork inexpensive while the pass counts down.
function facade(x: number, roof: number, width: number, rise: number, bays: number, floors: number) {
  const right = x + width;
  const base = 227;
  const top = roof - rise;
  let path = 'M' + x + ' ' + base + 'V' + roof + 'L' + right + ' ' + top + 'V' + base + 'Z';
  for (let i = 1; i < bays; i++) {
    const t = i / bays;
    const offset = (t / (1.55 - 0.55 * t));
    path += ' M' + (x + width * offset) + ' ' + base + 'V' + (roof - rise * offset);
  }
  for (let i = 1; i < floors; i++) {
    const t = i / floors;
    path += ' M' + x + ' ' + (roof + t * (base - roof)) + 'L' + right + ' ' + (top + t * (base - top));
  }
  return path;
}
const skyline = [
  facade(84, 191, 102, 42, 8, 3),
  facade(193, 156, 76, 34, 5, 3),
  facade(277, 126, 222, 87, 9, 4),
  facade(515, 35, 141, 58, 4, 4),
].join(' ');

function Tree({ x, y, scale }: { x: number; y: number; scale: number }) {
  return (
    <G transform={`translate(${x} ${y}) scale(${scale})`} fill={ink}>
      <Path d="M-3 1Q-2-14-8-30L-23-53L-18-52L-6-39L-9-59L-6-62L1-36Q12-51 14-65L19-67Q18-56 14-49L29-60L32-58Q7-36 6-31Q1-20 4 2" />
      <Path d="M-19-49Q-30-42-31-50Q-41-44-44-49Q-54-47-55-54Q-65-53-63-60Q-78-62-68-69Q-73-77-62-77Q-66-87-52-84Q-54-91-41-89Q-47-94-35-96Q-42-108-28-107Q-27-113-16-109Q-12-120 0-114Q8-121 15-115Q25-120 30-111Q44-111 39-103Q49-106 52-97Q64-98 60-91Q72-93 70-83Q83-79 75-72Q88-66 80-62Q73-55 66-60Q60-50 49-56Q45-44 34-53Q28-47 22-55L16-53Q14-59 6-54Q0-52-2-58Q-7-51-14-57Q-13-51-19-49Z" />
      <Path fill="none" d="M-62-77Q-53-80-53-75Q-41-83-38-77Q-33-81-28-76M-39-89Q-31-92-29-85Q-24-88-19-85M-44-54Q-36-61-32-55Q-29-61-21-60Q-21-68-13-65Q-8-74 1-68Q7-72 12-68M-28-107Q-18-106-20-100Q-10-105-5-99Q-3-105 4-102Q5-107 10-107M-16-91Q-6-96-2-88Q8-93 11-85Q17-92 21-86Q31-92 37-86M30-111Q24-106 29-102Q11-102 18-95M60-91Q47-93 50-85Q44-86 43-81M76-72Q65-77 62-70Q58-75 52-70M28-59Q34-66 38-59Q45-68 44-73Q35-76 32-71Q28-77 20-72" />
    </G>
  );
}

/** An ornamental campus elevation. Place over spruce, in a 2:1 or wider area. */
export const PassIllustration = memo(function PassIllustration() {
  return (
    <Svg aria-hidden accessible={false} width="100%" height="100%" viewBox="0 0 600 240"
      preserveAspectRatio="xMidYMax slice">
      <G fill="none" stroke={mint} strokeWidth={1.15} strokeLinejoin="round" strokeLinecap="round">
        <Path d={skyline} />
        <Path d="M84 227V186L186 144V152M193 222V151L269 117V125M277 226V120L499 32L515 28L619-15 M84 217L186 204 M193 202L269 189 M277 138L499 57 M515 53L629 11" />
        <Path fill={ink} d="M185 228V143L193 141V228ZM188 143V228M269 228V116L277 113V228ZM273 115V228M361 229V100L370 97L376 101V229ZM364 99V228M370 97V228M499 228V32L506 28L515 30V228ZM503 29V228M510 30V228" />
        <Path d="M-3 229Q38 226 54 229L124 228L240 230H367L384 227H595M80 232H262M285 235H359 M243 220V208L253 206V220M260 220V205L265 204V220" />
        <Tree x={21} y={230} scale={0.46} />
        <Tree x={87} y={230} scale={1.49} />
        <Tree x={277} y={232} scale={0.32} />
        <Tree x={396} y={229} scale={0.31} />
        <Tree x={443} y={232} scale={0.79} />
        <Tree x={583} y={230} scale={0.59} />
        <Path fill={ink} d="M320 230q0-5 5-4q0-7 6-4q5-7 10 0q7-3 9 4q10-5 12 2q7-5 11-1q6-6 9 0q7-7 11 1q8-2 8 3M467 230q-2-5 6-5q3-7 9-3q1-9 10-6q3-10 12-5q12-2 10 10q9-7 12 2q10-5 13 2q8-3 10 4" />
      </G>
    </Svg>
  );
});
