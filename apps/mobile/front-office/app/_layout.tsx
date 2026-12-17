import { StatusBar } from 'expo-status-bar';
import { Slot } from 'expo-router';
import { lazy, Suspense } from 'react';
import { Platform, ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ConciergeBell } from 'lucide-react-native';
import { CampusBanner, CampusBrand, GlassPreferencesProvider, SpecularButton } from '@rmz/mobile-design-system';
import { OperationalScope, useOperationalSetup, useShiftSession, type ShiftSession } from '@rmz/mobile-auth-session';

import { WorkContext } from '../src/runtime';
import { loadPilot } from '../src/pilot';
import { styles } from '../src/ui';

const Pilot = loadPilot && lazy(loadPilot);

const status = {
  locked: 'Sign in to open your assigned desk.',
  checking: 'Checking your duty…',
  cleaning: 'Clearing the desk for the next shift…',
  cleanupFailed: 'This device is still locked. Try cleanup again or contact your shift lead.',
  revocationPending: 'Waiting for a connection to finish sign-out. Reconnect and retry.',
  active: 'This duty cannot open the desk. Sign out and check your assignment.',
};

function Locked({ session, configured }: { session: ShiftSession; configured: boolean }) {
  const retry = session.phase === 'cleanupFailed' || session.phase === 'revocationPending';
  return (
    <ScrollView contentContainerStyle={styles.public}>
      <View style={styles.cover}>
        <CampusBrand label="Front office" />
        <CampusBanner icon={ConciergeBell} />
        <Text style={styles.title} accessibilityRole="header">Desk locked</Text>
        <Text accessibilityLiveRegion="polite" style={styles.text}>
          {configured ? status[session.phase] : 'This device is not connected to a desk. Contact your shift lead.'}
        </Text>
        {configured && session.phase === 'locked' && <SpecularButton label="Sign in" onPress={() => void session.resume()} />}
        {retry && <SpecularButton label="Retry cleanup" onPress={() => void session.retryCleanup()} />}
        {session.phase === 'active' && <SpecularButton label="Sign out" onPress={() => void session.lock('sign-out')} />}
        <Text style={[styles.muted, styles.card]}>For urgent help, contact campus security directly.</Text>
      </View>
    </ScrollView>
  );
}

export default function RootLayout() {
  const session = useShiftSession();
  const configured = useOperationalSetup('front-office');
  // Installed desks and the web export already wrap this route. Metro resolves
  // the pilot's native duty adapter only for an opted-in development build.
  if (__DEV__ && process.env.EXPO_PUBLIC_RMZ_PILOT === '1' && Pilot && !configured && session.phase === 'locked' &&
      (Platform.OS === 'ios' || Platform.OS === 'android')) {
    return <Suspense fallback={<SafeAreaView style={styles.page}>
      <Text accessibilityLiveRegion="polite" style={styles.text}>Preparing desk sign-in…</Text>
    </SafeAreaView>}>
      <Pilot><PilotDesk /></Pilot>
    </Suspense>;
  }
  return <DeskRoutes session={session} configured={configured} />;
}

function PilotDesk() {
  const session = useShiftSession();
  const configured = useOperationalSetup('front-office');
  return <DeskRoutes session={session} configured={configured} />;
}

function DeskRoutes({ session, configured }: { session: ShiftSession; configured: boolean }) {
  const locked = <Locked session={session} configured={configured} />;
  return (
    <GlassPreferencesProvider>
      <StatusBar style="dark" />
      <SafeAreaView style={styles.page}>
        {configured && session.phase === 'active' && session.isCurrent() && ['reception', 'lobby-manager'].includes(session.scope.role)
          ? <OperationalScope session={session} app="front-office" fallback={locked}>
              <WorkContext.Provider key={session.generation} value={session}>
                <Slot />
              </WorkContext.Provider>
            </OperationalScope>
          : locked}
      </SafeAreaView>
    </GlassPreferencesProvider>
  );
}
