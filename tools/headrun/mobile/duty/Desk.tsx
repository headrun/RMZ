import { useEffect, useState, type ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { GlassPreferencesProvider, SpecularButton, campusTheme } from '../../../../packages/mobile-design-system/src/index';
import { useShiftSession, type OperationalApp, type Reconciliation } from '../../../../packages/mobile-auth-session/src/index';
import { createBrowserDuty, hasRelief, roles, type BrowserDuty, type BrowserRole } from './adapter';

export type Content = { children: ReactNode };
type Installation = {
  app: OperationalApp;
  commands: Reconciliation['commands'];
  install(duty: BrowserDuty, content: ReactNode): ReactNode;
};
const names = {
  guard: 'Security', parking: 'Parking', valet: 'Valet', runner: 'Runner',
  facilities: 'Facilities', reception: 'Reception', 'lobby-manager': 'Lobby manager',
};

function TopBar({ duty, notice, children }: Content & { duty: BrowserDuty; notice: string }) {
  const session = useShiftSession();
  const choices = roles[duty.adapter.app].flatMap(role => hasRelief(role)
    ? [{ role, relief: false }, { role, relief: true }] : [{ role, relief: false }]);
  const [selected, choose] = useState<{ role: BrowserRole; relief: boolean }>(choices[0]);
  const signedOut = session.phase === 'locked' && duty.ended();
  const role = session.phase === 'active' && session.isCurrent() && session.scope.role;
  const replacement = role && duty.replacement();
  const hint = (role === 'guard' || role === 'reception') && duty.scan ? 'Scan a current pilot QR from an image. The image stays on this device.'
    : role === 'facilities' ? 'Repair proof can use a sample. Upload a work photo to attach a private image.'
      : role === 'runner' && replacement ? 'Offer transfer to ' + replacement.assignment + '. Wait for acceptance.'
        : undefined;
  useEffect(() => {
    // The controller only reaches locked after the revocation reference is
    // cleared. Do not replace the document while cleanup or a retry is pending.
    if (signedOut) window.location.replace('/' + duty.adapter.app);
  }, [duty, signedOut]);

  return <View style={styles.screen}>
    <View style={styles.bar}>
      <Text style={styles.badge}><Text style={styles.brand}>Headrun pilot</Text> · Simulated operations only
        {replacement && session.phase === 'active' && session.scope.principal.startsWith('pilot-') &&
          (selected.relief ? ' · Officer B' : ' · Officer A')}</Text>
      {hint && <Text selectable style={styles.hint}>{hint}</Text>}
      {!signedOut && session.phase === 'locked' && choices.length > 1 && <View style={styles.choices}>
        {choices.map(({ role, relief }) => <SpecularButton key={role + String(relief)}
          label={names[role] + (relief ? ' B' : '')} compact selected={role === selected.role && relief === selected.relief}
          onPress={() => { if (session.phase === 'locked') { duty.choose(role, relief); choose({ role, relief }); } }} />)}
      </View>}
    </View>
    {!!notice && !signedOut && <Text accessibilityRole="alert" style={styles.notice}>{notice}</Text>}
    {!signedOut && children}
  </View>;
}

function Bound({ app, commands, install, children }: Installation & Content) {
  const [notice, notify] = useState('');
  const [duty] = useState(() => createBrowserDuty(app, commands, notify));
  return install(duty, <TopBar duty={duty} notice={notice}>{children}</TopBar>);
}

export function Desk(props: Installation & Content) {
  const [state, set] = useState<'waiting' | 'occupied' | 'unavailable' | 'ready'>('waiting');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const lock = new AbortController();
    const { signal } = lock;
    const acquire = async () => {
      if (!window.isSecureContext || !window.indexedDB || !navigator.locks || !crypto.subtle) {
        throw new Error('Protected storage unavailable');
      }
      // One controller per application and browser profile. Other applications
      // may run concurrently without sharing a shift, query cache or journal.
      await navigator.locks.request('rmz.shift.v1.' + props.app, { ifAvailable: true }, async lease => {
        if (signal.aborted) return;
        if (!lease) return set('occupied');
        set('ready');
        await new Promise<void>(release => signal.addEventListener('abort', () => release(), { once: true }));
      });
    };
    void acquire().catch(() => { if (!signal.aborted) set('unavailable'); });
    return () => lock.abort();
  }, [attempt, props.app]);
  return <GlassPreferencesProvider>
    {state === 'ready' ? <Bound {...props} /> :
      <View style={[styles.screen, styles.cover]}>
        <Text accessibilityLiveRegion="polite" style={styles.label}>
          {state === 'occupied' ? 'This desk is already open. Close the other tab before continuing.'
            : state === 'unavailable' ? 'Secure storage is unavailable. Use a supported browser to open this desk.'
              : 'Securing the desk…'}
        </Text>
        {state !== 'waiting' && <SpecularButton label="Try again"
          onPress={() => { set('waiting'); retry(attempt + 1); }} />}
      </View>}
  </GlassPreferencesProvider>;
}

const { colors, spacing, stroke, type } = campusTheme;
const styles = StyleSheet.create({
  screen: { flex: 1, minHeight: 0, backgroundColor: colors.paper },
  cover: { padding: spacing.xxl, alignItems: 'center', justifyContent: 'center', gap: spacing.lg },
  bar: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', justifyContent: 'space-between',
    backgroundColor: colors.subtle, borderBottomWidth: stroke.rule, borderBottomColor: colors.rule,
    paddingVertical: spacing.sm, paddingHorizontal: spacing.lg, gap: spacing.sm },
  badge: { ...type.caption, color: colors.muted, flexShrink: 1 },
  brand: { color: colors.ink, fontWeight: type.label.fontWeight },
  hint: { ...type.caption, color: colors.muted, flexShrink: 1 },
  choices: { flexDirection: 'row', flexWrap: 'wrap', maxWidth: '100%', gap: spacing.sm },
  label: { ...type.label, color: colors.ink },
  notice: { ...type.detail, color: colors.warning, padding: spacing.md, backgroundColor: colors.warningSoft },
});
