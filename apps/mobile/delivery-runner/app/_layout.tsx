import { StatusBar } from 'expo-status-bar';
import { ShoppingBag } from 'lucide-react-native';
import { lazy, Suspense, useState } from 'react';
import { Platform, ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Slot } from 'expo-router';
import { OperationalScope, useOperationalSetup, useShiftSession, type ShiftSession } from '@rmz/mobile-auth-session';
import { CampusBanner, CampusBrand, GlassPreferencesProvider, SpecularButton } from '@rmz/mobile-design-system';
import { RunnerDuty } from '../src/binding';
import { loadPilot } from '../src/pilot';
import { Heading, Notice, s } from '../src/ui';

const PilotRunner = loadPilot && lazy(loadPilot);

function PublicScreen({ session, configured }: { session: ShiftSession; configured: boolean }) {
  const [tried, setTried] = useState(false);
  const { phase } = session;
  const message = {
    locked: tried ? 'We could not verify this duty. Check with your dispatcher or sign in again.'
      : 'Sign in to see deliveries assigned to your outlet.',
    checking: 'Checking your assignment…',
    cleaning: 'Securing this phone for the next shift…',
    cleanupFailed: 'Cleanup is incomplete. Retry before the next runner signs in.',
    revocationPending: 'Reconnect to finish signing out and remove notifications.',
    active: 'This duty could not be verified. End the shift and sign in again.',
  }[phase];
  return (
    <ScrollView contentContainerStyle={[s.content, s.centered]}>
      <CampusBrand label="Delivery runner" />
      <CampusBanner icon={ShoppingBag} />
      <Heading>Delivery shift locked</Heading>
      <View style={s.stack}>
        <Notice>{configured ? message : 'Ask your dispatcher to set up this phone before starting a shift.'}</Notice>
        {configured && phase === 'locked' && (
          <SpecularButton label="Sign in" onPress={() => { setTried(true); void session.resume(); }} />
        )}
        {(phase === 'revocationPending' || phase === 'cleanupFailed') && (
          <SpecularButton label="Retry cleanup" onPress={() => void session.retryCleanup()} />
        )}
        {phase === 'active' && <SpecularButton label="End shift" onPress={() => void session.lock()} />}
      </View>
      <Text style={[s.label, s.divider]}>For urgent help, contact campus security at the nearest staffed desk.</Text>
    </ScrollView>
  );
}

export default function RunnerLayout({ installed = false }: { installed?: boolean } = {}) {
  const session = useShiftSession();
  const configured = useOperationalSetup('delivery-runner');
  // The web export already installs its own provider. On a pilot phone, mount
  // this gate once inside the verified duty, even if setup returns no provider.
  if (__DEV__ && process.env.EXPO_PUBLIC_RMZ_PILOT === '1' && PilotRunner &&
      !installed && !configured && session.phase === 'locked' &&
      (Platform.OS === 'ios' || Platform.OS === 'android')) {
    return <Suspense fallback={<SafeAreaView style={s.page}><Notice>Checking phone setup…</Notice></SafeAreaView>}>
      <PilotRunner><RunnerLayout installed /></PilotRunner>
    </Suspense>;
  }
  const locked = <PublicScreen session={session} configured={configured} />;
  return (
    <GlassPreferencesProvider>
      <StatusBar style="dark" />
      <SafeAreaView style={s.page}>
        {configured && session.phase === 'active' && session.scope.role === 'runner' && session.isCurrent()
          ? <OperationalScope key={session.generation} app="delivery-runner" session={session} fallback={locked}>
            <RunnerDuty.Provider value={session}><Slot /></RunnerDuty.Provider>
          </OperationalScope>
          : locked}
      </SafeAreaView>
    </GlassPreferencesProvider>
  );
}
