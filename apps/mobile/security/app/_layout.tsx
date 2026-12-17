import { StatusBar } from 'expo-status-bar';
import { GlassPreferencesProvider } from '@rmz/mobile-design-system';
import { OperationalScope, useOperationalSetup, useShiftSession, type ShiftSession } from '@rmz/mobile-auth-session';
import { Slot } from 'expo-router';
import { lazy, Suspense } from 'react';
import { Platform } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { ActiveContext } from '../src/device';
import { ControlRoom, Locked } from '../src/Locked';
import { loadPilot } from '../src/pilot';
import { Notice, styles } from '../src/ui';

const Pilot = loadPilot && lazy(loadPilot);

export default function SecurityLayout() {
  const session = useShiftSession();
  const ready = useOperationalSetup('security');
  // Web exports and provisioned tablets already have a provider above Router.
  // Only opt-in development builds load the native pilot's authentication UI.
  if (__DEV__ && process.env.EXPO_PUBLIC_RMZ_PILOT === '1' && Pilot && !ready && session.phase === 'locked' &&
      (Platform.OS === 'ios' || Platform.OS === 'android')) {
    return <Suspense fallback={<SafeAreaView style={[styles.root, styles.page]}>
      <Notice>Preparing pilot sign-in…</Notice>
      <ControlRoom />
    </SafeAreaView>}>
      <Pilot><PilotPost /></Pilot>
    </Suspense>;
  }
  return <Routes session={session} ready={ready} />;
}

function PilotPost() {
  const session = useShiftSession();
  const ready = useOperationalSetup('security');
  return <Routes session={session} ready={ready} />;
}

function Routes({ session, ready }: { session: ShiftSession; ready: boolean }) {
  const cover = <Locked session={session} ready={ready} />;
  return (
    <GlassPreferencesProvider>
      <StatusBar style="dark" />
      <SafeAreaView style={styles.root}>
        {session.phase === 'active' && session.scope.role === 'guard' && session.isCurrent() && ready
          ? <OperationalScope app="security" key={session.generation} session={session} fallback={cover}>
            <ActiveContext.Provider value={session}><Slot /></ActiveContext.Provider>
          </OperationalScope>
          : cover}
      </SafeAreaView>
    </GlassPreferencesProvider>
  );
}
