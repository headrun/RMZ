import { campusTheme, SpringPressable, useGlassPreferences } from '@rmz/mobile-design-system';
import {
  Bell, Building2, ChevronDown, ChevronLeft, Clock3, QrCode, Sun, UserRound, X,
} from 'lucide-react-native';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentRef } from 'react';
import {
  AccessibilityInfo as NativeAccessibility, BackHandler, Platform, ScrollView, StyleSheet, Text, useWindowDimensions, View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { Tab } from '../../../../apps/mobile/employee/src/navigation';
import { FRAME_WIDTH } from '../../../../apps/mobile/employee/src/shell/layout';
import { Incidents, Pass, PassFormats, Sos, usePilotSos } from './Access';
import Commerce from './commerce';
import { PublicationUpdates } from './commerce/community';
import { AccessibilityInfo, useDisplay } from './Display';
import Finance from './finance';
import { Alerts } from './Notifications';
import { AccessReview, Entries, Pages, PilotInfo } from './Pages';
import { Privacy, PrivacySession } from './privacy';
import { CustomerScope, useCustomerScope } from './Scope';
import { titles, type Open, type Panel } from './widgets';
import Services from './services';
import { ShuttleUpdates } from './services/workplace';
import type { Customer } from './session';
import { Title } from './ui';

const { colors, radii, spacing, stroke, target, type } = campusTheme;
const tabs = [
  ['home', 'Today', Sun], ['explore', 'Campus', Building2], ['activity', 'Activity', Clock3], ['profile', 'Me', UserRound],
] as const;
type Page = { panel: Panel; recordId?: string; anchor: Element | null };
type Heading = { title: string; back: () => void };
type Register = (title: string, back: () => void) => () => void;
type PanelContext = {
  customer: Customer;
  open: Open;
  close: () => void;
  dispatch: ReturnType<typeof usePilotSos>;
};

function TopBar({ open, back, panel, scrolled, side, top }: {
  open: Open; back?: () => void; panel?: Panel; scrolled?: boolean; side: number; top: number;
}) {
  const { width } = useWindowDimensions();
  const pass = panel === 'pass';
  const { canRequestPass } = useCustomerScope();
  const quickPass = panel ? !pass : scrolled;
  const layout = width / useDisplay().scale;
  const space = layout - (quickPass ? 44 : 0);
  const name = space < 370 ? 'Headrun' : 'Headrun pilot';
  return (
    <View style={[styles.bar, { paddingHorizontal: side, paddingTop: top + spacing.sm }]}>
      {back ? (
        <View style={styles.lead}>
          <SpringPressable accessibilityLabel={pass ? 'Close campus pass' : 'Back'}
            style={styles.back} onPress={back}>
            {pass ? <X color={colors.onInk} size={28} /> : <ChevronLeft color={colors.ink} size={30} />}
          </SpringPressable>
        </View>
      ) : (
        <SpringPressable accessibilityLabel="Headrun pilot campus information" style={styles.brand}
          onPress={() => open('campus')}>
          <Text style={[styles.wordmark, space < 230 && styles.narrowMark]}>RMZ</Text>
          <View style={space < 314 ? undefined : styles.tenant}>
            {space >= 314 && <Text style={styles.name}>{name}</Text>}
            {space >= 235 && <ChevronDown aria-hidden size={17} strokeWidth={2.25} color={colors.ink} />}
          </View>
        </SpringPressable>
      )}
      <View style={styles.buttons}>
        {!panel && (
          <SpringPressable accessibilityLabel="Notifications" style={styles.touch} onPress={() => open('alerts')}>
            <Bell color={colors.ink} size={23} strokeWidth={stroke.icon} />
          </SpringPressable>
        )}
        {quickPass && (
          <SpringPressable accessibilityLabel={canRequestPass ? 'Open campus pass' : 'Check pass access'}
            style={styles.touch} onPress={() => open(canRequestPass ? 'pass' : 'membership')}>
            <QrCode color={colors.ink} size={23} strokeWidth={stroke.icon} />
          </SpringPressable>
        )}
        {panel !== 'sos' && (
          <SpringPressable accessibilityLabel="Send test SOS" style={styles.touch} onPress={() => open('sos')}>
            <Text style={[styles.sos, pass && styles.onPass]}>Test SOS</Text>
          </SpringPressable>
        )}
      </View>
    </View>
  );
}

function Navigation({ tab, navigate, side, bottom }: {
  tab: Tab; navigate: (tab: Tab) => void; side: number; bottom: number;
}) {
  return (
    <View style={[styles.nav, { marginHorizontal: side, paddingBottom: bottom }]} accessibilityRole="tablist">
      {tabs.map(([id, label, Icon]) => {
        const active = id === tab;
        const filled = active && (id === 'profile' || id === 'home');
        return (
          <SpringPressable key={id} accessibilityRole="tab" accessibilityLabel={label}
            accessibilityState={{ selected: active }} onPress={() => navigate(id)} style={styles.tab}>
            <Icon aria-hidden color={colors.ink} size={26} strokeWidth={active ? 2.15 : stroke.icon}
              fill={filled ? colors.ink : 'none'} />
            <Text style={[styles.tabLabel, active && styles.selected]}>{label}</Text>
          </SpringPressable>
        );
      })}
    </View>
  );
}

function Content({ page: { panel, recordId }, customer, open, dispatch, close, active, onPage }: PanelContext & {
  page: Page; onPage: Register; active: boolean;
}) {
  const { employee } = customer;
  switch (panel) {
    case 'pass': return <Pass customer={customer} open={open} />;
    case 'formats': return <PassFormats employee={employee} open={open} />;
    case 'history': return <Entries open={open} />;
    case 'alerts': return <Alerts employee={employee} open={open} />;
    case 'incidents': return <Incidents employee={employee} id={recordId} active={active} onPage={onPage} open={open} />;
    case 'sos': return <Sos employee={employee} dispatch={dispatch} active={active} open={open} />;
    case 'campus': return <PilotInfo customer={customer} open={open} />;
    case 'membership': return <AccessReview customer={customer} open={open} />;
    case 'accessibility': return <AccessibilityInfo open={open} />;
    case 'privacy': return <Privacy employee={employee} open={open} recordId={recordId} onPage={onPage} close={close} />;
    case 'payments':
    case 'benefits':
      return <Finance open={open} panel={panel} recordId={recordId} employee={employee} close={close} onPage={onPage} />;
    case 'shuttles':
      return <ShuttleUpdates session={customer.campusObserver} active={active}>
        <Services active={active} open={open} recordId={recordId} panel={panel} employee={employee}
          close={close} onPage={onPage} />
      </ShuttleUpdates>;
    case 'community':
      return <PublicationUpdates active={active}>
        <Commerce active={active} outletObserver={customer.outletObserver} open={open} panel={panel}
          recordId={recordId} employee={employee} close={close} onPage={onPage} />
      </PublicationUpdates>;
    case 'room':
    case 'order':
    case 'events':
    case 'retail':
      return <Commerce active={active} outletObserver={customer.outletObserver} open={open} panel={panel}
        recordId={recordId} employee={employee} close={close} onPage={onPage} />;
    default:
      return <Services active={active} open={open} recordId={recordId} panel={panel} employee={employee} close={close}
        onPage={onPage} mobilityObserver={customer.mobilityObserver} towerObserver={customer.towerObserver} />;
  }
}

// Keep the original form intact while a pass or test SOS is in the foreground.
// Hidden pages have no focus targets and a concealed pass has no live QR.
function Detail({ active, page, side, ...context }: PanelContext & {
  page: Page; active: boolean; side: number;
}) {
  const { close, open } = context;
  const { panel } = page;
  const pass = panel === 'pass';
  const safe = useSafeAreaInsets();
  const [steps, update] = useState<Heading[]>([]);
  const register: Register = useCallback((title, back) => {
    const step = { title, back };
    update(previous => [...previous, step]);
    return () => update(previous => previous.filter(item => item !== step));
  }, []);
  const last = steps.at(-1);
  const title = last?.title ?? titles[panel];
  const back = last?.back ?? close;
  const dialog = useRef<ComponentRef<typeof View>>(null);
  const heading = useRef<ComponentRef<typeof View>>(null);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  useLayoutEffect(() => {
    scroll.current?.scrollTo({ y: 0, animated: false });
    if (Platform.OS === 'web' && dialog.current instanceof HTMLElement) dialog.current.focus({ preventScroll: true });
  }, [title]);
  useLayoutEffect(() => {
    // A covered pass was destroyed, including its previous focus targets.
    // Return to the newly issued QR without scrolling the underlying form.
    if (active && pass) {
      scroll.current?.scrollTo({ y: 0, animated: false });
      if (Platform.OS === 'web' && dialog.current instanceof HTMLElement) dialog.current.focus({ preventScroll: true });
    }
  }, [active, pass]);
  useLayoutEffect(() => {
    if (Platform.OS !== 'web' && active && heading.current) NativeAccessibility.sendAccessibilityEvent(heading.current, 'focus');
  }, [active, title]);
  useEffect(() => {
    if (!active) return;
    if (Platform.OS !== 'web') {
      const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        back();
        return true;
      });
      return () => subscription.remove();
    }
    function key(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        back();
      }
      if (event.key !== 'Tab' || !(dialog.current instanceof HTMLElement)) return;
      const focusable = [...dialog.current.querySelectorAll<HTMLElement>('[tabindex="0"], input, textarea')]
        .filter(node => !node.matches(':disabled') && node.getClientRects().length);
      const target = event.shiftKey ? focusable.at(-1) : focusable[0];
      const end = event.shiftKey ? focusable[0] : focusable.at(-1);
      if (target && (document.activeElement === end || document.activeElement === dialog.current)) {
        event.preventDefault();
        target.focus();
      }
    }
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [active, back]);
  return (
    <View ref={dialog} role="dialog" accessibilityViewIsModal={active} accessibilityLabel={title} tabIndex={-1}
      accessibilityElementsHidden={!active} importantForAccessibility={active ? 'auto' : 'no-hide-descendants'}
      onAccessibilityEscape={active ? back : undefined}
      aria-hidden={!active} style={[styles.fill, pass && styles.pass, !active && styles.hide]}>
      <TopBar panel={panel} open={open} back={back} top={safe.top} side={side} />
      <ScrollView ref={scroll} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled"
        contentContainerStyle={[styles.detail, { paddingHorizontal: side, paddingBottom: safe.bottom + spacing.xxl }]}>
        {Platform.OS === 'web' ? <Title inverse={pass}>{title}</Title> : (
          <View ref={heading} accessible accessibilityRole="header" accessibilityLabel={title}>
            <Title inverse={pass}>{title}</Title>
          </View>
        )}
        {(active || (!pass && panel !== 'formats')) && <Content active={active} page={page} onPage={register} {...context} />}
      </ScrollView>
    </View>
  );
}

