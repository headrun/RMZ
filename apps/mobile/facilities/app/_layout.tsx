import { StatusBar } from 'expo-status-bar';
import { lazy, Suspense, useState, type ReactNode } from 'react';
import { Platform, ScrollView, Text, View } from 'react-native';
import { Slot } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Wrench } from 'lucide-react-native';
import { CampusBanner, CampusBrand, GlassPreferencesProvider, SpecularButton } from '@rmz/mobile-design-system';
import { OperationalScope, useOperationalSetup, useShiftSession, type ShiftSession } from '@rmz/mobile-auth-session';
import { loadPilot } from '../src/pilot';
import { Status, styles } from '../src/ui';

const Pilot = loadPilot && lazy(loadPilot);

const messages = {
  locked: 'Sign in to see the repairs assigned to your shift.',
  checking: 'Checking your duty and work area…',
  cleaning: 'Clearing this device for the next shift…',
  cleanupFailed: 'The device could not clear the previous shift. Retry or contact your shift lead.',
  revocationPending: 'Reconnect to finish signing out. This device stays locked until sign-out is confirmed.',
  active: 'This duty cannot open Facilities. Sign out and check your assignment.',
};

function Locked({ session, configured }: { session: ShiftSession; configured: boolean }) {
  const [attempted, setAttempted] = useState(false);
  const failed = attempted && session.phase === 'locked';
  const retry = session.phase === 'cleanupFailed' || session.phase === 'revocationPending';
  return (
    <ScrollView contentContainerStyle={styles.public}>
      <View style={styles.cover}>
        <CampusBrand label="Facilities" />
        <CampusBanner icon={Wrench} />
        <Text accessibilityRole="header" style={styles.hero}>Shift locked</Text>
        <View style={styles.stack}>
          <Status alert={retry || failed}>{!configured ?
            'This device needs setup. Ask your shift lead to connect it to Facilities.' :
            failed ? 'Duty could not be verified. Check your connection and shift assignment.' :
              messages[session.phase]}</Status>
          {configured && session.phase === 'locked' &&
            <SpecularButton label="Sign in for duty" onPress={() => { setAttempted(true); void session.resume(); }} />}
          {retry && <SpecularButton label="Retry cleanup" onPress={() => void session.retryCleanup()} />}
          {session.phase === 'active' &&
            <SpecularButton label="Sign out" onPress={() => void session.lock('sign-out')} />}
        </View>
        <Text style={[styles.meta, styles.safety]}>For an emergency, contact campus security directly.</Text>
      </View>
    </ScrollView>
  );
}

export default function RootLayout({ children, wrapped = false }: { children?: ReactNode; wrapped?: boolean } = {}) {
  const session = useShiftSession();
  const configured = useOperationalSetup('facilities');
  // The web export and provisioned devices already install a provider. Enter
  // the layout once beneath the native pilot so it reads that same controller.
  if (__DEV__ && process.env.EXPO_PUBLIC_RMZ_PILOT === '1' && Pilot &&
      (Platform.OS === 'ios' || Platform.OS === 'android') && !wrapped && !configured && session.phase === 'locked') {
    return <Suspense fallback={<SafeAreaView style={styles.screen}><Status>Preparing sign-in…</Status></SafeAreaView>}>
      <Pilot><RootLayout wrapped>{children}</RootLayout></Pilot>
    </Suspense>;
  }
  const locked = <Locked session={session} configured={configured} />;
  return (
    <GlassPreferencesProvider>
      <StatusBar style="dark" />
      <SafeAreaView style={styles.screen}>
        {configured && session.phase === 'active' && session.scope.role === 'facilities' && session.isCurrent()
          ? <OperationalScope app="facilities" key={session.generation} session={session} fallback={locked}>
              {children ?? <Slot />}
            </OperationalScope>
          : locked}
      </SafeAreaView>
    </GlassPreferencesProvider>
  );
}
