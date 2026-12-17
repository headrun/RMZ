import { type ShiftSession } from '@rmz/mobile-auth-session';
import { CampusBanner, CampusBrand } from '@rmz/mobile-design-system';
import { KeyRound, LifeBuoy, Radio, ShieldCheck } from 'lucide-react-native';
import { useContext, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { SecurityDeviceContext } from './device';
import { Action, Notice, spacing, styles } from './ui';

export function ControlRoom() {
  const device = useContext(SecurityDeviceContext);
  const [failed, setFailed] = useState(false);
  const [calling, setCalling] = useState(false);
  async function contact() {
    if (!device?.contactControl || calling) return;
    setCalling(true);
    try { await device.contactControl(); setFailed(false); }
    catch { setFailed(true); }
    finally { setCalling(false); }
  }
  return (
    <View style={local.contact}>
      {device?.contactControl && <Action tone="quiet" icon={Radio} disabled={calling}
        label={calling ? 'Connecting…' : 'Contact control room'} onPress={contact} />}
      {(!device?.contactControl || failed) && <Notice error={failed}>For urgent help, radio the control room or go to a staffed desk.</Notice>}
    </View>
  );
}

const status = {
  checking: 'Checking your shift…',
  cleaning: 'Securing this tablet…',
  cleanupFailed: 'Cleanup failed. Keep the tablet locked and contact your shift lead.',
  revocationPending: 'Sign-out pending. Reconnect to finish securing this tablet.',
  active: 'Unable to confirm this assignment. Lock the tablet and sign in again.',
  locked: 'Sign in to open your assigned post and receive SOS calls.',
};

export function Locked({ session, ready }: { session: ShiftSession; ready: boolean }) {
  const [tried, setTried] = useState(false);
  const retry = session.phase === 'cleanupFailed' || session.phase === 'revocationPending';
  return (
    <ScrollView contentContainerStyle={local.wrap}>
      <View style={local.card}>
        <CampusBrand label="Security" />
        <CampusBanner icon={ShieldCheck} />
        <Text accessibilityRole="header" style={styles.title}>Shift locked</Text>
        <Notice error={retry || (tried && session.phase === 'locked')}>
          {!ready ? 'This tablet needs setup. Ask your shift lead to connect it.'
            : tried && session.phase === 'locked' ? 'Shift not verified. Check your assignment and sign in again.'
              : status[session.phase]}
        </Notice>
        {ready && session.phase === 'locked' && <Action label="Sign in for shift" icon={KeyRound}
          onPress={() => { setTried(true); void session.resume(); }} />}
        {retry && <Action label="Retry cleanup" icon={LifeBuoy} onPress={() => { void session.retryCleanup(); }} />}
        {session.phase === 'active' && <Action label="Lock tablet" onPress={() => { void session.lock(); }} />}
        <View style={styles.rule}><ControlRoom /></View>
      </View>
    </ScrollView>
  );
}

const local = StyleSheet.create({
  wrap: { flexGrow: 1, padding: spacing.xl, justifyContent: 'center', alignItems: 'center' },
  card: { maxWidth: 480, width: '100%', gap: spacing.xl },
  contact: { gap: spacing.md, flexShrink: 1 },
});
