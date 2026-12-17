import { LinearGradient } from 'expo-linear-gradient';
import { Image, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import Svg, { Image as SvgImage } from 'react-native-svg';

import { campusTheme } from '../theme/glass_tokens';

const campus = require('./campus.png');
const scenes = require('./scenes.png');

// The sheet has 3 columns and 4 rows. Trim the seams, then let the native
// viewport crop to the card's aspect ratio without measuring it in JS.
const tiles = {
  thali: [0, 0], wrap: [1, 0], coffee: [2, 0],
  badminton: [0, 1], wellness: [1, 1], meeting: [2, 1],
  event: [0, 2], shuttle: [1, 2], map: [2, 2],
  parking: [0, 3], service: [1, 3], parcel: [2, 3],
} as const;

export type EditorialScene = 'campus' | keyof typeof tiles;

export interface EditorialPhotoProps {
  scene: EditorialScene;
  /** Omit for a background that fills a positioned parent. */
  style?: StyleProp<ViewStyle>;
  /** Omit for decorative artwork behind a labelled action or heading. */
  accessibilityLabel?: string;
  shade?: boolean;
  testID?: string;
}

function PhotoTile({ scene }: { scene: keyof typeof tiles }) {
  const [column, row] = tiles[scene];
  const crop = `${column * 512 + 8} ${row * 256 + 4} 496 248`;
  return (
    <Svg aria-hidden width="100%" height="100%" viewBox={crop} preserveAspectRatio="xMidYMid slice">
      <SvgImage href={scenes} width={1536} height={1024} />
    </Svg>
  );
}

export function EditorialPhoto({
  scene, style = StyleSheet.absoluteFill, accessibilityLabel, shade = false, testID,
}: EditorialPhotoProps) {
  return (
    <View
      testID={testID}
      pointerEvents="none"
      accessible={!!accessibilityLabel}
      accessibilityRole={accessibilityLabel ? 'image' : undefined}
      accessibilityLabel={accessibilityLabel}
      aria-hidden={!accessibilityLabel}
      style={[styles.frame, style]}
    >
      {scene === 'campus'
        ? <Image aria-hidden accessible={false} source={campus} resizeMode="cover" style={styles.campus} />
        : <PhotoTile scene={scene} />}
      {shade && (
        <LinearGradient
          colors={campusTheme.photoShade}
          locations={campusTheme.photoStops}
          style={StyleSheet.absoluteFill}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  frame: { overflow: 'hidden', backgroundColor: campusTheme.colors.ink },
  campus: { width: '100%', height: '100%' },
});
