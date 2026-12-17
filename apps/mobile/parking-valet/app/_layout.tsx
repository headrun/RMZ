import { CarFront } from 'lucide-react-native';
import { lazy, Suspense, useContext, useState } from 'react';
import { Slot } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { Platform, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { CampusBanner, CampusBrand, GlassPreferencesProvider, SpecularButton } from '@rmz/mobile-design-system';
import { OperationalScope, useOperationalSetup, useShiftSession, type ShiftSession } from '@rmz/mobile-auth-session';
import { Equipment, Shift } from '../src/device';
import { loadPilot } from '../src/pilot';
import { Notice, Page, ui } from '../src/surface';

const Pilot = loadPilot && lazy(loadPilot);

function Door({ session, ready }: { session: ShiftSession; ready: boolean }) {
  const equipment = useContext(Equipment);
  const [attempted, setAttempted] = useState(false);
  const phase = session.phase;
  const retry = phase === 'cleanupFailed' || phase === 'revocationPending';
  return (
    <Page centered>
      <View style={ui.entry}>
        <CampusBrand label="Parking & valet" />
        <CampusBanner icon={CarFront} />
        <View style={ui.stack}>
          <Text accessibilityRole="header" style={ui.title}>{retry ? 'Handover paused' : 'Tablet locked'}</Text>
          {!ready || phase === 'active' ? (
            <>
              <Notice>Ask your supervisor to connect this tablet to the assigned facility before starting work.</Notice>
              {phase === 'active' && <SpecularButton label="End shift" onPress={() => void session.lock()} />}
            </>
          ) : retry ? (
            <>
              <Notice>Reconnect to finish clearing the previous shift. Keep this tablet with you.</Notice>
              <SpecularButton label="Finish handover" onPress={() => void session.retryCleanup()} />
            </>
          ) : phase === 'locked' ? (
            <>
              <Notice>{attempted ? 'Duty could not be verified. Check your connection and shift assignment.'
                : 'Verify your on-duty assignment to open the correct workspace for this shift.'}</Notice>
              <SpecularButton label="Verify duty" onPress={() => {
                setAttempted(true);
                void session.resume();
              }} />
            </>
          ) : <Notice>{phase === 'checking' ? 'Verifying duty…' : 'Securing this tablet…'}</Notice>}
        </View>
        {equipment?.emergencyContact && <Notice>Emergency contact · {equipment.emergencyContact}</Notice>}
      </View>
    </Page>
  );
}

export default function Layout() {
  const session = useShiftSession();
  const installed = useOperationalSetup('parking-valet');
  const equipment = useContext(Equipment);
  // Metro resolves Desk.native for the pilot. Web exports and provisioned
  // devices already supply a verified installation above this layout.
  if (__DEV__ && process.env.EXPO_PUBLIC_RMZ_PILOT === '1' && Pilot && !installed && !equipment && session.phase === 'locked' &&
      (Platform.OS === 'ios' || Platform.OS === 'android')) {
    return <Suspense fallback={<ParkingLayout session={session} ready={false} />}>
      <Pilot><PilotLayout /></Pilot>
    </Suspense>;
  }
  return <ParkingLayout session={session} ready={installed && !!equipment} />;
}

function PilotLayout() {
  const session = useShiftSession();
  const configured = useOperationalSetup('parking-valet');
  const equipment = useContext(Equipment);
  return <ParkingLayout session={session} ready={configured && !!equipment} />;
}

function ParkingLayout({ session, ready }: { session: ShiftSession; ready: boolean }) {
  const locked = <Door session={session} ready={ready} />;
  return (
    <GestureHandlerRootView style={ui.safe}>
      <GlassPreferencesProvider>
        <StatusBar style="dark" />
        {ready && session.phase === 'active' && session.isCurrent()
          && (session.scope.role === 'parking' || session.scope.role === 'valet') ? (
            <OperationalScope session={session} app="parking-valet" fallback={locked}>
              <Shift.Provider key={session.generation} value={session}><Slot /></Shift.Provider>
            </OperationalScope>
          ) : locked}
      </GlassPreferencesProvider>
    </GestureHandlerRootView>
  );
}
