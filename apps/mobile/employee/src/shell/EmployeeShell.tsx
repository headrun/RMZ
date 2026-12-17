import { campusTheme, useGlassPreferences } from '@rmz/mobile-design-system';
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, type GestureResponderEvent, Platform, StyleSheet, View, useWindowDimensions } from 'react-native';
import Animated, { useAnimatedRef } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { DetailSheet } from '../components/DetailSheet';
import type { Panel, Tab } from '../navigation';
import { AccountPanel } from '../panels/AccountPanel';
import { ServicePanel } from '../panels/ServicePanel';
import { Home } from '../screens/Home';
import { Activity, Explore, Profile } from '../screens/Secondary';

import { CampusHeader } from './CampusHeader';
import { FRAME_WIDTH } from './layout';
import { TabDock } from './TabDock';
import { WebBounce } from './WebBounce';

const screens = { home: Home, explore: Explore, activity: Activity, profile: Profile };
const titles = {
  pass: 'Campus pass',
  notifications: 'Notifications',
  sos: 'SOS demo',
  campus: 'Campus map',
  signOut: 'Sign out',
  parking: 'Parking',
  invite: 'Invite a visitor',
  room: 'Book a room',
  order: 'Café Indigo',
} satisfies Record<Panel, string>;

type Trigger = GestureResponderEvent['currentTarget'];
type Sheet = { panel: Panel; visible: boolean; trigger?: Trigger };

const PanelBody = memo(function PanelBody({ panel, close }: { panel: Panel; close: () => void }) {
  switch (panel) {
    case 'parking':
    case 'invite':
    case 'room':
    case 'order':
      return <ServicePanel panel={panel} close={close} />;
    default:
      return <AccountPanel panel={panel} close={close} />;
  }
});

export function EmployeeShell() {
  const [tab, setTab] = useState<Tab>('home');
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [scrolled, setScrolled] = useState(false);
  const restore = useRef<Trigger | undefined>(undefined);
  const scroll = useAnimatedRef<Animated.ScrollView>();
  const { reduceMotion } = useGlassPreferences();
  const { width } = useWindowDimensions();
  const safe = useSafeAreaInsets();
  const outside = Math.max(0, (width - FRAME_WIDTH) / 2);
  const side = Math.max(0, safe.left - outside, safe.right - outside);
  const inset = side + (width <= 375 ? 14 : 18);

  const navigate = useCallback((next: Tab) => {
    if (next === tab) scroll.current?.scrollTo({ y: 0, animated: !reduceMotion });
    else {
      setScrolled(false);
      setTab(next);
    }
  }, [reduceMotion, scroll, tab]);
  const open = useCallback((panel: Panel, event?: GestureResponderEvent) => {
    const trigger = event?.currentTarget;
    setSheet((current) => current ?? { panel, visible: true, trigger });
  }, []);
  // The underlying controls become accessible again only after the last
  // detail has unmounted. Sign-out unmounts this shell and cancels restoration.
  useLayoutEffect(() => {
    if (Platform.OS === 'web') return;
    const node = restore.current;
    restore.current = sheet?.trigger;
    if (!sheet && typeof node === 'object' && node.isConnected) {
      AccessibilityInfo.sendAccessibilityEvent(node, 'focus');
    }
  }, [sheet]);
  const close = useCallback(() => {
    setSheet((current) => current?.visible ? { ...current, visible: false } : current);
  }, []);

  const page = useMemo(() => {
    const Screen = screens[tab];
    return <Screen open={open} navigate={navigate} />;
  }, [navigate, open, tab]);
  const blocked = sheet !== null;
  const hasPassCard = tab === 'home' || tab === 'profile';

  return (
    <>
      <View
        style={styles.fill}
        aria-hidden={blocked}
        accessibilityElementsHidden={blocked}
        importantForAccessibility={blocked ? 'no-hide-descendants' : 'auto'}
        pointerEvents={blocked ? 'none' : 'auto'}
      >
        <CampusHeader
          top={safe.top}
          inset={inset}
          open={open}
          showPass={!hasPassCard || scrolled}
          hasPassCard={hasPassCard}
        />
        <Animated.ScrollView
          key={tab}
          ref={scroll}
          role="tabpanel"
          style={styles.fill}
          contentContainerStyle={{ paddingHorizontal: inset, paddingTop: 10, paddingBottom: 24 }}
          scrollEnabled={!blocked}
          onScroll={(event) => setScrolled(event.nativeEvent.contentOffset.y > 100)}
          scrollEventThrottle={64}
          bounces={!reduceMotion}
          alwaysBounceVertical={!reduceMotion}
          overScrollMode={reduceMotion ? 'never' : 'always'}
          contentInsetAdjustmentBehavior="never"
          automaticallyAdjustContentInsets={false}
          showsVerticalScrollIndicator={false}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          removeClippedSubviews={false}
        >
          {Platform.OS === 'web' ? <WebBounce scroll={scroll}>{page}</WebBounce> : page}
        </Animated.ScrollView>
        <TabDock tab={tab} bottom={Math.max(safe.bottom, 10)} inset={side + 6} navigate={navigate} />
      </View>
      {sheet && (
        <DetailSheet
          title={titles[sheet.panel]}
          panel={sheet.panel}
          visible={sheet.visible}
          onDismiss={close}
          onClosed={() => setSheet(null)}
        >
          <PanelBody panel={sheet.panel} close={close} />
        </DetailSheet>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: campusTheme.colors.paper },
});
