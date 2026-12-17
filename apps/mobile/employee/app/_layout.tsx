import { campusTheme, GlassPreferencesProvider } from '@rmz/mobile-design-system';
import { Slot } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { StyleSheet, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';

import { FRAME_WIDTH } from '../src/shell/layout';

export default function EmployeeLayout() {
  return (
    <GestureHandlerRootView style={styles.root}>
      <StatusBar style="dark" />
      <GlassPreferencesProvider>
        <View style={styles.frame}>
          <Slot />
        </View>
      </GlassPreferencesProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: campusTheme.colors.subtle },
  frame: {
    flex: 1, width: '100%', maxWidth: FRAME_WIDTH, alignSelf: 'center',
    backgroundColor: campusTheme.colors.paper,
  },
});