type ShellProps = { customer: Customer; signOut: () => void };

export function CustomerShell(props: ShellProps) {
  const { newId, resources, canRequestPass, issueGuestLink, chooseRepairPhoto, readRepairPhoto } = props.customer;
  return (
    <CustomerScope value={{ newId, resources, canRequestPass, issueGuestLink, chooseRepairPhoto, readRepairPhoto }}>
      <ActiveShell {...props} />
    </CustomerScope>
  );
}

function ActiveShell({ customer, signOut }: ShellProps) {
  const [tab, select] = useState<Tab>('home');
  const [stack, setStack] = useState<Page[]>([]);
  const [revision, refresh] = useState(0);
  const [scrolled, setScrolled] = useState(false);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const root = useRef<ComponentRef<typeof View>>(null);
  const restore = useRef<Element | null>(null);
  const dispatch = usePilotSos(customer.employee);
  const { width } = useWindowDimensions();
  const safe = useSafeAreaInsets();
  const layout = width / useDisplay().scale;
  const { reduceMotion } = useGlassPreferences();
  const outside = Math.max(0, (width - FRAME_WIDTH) / 2);
  const inset = Math.max(0, safe.left - outside, safe.right - outside);
  const side = inset + (layout < 350 ? spacing.md : spacing.lg);
  const current = stack.at(-1);
  function navigate(next: Tab) {
    if (current || customer.employee.signal.aborted) return;
    if (tab === next) scroll.current?.scrollTo({ y: 0, animated: !reduceMotion });
    else {
      select(next);
      setScrolled(false);
    }
  }
  const open: Open = (panel, recordId) => {
    if (!customer.canRequestPass && (panel === 'pass' || panel === 'formats')) panel = 'membership';
    if (customer.employee.signal.aborted || panel === current?.panel) return;
    if (current?.panel === 'pass' || current?.panel === 'formats') customer.employee.access.hidePass();
    if (panel === 'sos') dispatch.send();
    const page: Page = { panel, recordId, anchor: Platform.OS === 'web' ? document.activeElement : null };
    setStack(previous => {
      const existing = previous.findIndex(item => item.panel === panel);
      if (existing < 0) return [...previous, page];
      const prior = previous[existing];
      if (prior.recordId === recordId) return previous.slice(0, existing + 1);
      return [...previous.slice(0, existing), { ...page, anchor: prior.anchor }];
    });
  };
  function close() {
    if (!current || customer.employee.signal.aborted) return;
    if (current.panel === 'pass' || current.panel === 'formats') customer.employee.access.hidePass();
    restore.current = current.anchor;
    setStack(previous => previous.slice(0, -1));
    if (['order', 'room', 'events', 'community', 'invite', 'privacy', 'parking', 'payments', 'benefits'].includes(current.panel)) {
      refresh(n => n + 1);
    }
  }
  useLayoutEffect(() => {
    const node = restore.current;
    restore.current = null;
    if (Platform.OS !== 'web' || !node) return;
    if (node instanceof HTMLElement && node.isConnected && node.getClientRects().length) {
      node.focus({ preventScroll: true });
      return;
    }
    // A saved decision can remove the calling row, e.g. first-join consent.
    const fallback = current ? document.querySelector<HTMLElement>('[role="dialog"]:not([aria-hidden="true"])') : root.current;
    if (fallback instanceof HTMLElement) fallback.focus({ preventScroll: true });
  }, [current]);
  return (
    <PrivacySession employee={customer.employee}>
      <View ref={root} tabIndex={-1} style={[styles.fill, !!current && styles.hide]} aria-hidden={!!current}
        accessibilityElementsHidden={!!current} importantForAccessibility={current ? 'no-hide-descendants' : 'auto'}>
        <TopBar open={open} side={side} top={safe.top} scrolled={scrolled || tab === 'explore' || tab === 'activity'} />
        <ScrollView key={tab} role="tabpanel" ref={scroll} style={styles.fill}
          keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}
          contentContainerStyle={{ paddingHorizontal: side, paddingTop: spacing.lg, paddingBottom: spacing.xl }}
          onScroll={event => setScrolled(event.nativeEvent.contentOffset.y > 100)} scrollEventThrottle={64}>
          <Pages tab={tab} customer={customer} navigate={navigate} open={open}
            signOut={signOut} revision={revision} active={!current} />
        </ScrollView>
        <Navigation tab={tab} navigate={navigate} side={side} bottom={safe.bottom + spacing.sm} />
      </View>
      {stack.map(page => (
        <Detail key={page.panel + '/' + (page.recordId ?? '')} page={page} active={current === page} customer={customer}
          dispatch={dispatch} open={open} close={close}
          side={inset + (layout < 350 ? spacing.lg : 22)} />
      ))}
    </PrivacySession>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  hide: { display: 'none' },
  pass: { backgroundColor: colors.ink },
  bar: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' },
  lead: { flex: 1 },
  back: { minHeight: target.minimum, width: target.minimum, justifyContent: 'center', alignItems: 'center', marginLeft: -10 },
  buttons: { flexDirection: 'row', alignItems: 'center', alignSelf: 'center' },
  touch: { minHeight: target.minimum, minWidth: target.minimum, justifyContent: 'center', alignItems: 'center' },
  sos: {
    ...type.detail, fontWeight: '700', color: colors.danger, borderColor: colors.danger, borderWidth: 1.3,
    borderRadius: radii.small, paddingHorizontal: spacing.sm, paddingVertical: 3,
  },
  onPass: { color: colors.dangerOnInk, borderColor: colors.dangerOnInk },
  brand: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: target.minimum },
  wordmark: { ...type.title, fontWeight: '900', color: colors.ink, letterSpacing: -1.8 },
  narrowMark: { fontSize: 20, letterSpacing: -1 },
  tenant: {
    flexDirection: 'row', alignItems: 'center', flexShrink: 1, gap: spacing.xs,
    borderLeftWidth: 1, borderColor: colors.ink, paddingLeft: spacing.md,
  },
  name: { ...type.detail, flexShrink: 1, color: colors.ink, fontWeight: '600', letterSpacing: -0.3 },
  nav: {
    paddingTop: 3, borderTopWidth: 1, borderColor: colors.ink, flexDirection: 'row',
    justifyContent: 'space-between', alignItems: 'flex-start', gap: spacing.xs,
  },
  tab: { alignItems: 'center', paddingVertical: spacing.xs, flexShrink: 1, minWidth: target.minimum, width: '22%', gap: 2 },
  tabLabel: { ...type.caption, color: colors.ink, textAlign: 'center' },
  selected: { fontWeight: '700' },
  detail: { flexGrow: 1, gap: spacing.lg, paddingTop: spacing.sm },
});
