import { CampusBrand, CampusField, SpecularButton, campusTheme } from '@rmz/mobile-design-system';
import { useLayoutEffect, useReducer, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import { AppState, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ApiError } from '../../../packages/api-clients/src/index.ts';
import { signInNative, type NativePilotSession } from './session';
import { mobileApps, requestNativeCode, retirePriorLogin, type MailRequest, type MobilePortal } from './transport';

type Props = {
  portal: MobilePortal;
  beforeLogin?: () => Promise<void>;
  children(session: NativePilotSession): ReactNode;
};
type Verify = (method: 'email' | 'employer', code: string) => Promise<string | undefined>;
type Screen = { state: 'checking' | 'blocked' | 'uncertain' }
  | { state: 'login'; signal: AbortSignal; verify: Verify }
  | { state: 'ready'; session: NativePilotSession; touch: () => void };

export function NativeLogin(props: Props) {
  const [generation, restart] = useReducer(value => value + 1, 0);
  return <Boundary key={props.portal + generation} {...props} restart={restart} />;
}

function Boundary({ portal, children, beforeLogin, restart }: Props & { restart(): void }) {
  const [screen, show] = useState<Screen>({ state: 'checking' });
  const [visible, reveal] = useState(AppState.currentState === 'active');
  const frame = useRef<ComponentRef<typeof View>>(null);
  // One cleanup contract per generation. A rerender in a persistent shift
  // provider must not replace an operator's active session.
  const [prepare] = useState(() => beforeLogin);

  useLayoutEffect(() => {
    const lifetime = new AbortController();
    const { signal } = lifetime;
    let active = AppState.currentState === 'active';
    let current: NativePilotSession | undefined;
    let proving = false;
    let blocked = false;
    let idle: ReturnType<typeof setTimeout>;
    let refresh: ReturnType<typeof setTimeout>;
    let retry: ReturnType<typeof setTimeout>;
    let deadline = 0;

    function hide() {
      frame.current?.setNativeProps({ style: { opacity: 0 } });
    }
    function stop() {
      lifetime.abort();
      clearTimeout(idle);
      clearTimeout(refresh);
      clearTimeout(retry);
      current?.close();
    }
    function lock() {
      if (signal.aborted) return;
      hide();
      stop();
      restart();
    }
    function touch() {
      if (!current || signal.aborted || !active) return;
      if (deadline && Date.now() >= deadline) return lock();
      clearTimeout(idle);
      deadline = Date.now() + 300_000;
      idle = setTimeout(lock, 300_000);
    }
    async function check() {
      if (signal.aborted || !current || !active) return;
      if (Date.now() >= deadline || !await current.revalidate(signal)) return lock();
      if (!signal.aborted) refresh = setTimeout(check, 30_000);
    }
    const verify: Verify = async (method, code) => {
      if (signal.aborted || current || proving || !active) return;
      proving = true;
      try {
        const result = await signInNative(portal, method, code, signal);
        if (result.state === 'REVIEW') return result.caseId;
        if (signal.aborted || !active || result.session.signal.aborted) {
          result.session.close();
          lock();
          return;
        }
        current = result.session;
        current.signal.addEventListener('abort', lock, { once: true });
        touch();
        refresh = setTimeout(check, 30_000);
        show({ state: 'ready', session: current, touch });
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof ApiError && ['INVALID_INPUT', 'UNAUTHENTICATED', 'RATE_LIMITED'].includes(error.code)) {
          throw error;
        }
        // The server may have used the code. Keep it out of the retry path.
        show({ state: 'uncertain' });
      } finally {
        proving = false;
      }
    };
    const subscription = AppState.addEventListener('change', state => {
      if (signal.aborted) return;
      active = state === 'active';
      if (!active) {
        hide();
        if (current || proving) return lock();
      } else if (blocked) return lock();
      reveal(active);
    });

    // Mount the form only after local handover and scoped server revocation.
    // A failed check has a visible retry and automatically retries on resume.
    void Promise.resolve().then(async () => {
      if (signal.aborted) return;
      await prepare?.();
      if (signal.aborted) return;
      await retirePriorLogin(portal, signal);
      if (!signal.aborted) show({ state: 'login', signal, verify });
    }).catch(() => {
      if (signal.aborted) return;
      blocked = true;
      show({ state: 'blocked' });
      retry = setTimeout(() => { if (active) lock(); }, 30_000);
    });
    return () => {
      subscription.remove();
      const unmounting = current && !signal.aborted;
      stop();
      // An entry can unmount without an AppState transition. The protected
      // UUID remains available to retry if the process exits before the reply.
      if (unmounting) void current?.logout().catch(() => {});
    };
  }, [portal, prepare, restart]);

  if (screen.state === 'ready' && visible && !screen.session.signal.aborted) {
    return (
      <View ref={frame} key={screen.session.sessionId} style={styles.fill}
        onTouchStart={screen.touch} onAccessibilityTap={screen.touch}>
        {children(screen.session)}
      </View>
    );
  }
  return (
    <SafeAreaView style={styles.root}>
      <ScrollView keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets
        contentContainerStyle={styles.scroll}>
        <View ref={frame} style={[styles.form, { opacity: visible ? 1 : 0 }]}
          accessibilityElementsHidden={!visible} importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}>
          <CampusBrand label={mobileApps[portal] + ' · Headrun pilot'} />
          {portal === 'security' && <Text style={styles.body}>For urgent help, radio the control room or go to a staffed desk.</Text>}
          {screen.state === 'login' && <Access portal={portal} visible={visible} {...screen} />}
          {screen.state === 'checking' && <Text style={styles.body} accessibilityLiveRegion="polite">Checking access…</Text>}
          {screen.state === 'blocked' && <>
            <Text style={styles.heading} accessibilityRole="header">Sign-in is locked</Text>
            <Text style={styles.body} accessibilityRole="alert">
              We couldn’t confirm that the last session ended. Check your connection and try again.
            </Text>
            <SpecularButton label="Retry sign-out" onPress={restart} />
          </>}
          {screen.state === 'uncertain' && <>
            <Text style={styles.heading} accessibilityRole="header">We couldn’t confirm sign-in</Text>
            <Text style={styles.body} accessibilityRole="alert">
              Your code may have been used. Check access before requesting a new one.
            </Text>
            <SpecularButton label="Check access" onPress={restart} />
          </>}
          {portal === 'customer' && (screen.state === 'blocked' || screen.state === 'uncertain') &&
            <Text style={styles.detail}>For entry help, visit reception. For an emergency, contact local emergency services or campus security directly.</Text>}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

function Access({ portal, signal, verify, visible }: {
  portal: MobilePortal; signal: AbortSignal; verify: Verify; visible: boolean;
}) {
  const customer = portal === 'customer';
  const [intent, choose] = useState<MailRequest['intent']>(customer ? 'register' : 'login');
  const [email, setEmail] = useState('');
  const [company, setCompany] = useState<string>();
  const [code, setCode] = useState('');
  const [step, go] = useState<'start' | 'email' | 'employer' | 'review'>('start');
  const [reference, setReference] = useState('');
  const [resendAt, retryAfter] = useState(0);
  const [remaining, countdown] = useState(0);
  const [error, report] = useState('');
  const [busy, wait] = useState(false);
  const sending = useRef(false);
  const registering = intent === 'register';

  function clear() {
    setCode('');
    report('');
    setCompany(undefined);
    setEmail('');
    setReference('');
  }
  function start(next: MailRequest['intent']) {
    if (sending.current || signal.aborted) return;
    clear();
    choose(next);
    go('start');
  }
  useLayoutEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') return;
      // Keep only the empty code step when switching to the mail app.
      clear();
      if (step !== 'email') go('start');
    });
    return () => subscription.remove();
  }, [step]);
  useLayoutEffect(() => {
    if (step !== 'email' || !visible || !resendAt) return;
    function tick() { countdown(Math.max(0, Math.ceil((resendAt - Date.now()) / 1000))); }
    tick();
    const timer = setInterval(tick, 1_000);
    return () => clearInterval(timer);
  }, [resendAt, step, visible]);

  async function submit(action: 'request' | 'email' | 'employer') {
    if (signal.aborted || sending.current || !visible) return;
    sending.current = true;
    wait(true);
    report('');
    try {
      if (action === 'request') {
        await requestNativeCode(portal, { email, intent, ...(registering && company !== undefined && { companyCode: company }) }, signal);
        if (!signal.aborted) {
          setCode('');
          retryAfter(Date.now() + 60_000);
          go('email');
        }
      } else {
        setCode('');
        const caseId = await verify(action, code.trim());
        if (caseId && !signal.aborted) {
          clear();
          setReference(caseId);
          go('review');
        }
      }
    } catch (reason) {
      if (!signal.aborted) report(
        reason instanceof ApiError && reason.code === 'RATE_LIMITED' ? 'Please wait before trying again.' :
          action === 'request' ? reason instanceof ApiError && reason.code === 'INVALID_INPUT'
            ? 'Check the work email and any company ID.' : 'We couldn’t request a code. Check your connection and try again.' :
            action === 'email' ? 'Check your six-digit code or request a new one.' :
              'Check the employer code or ask your employer for a new one.',
      );
    } finally {
      sending.current = false;
      if (!signal.aborted) wait(false);
    }
  }

  const field = { autoCorrect: false, autoComplete: 'off', autoCapitalize: 'none', editable: !busy && visible } as const;
  if (step === 'review') return <>
    <Text style={styles.detail}>Email verified</Text>
    <Text style={styles.heading} accessibilityRole="header">Waiting for approval</Text>
    <Text style={styles.body}>An RMZ site administrator needs to approve your registration before you can use campus services.</Text>
    <Text style={styles.detail}>Review reference</Text>
    <Text style={styles.body} selectable>{reference}</Text>
    <Text style={styles.body}>After approval, sign in with the same work email and request a new code.</Text>
    <SpecularButton label="Go to sign in" onPress={() => start('login')} />
  </>;

  return <>
    {step === 'start' && <>
      <Text style={styles.heading} accessibilityRole="header">{customer ? 'Welcome to campus' : 'Sign in for duty'}</Text>
      {customer && <View style={styles.choices}>
        <SpecularButton label="Register" selected={registering} disabled={busy} style={styles.choice}
          onPress={() => start('register')} />
        <SpecularButton label="Sign in" selected={!registering} disabled={busy} style={styles.choice}
          onPress={() => start('login')} />
      </View>}
      <Text style={styles.body}>{registering ? 'Use your own headrun.com work email. New accounts may need approval.' :
        customer ? 'Use your registered work email.' : 'Use the work email linked to your pilot assignment.'}</Text>
      <CampusField {...field} label="Work email" keyboardType="email-address" value={email} maxLength={254}
        onChangeText={setEmail} />
      {registering && <>
        {company !== undefined && <CampusField {...field} label="Company ID" maxLength={32} value={company}
          onChangeText={setCompany} />}
        <SpecularButton label={company === undefined ? 'Add company ID' : 'Remove company ID'}
          disabled={busy} compact tone="secondary" onPress={() => setCompany(company === undefined ? '' : undefined)} />
      </>}
      <SpecularButton disabled={busy || !email.trim() || company?.trim() === ''} onPress={() => void submit('request')}
        label={busy ? 'Requesting code…' : registering ? 'Send registration code' : 'Send sign-in code'} />
      {customer && <SpecularButton label="Use an employer code" tone="secondary" disabled={busy}
        onPress={() => { clear(); go('employer'); }} />}
    </>}
    {step === 'email' && <>
      <Text style={styles.heading} accessibilityRole="header">Check your email</Text>
      <Text style={styles.body}>If you’re eligible, look for a six-digit code in your work email. It expires in 5 minutes.</Text>
      <CampusField {...field} key="otp" label="Email code" value={code} maxLength={6} keyboardType="number-pad"
        secureTextEntry autoComplete="one-time-code" onChangeText={setCode} autoFocus />
      <SpecularButton disabled={busy || !/^\d{6}$/.test(code)} onPress={() => void submit('email')}
        label={busy ? 'Checking…' : registering ? 'Verify and register' : 'Verify and sign in'} />
      {email !== '' && <SpecularButton disabled={busy || remaining > 0} tone="secondary"
        label={remaining > 0 ? 'Resend in ' + remaining + 's' : 'Resend code'} onPress={() => void submit('request')} />}
      <SpecularButton label="Go back" compact disabled={busy} tone="secondary" onPress={() => start(intent)} />
    </>}
    {step === 'employer' && <>
      <Text style={styles.heading} accessibilityRole="header">Employer access</Text>
      <Text style={styles.body}>Use the 43-character code from your employer within 10 minutes. No email or phone needed.</Text>
      <CampusField {...field} label="Employer code" value={code} secureTextEntry onChangeText={setCode} autoFocus />
      <SpecularButton disabled={busy || !/^[\w-]{43}$/.test(code.trim())} onPress={() => void submit('employer')}
        label={busy ? 'Checking…' : 'Continue'} />
      <SpecularButton label="Use work email" disabled={busy} tone="secondary" onPress={() => start('login')} />
    </>}
    {error !== '' && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
    <Text style={styles.detail}>Never share your code. For help with access, contact your site administrator.</Text>
  </>;
}

const { colors, spacing, type } = campusTheme;
const styles = StyleSheet.create({
  fill: { flex: 1 },
  root: { flex: 1, backgroundColor: colors.paper },
  scroll: { flexGrow: 1, justifyContent: 'center', padding: spacing.xxl },
  form: { alignSelf: 'center', maxWidth: 480, width: '100%', gap: spacing.lg },
  choices: { flexDirection: 'row', gap: spacing.md, flexWrap: 'wrap' },
  choice: { flex: 1, minWidth: 125 },
  heading: { ...type.title, color: colors.ink, marginTop: spacing.md },
  body: { ...type.body, color: colors.ink },
  detail: { ...type.detail, color: colors.muted },
  error: { ...type.body, color: colors.danger },
});
