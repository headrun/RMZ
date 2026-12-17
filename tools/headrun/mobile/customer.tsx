import {
  campusTheme, GlassPreferencesProvider, SpecularButton,
} from '@rmz/mobile-design-system';
import { QuerySessionProvider } from '@rmz/query-hooks';
import { StatusBar } from 'expo-status-bar';
import { BadgeCheck, CloudOff, LockKeyhole, MapPin } from 'lucide-react-native';
import { useEffect, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { createStore, useStore } from 'zustand';

import { FRAME_WIDTH } from '../../../apps/mobile/employee/src/shell/layout';
import { observePilot, type PilotView } from '../client/observe';
import { chooseRepairPhoto, readRepairPhoto } from '../media/client';
import { CampusContact } from './customer/Contacts';
import { DisplayProvider } from './customer/Display';
import { bindCustomer, type Customer } from './customer/session';
import { CustomerShell } from './customer/Shell';
import { Body, Note, Title } from './customer/ui';

type Screen = Exclude<PilotView, { state: 'ready' }>
  | { state: 'ready'; customer: Customer; signOut: () => void; generation: number };

function SessionBoundary() {
  const [store] = useState(() => createStore<Screen>(() => ({ state: 'checking' })));
  const screen = useStore(store);
  const [checked, check] = useState(false);
  const content = useRef<ComponentRef<typeof View>>(null);

  useEffect(() => observePilot('customer', view => {
    check(false);
    if (view.state !== 'ready') return store.setState(view, true);
    const { session, signOut, generation } = view;
    void bindCustomer(session, session.close, { chooseRepairPhoto, readRepairPhoto }).then(customer => {
      if (session.signal.aborted || customer.employee.signal.aborted) return;
      store.setState({ state: 'ready', generation, customer, signOut: () => { void signOut(); } }, true);
    }).catch(() => session.close());
  }, () => {
    // Conceal the outgoing frame synchronously, before a pagehide snapshot.
    if (content.current instanceof HTMLElement) content.current.style.display = 'none';
  }), [store]);

  if (screen.state === 'ready') {
    return (
      <View ref={content} key={screen.generation} style={styles.fill}>
        <QuerySessionProvider session={screen.customer.observer}>
          <DisplayProvider>
            <CustomerShell customer={screen.customer} signOut={screen.signOut} />
          </DisplayProvider>
        </QuerySessionProvider>
      </View>
    );
  }
  const offline = screen.state === 'offline';
  const blocked = offline || screen.state === 'locked' || screen.state === 'error' || screen.state === 'pending';
  return (
    <ScrollView contentContainerStyle={styles.center} accessibilityLiveRegion="polite">
      <View key={screen.state} style={styles.message}>
        {screen.state === 'checking' ? <BadgeCheck size={56} color={campusTheme.colors.ink} /> :
          offline ? <CloudOff size={66} color={campusTheme.colors.ink} strokeWidth={1.5} /> :
            <LockKeyhole size={56} color={campusTheme.colors.ink} />}
        <Title>{offline ? 'You’re offline' : 'Headrun campus'}</Title>
        {screen.state === 'checking' && <Body>Checking your access…</Body>}
        {screen.state === 'ending' && <Body>Signing out…</Body>}
        {offline && <Body>Your pass is hidden. We’ll check your access again when you reconnect.</Body>}
        {offline && (
          <>
            <SpecularButton label="Try again" onPress={() => {
              if (navigator.onLine) window.location.replace('/customer');
              else check(true);
            }} />
            {checked && <Note>Still offline. Check Wi-Fi or mobile data and try again.</Note>}
          </>
        )}
        {screen.state === 'locked' && (
          <>
            <Body>Your employee session is locked.</Body>
            <Note>For an access review, contact your employer’s pilot administrator.</Note>
            <SpecularButton label="Check access" onPress={() => window.location.replace('/customer')} />
          </>
        )}
        {screen.state === 'error' && (
          <>
            <Body>We couldn’t verify your employee session.</Body>
            <SpecularButton label="Try again" onPress={screen.retry} />
          </>
        )}
        {screen.state === 'pending' && (
          <>
            <Body>The app is locked. We couldn’t confirm sign-out with the server.</Body>
            <SpecularButton label="Retry sign-out" onPress={screen.retry} />
          </>
        )}
        {blocked && (
          <View style={styles.fallback}>
            <MapPin aria-hidden size={26} color={campusTheme.colors.ink} />
            <View style={styles.fill}>
              <Body>For entry help, visit reception.</Body>
              <Note>Tell the lobby team your pass is unavailable and ask for an in-person identity check.</Note>
            </View>
          </View>
        )}
        <Body>For a real emergency, contact local emergency services or campus security directly.</Body>
        {blocked && <CampusContact desk="reception" />}
        {offline && <CampusContact desk="security" />}
      </View>
    </ScrollView>
  );
}

/** Expo web entry. The fixture-backed native preview is deliberately never mounted here. */
export default function CustomerApp(_props: { children?: ReactNode }) {
  return (
    <GestureHandlerRootView style={styles.root}>
      <StatusBar style="dark" />
      <GlassPreferencesProvider>
        <View style={styles.frame}>
          <SessionBoundary />
        </View>
      </GlassPreferencesProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: campusTheme.colors.subtle },
  frame: { flex: 1, width: '100%', maxWidth: FRAME_WIDTH, backgroundColor: campusTheme.colors.paper, alignSelf: 'center' },
  fill: { flex: 1 },
  center: { flexGrow: 1, justifyContent: 'center', padding: campusTheme.spacing.xxl },
  fallback: {
    flexDirection: 'row', gap: campusTheme.spacing.md, alignItems: 'flex-start', paddingVertical: campusTheme.spacing.lg,
    borderTopColor: campusTheme.colors.rule, borderTopWidth: 1,
  },
  message: { gap: campusTheme.spacing.xl },
});
