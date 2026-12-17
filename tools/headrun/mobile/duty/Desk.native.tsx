import { GlassPreferencesProvider, SpecularButton, campusTheme } from '@rmz/mobile-design-system';
import { useShiftSession, type OperationalApp, type Reconciliation, type ShiftStorage } from '@rmz/mobile-auth-session';
import { useCallback, useState, type ReactNode } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import type { PilotSession } from '../../client';
import { createNativeDuty, prepareNativeDuty, type NativeDuty } from '../../native/duty';
import { NativeLogin } from '../../native/login';
import { nativeUUID, openNativeStorage } from '../../native/storage';
import { logoutNative } from '../../native/transport';

export type Content = { children: ReactNode };
type Installation = {
  app: OperationalApp;
  commands: Reconciliation['commands'];
  install(duty: NativeDuty, content: ReactNode): ReactNode;
};
const names = {
  guard: 'Security', parking: 'Parking', valet: 'Valet', runner: 'Runner',
  facilities: 'Facilities', reception: 'Reception', 'lobby-manager': 'Lobby manager',
};

function TopBar({ duty, notice, children, signOut }: Content & { duty: NativeDuty; notice: string; signOut(): void }) {
  const shift = useShiftSession();
  const [selected, choose] = useState(duty.choices[0]);
  const role = shift.phase === 'active' && shift.isCurrent() && shift.scope.role;
  const replacement = role && duty.replacement();
  const hint = role === 'guard' || role === 'reception' ? 'QR scanning is unavailable on this device.'
    : role === 'facilities' ? 'Repair evidence uses a sample photo. No photo is uploaded.'
      : role === 'runner' && replacement ? 'Offer transfer to ' + replacement.assignment + '. Wait for acceptance.'
        : undefined;

  return <View style={styles.screen}>
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.header}>
      <ScrollView contentContainerStyle={styles.bar}>
        <Text style={styles.badge}>Headrun pilot · Simulated operations only</Text>
        {!!role && selected && <Text style={styles.role}>
          {names[selected.role]}{selected.relief ? ' B' : ''}
        </Text>}
        {hint && <Text style={styles.hint} selectable>{hint}</Text>}
        {shift.phase === 'locked' && <View style={styles.choices}>
          {duty.choices.length > 1 && duty.choices.map(choice => <SpecularButton key={choice.role + String(choice.relief)}
            label={names[choice.role] + (choice.relief ? ' B' : '')} selected={choice === selected} compact
            onPress={() => {
              duty.choose(choice.role, choice.relief);
              choose(choice);
            }} />)}
          <SpecularButton label="Sign out" tone="secondary" compact onPress={signOut} />
        </View>}
      </ScrollView>
    </SafeAreaView>
    {!!notice && role && <Text accessibilityRole="alert" style={styles.notice}>{notice}</Text>}
    {selected ? children :
      <Text accessibilityRole="alert" style={styles.notice}>
        No eligible duty is assigned to this account. Sign out and contact your shift lead.
      </Text>}
  </View>;
}

function Bound({ app, commands, install, session, storage, children }: Installation & Content & {
  session: PilotSession; storage: ShiftStorage;
}) {
  const [notice, notify] = useState('');
  const [duty] = useState(() => createNativeDuty({
    app, storage, session, commands, notify, uuid: nativeUUID, logout: logoutNative,
  }));
  return install(duty, <TopBar duty={duty} notice={notice} signOut={session.close}>{children}</TopBar>);
}

export function Desk(props: Installation & Content) {
  const [storage, save] = useState<ShiftStorage>();
  const beforeLogin = useCallback(async () => {
    const vault = await openNativeStorage();
    await prepareNativeDuty({ app: props.app, storage: vault, uuid: nativeUUID, logout: logoutNative });
    save(vault);
  }, [props.app]);

  if (!__DEV__ || process.env.EXPO_PUBLIC_RMZ_PILOT !== '1') return props.children;
  return <GlassPreferencesProvider>
    <NativeLogin portal={props.app} beforeLogin={beforeLogin}>
      {session => storage && !session.signal.aborted &&
        <Bound {...props} key={session.sessionId} session={session} storage={storage} />}
    </NativeLogin>
  </GlassPreferencesProvider>;
}

const { colors, spacing, stroke, type } = campusTheme;
const styles = StyleSheet.create({
  screen: { flex: 1, minHeight: 0, backgroundColor: colors.paper },
  header: { maxHeight: '45%', backgroundColor: colors.subtle,
    borderBottomWidth: stroke.rule, borderBottomColor: colors.rule },
  bar: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', justifyContent: 'space-between',
    paddingVertical: spacing.sm, paddingHorizontal: spacing.lg, gap: spacing.sm },
  badge: { ...type.caption, color: colors.ink, flexShrink: 1 },
  role: { ...type.label, color: colors.ink, flexShrink: 1 },
  hint: { ...type.caption, color: colors.muted, flexShrink: 1 },
  choices: { flexDirection: 'row', flexWrap: 'wrap', maxWidth: '100%', gap: spacing.sm },
  notice: { ...type.detail, color: colors.warning, padding: spacing.md, backgroundColor: colors.warningSoft },
});
