import type { PropsWithChildren } from 'react';
import { StyleSheet, View } from 'react-native';

import { campusTheme } from './theme/glass_tokens';

export function AmbientCanvas({ children }: PropsWithChildren) {
  return <View style={styles.canvas}>{children}</View>;
}

const styles = StyleSheet.create({
  canvas: { flex: 1, backgroundColor: campusTheme.colors.paper },
});
