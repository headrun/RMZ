import type { PropsWithChildren } from 'react';
import { Image, StyleSheet, View, type ImageSourcePropType, type StyleProp, type ViewStyle } from 'react-native';

import type { BackdropProps } from './Backdrop';
import { campusTheme } from './theme/glass_tokens';

export type GlossySurfaceProps = PropsWithChildren<BackdropProps & {
  style?: StyleProp<ViewStyle>;
  contentStyle?: StyleProp<ViewStyle>;
  /** Both solid and legacy glass variants have an opaque backing. */
  mode?: 'glass' | 'solid' | 'image';
  imageSource?: ImageSourcePropType;
  tint?: string;
  /** Legacy ornament requests no longer change the surface. */
  lip?: boolean;
  shadow?: boolean;
}>;

export function GlossySurface({
  children, radius = campusTheme.radii.card, mode, imageSource, tint, style, contentStyle,
}: GlossySurfaceProps) {
  const corners = { borderRadius: radius };
  return (
    <View style={[styles.surface, style, corners]}>
      {mode === 'image' && imageSource != null && (
        <Image source={imageSource} resizeMode="cover" accessible={false} style={[styles.photo, corners]} />
      )}
      {tint && <View aria-hidden pointerEvents="none" style={[StyleSheet.absoluteFill, corners, { backgroundColor: tint }]} />}
      <View style={[styles.content, contentStyle]}>{children}</View>
    </View>
  );
}

const styles = StyleSheet.create({
  surface: { backgroundColor: campusTheme.colors.white },
  photo: { ...StyleSheet.absoluteFill, width: '100%', height: '100%' },
  content: { flexGrow: 1 },
});
