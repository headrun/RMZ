import {
  ArrowDown, CarFront, CircleCheck, Clock3, Coffee, MapPin, Sandwich, type LucideIcon,
} from 'lucide-react-native';
import { useEffect, useState, type ReactNode } from 'react';
import { Image, StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import { campusTheme, EditorialPhoto, Materialize, SpecularButton } from '@rmz/mobile-design-system';
import { ServiceGlyph } from '../art/ServiceGlyph';
import { campusTime, EMPLOYEE, MENU, useCampus, useNow, type MenuItem, type Order } from '../domain';
import type { PanelProps, Service } from '../navigation';
import { SchedulePanel } from './services/SchedulePanel';
import { Option } from './services/Selection';

const { colors, radii, type } = campusTheme;
const flatWhite = require('../../assets/flat-white.png');

export function ServicePanel({ panel, close }: PanelProps & { panel: Service }) {
  switch (panel) {
    case 'parking': return <ParkingPanel close={close} />;
    case 'order': return <OrderPanel close={close} />;
    case 'invite':
    case 'room': return <SchedulePanel key={panel} kind={panel} close={close} />;
  }
}

function Step({ icon: Icon, title, children, last, complete }: {
  icon: LucideIcon;
  title: string;
  children: ReactNode;
  last?: boolean;
  complete?: boolean;
}) {
  return (
    <View style={styles.step}>
      <View aria-hidden style={styles.track}>
        <Icon size={21} color={complete ? colors.success : colors.ink} />
        {!last && <View style={styles.line} />}
      </View>
      <View style={[styles.copy, !last && styles.betweenSteps]}>
        <Text style={[styles.stepTitle, complete && styles.complete]}>{title}</Text>
        <Text style={styles.detail}>{children}</Text>
      </View>
    </View>
  );
}

function ParkingPanel({ close }: PanelProps) {
  const parking = useCampus((s) => s.parking);
  const { width, height, fontScale } = useWindowDimensions();
  if (!parking) return <Text style={styles.detail}>No parking session at {EMPLOYEE.campus}.</Text>;
  return (
    <View style={[styles.body, height < 620 && styles.compact]}>
      <EditorialPhoto scene="parking" style={styles.landscape} />
      <Materialize style={styles.hero}>
        <View style={styles.copy}>
          <Text style={styles.eyebrow}>Your bay · {EMPLOYEE.tower}</Text>
          <Text
            accessibilityRole="header"
            accessibilityLabel={`Level ${parking.level}, bay ${parking.space}`}
            style={styles.number}
          >
            {parking.bay}
          </Text>
          <Text style={styles.detail}>{parking.plate} · In at {campusTime(parking.enteredAt)}</Text>
        </View>
        {fontScale <= 1.4 && (
          <View aria-hidden><ServiceGlyph kind="parking" size={width < 360 ? 56 : 80} /></View>
        )}
      </Materialize>
      <Materialize index={1}>
        <Text accessibilityRole="header" style={styles.subtitle}>Back to your car</Text>
        <Step icon={ArrowDown} title={`${EMPLOYEE.tower} lobby`}>
          Take the lift down to {parking.level}.
        </Step>
        <Step last icon={CarFront} title={`Bay ${parking.space}`}>
          Follow the numbered signs to your space.
        </Step>
      </Materialize>
      <Materialize index={2} style={styles.footer}>
        <Text style={styles.note}>Demo route · Location tracking is off</Text>
        <SpecularButton label="Done" onPress={close} />
      </Materialize>
    </View>
  );
}

// Only this label ticks. The root clock owns every order status transition.
function PickupTime({ readyAt }: Pick<Order, 'readyAt'>) {
  const now = useNow();
  const seconds = Math.max(0, Math.ceil((readyAt - now) / 1000));
  return <Text>Ready in {seconds} {seconds === 1 ? 'second' : 'seconds'}</Text>;
}

function OrderPanel({ close }: PanelProps) {
  const { width, height, fontScale } = useWindowDimensions();
  const body = [styles.body, height < 620 && styles.compact];
  const order = useCampus((s) => s.order);
  const collectOrder = useCampus((s) => s.collectOrder);
  const placeOrder = useCampus((s) => s.placeOrder);
  const [choice, setChoice] = useState<MenuItem>(order?.item ?? MENU[0]);
  const [collected, setCollected] = useState<number>();
  const [checkoutReady, setCheckoutReady] = useState(true);
  const [error, setError] = useState('');

  // Checkout can replace collection under the same fingertip. Ignore a second
  // tap during the menu entrance unless the user explicitly picks an item.
  useEffect(() => {
    if (checkoutReady) return;
    const timer = setTimeout(() => setCheckoutReady(true), 400);
    return () => clearTimeout(timer);
  }, [checkoutReady]);

  function collect() {
    if (!order || !collectOrder()) {
      setError('Check the current pickup status and try again.');
      return;
    }
    setChoice(order.item);
    setCollected(order.number);
    setCheckoutReady(false);
    setError('');
  }

  if (!order) {
    return (
      <View style={body}>
        <Materialize style={styles.menuHeader}>
          {collected != null && (
            <Text accessibilityLiveRegion="polite" style={[styles.eyebrow, styles.complete]}>
              Order #{collected} collected
            </Text>
          )}
          <Text accessibilityRole="header" style={styles.stepTitle}>Pickup menu</Text>
          <Text style={styles.detail}>Ground floor · {EMPLOYEE.tower}</Text>
        </Materialize>
        <View style={styles.options}>
          {MENU.map((item, i) => (
            <Materialize key={item.id} index={i + 1}>
              <Option
                title={item.name}
                detail={item.description}
                label={`${item.name}, ₹${item.price}, ${item.description}`}
                price={item.price}
                selected={choice.id === item.id}
                onPress={() => { setChoice(item); setCheckoutReady(true); setError(''); }}
              >
                {item.id === 'flat-white' ? (
                  <Image source={flatWhite} style={styles.thumbnail} accessible={false} />
                ) : item.id === 'toastie' ? (
                  <Sandwich size={22} color={colors.ink} />
                ) : (
                  <Coffee size={22} color={colors.ink} />
                )}
              </Option>
            </Materialize>
          ))}
        </View>
        <Materialize index={4} style={styles.footer}>
          {!!error && <Text accessibilityRole="alert" style={styles.note}>{error}</Text>}
          <Text style={styles.note}>One item for pickup · No payment is taken</Text>
          <SpecularButton
            label={`Place demo order · ₹${choice.price}`}
            disabled={!checkoutReady}
            onPress={() => {
              if (!placeOrder(choice.id)) setError('Check your active order before ordering again.');
              else setError('');
            }}
          />
        </Materialize>
      </View>
    );
  }

  const ready = order.status === 'ready';
  return (
    <View style={body}>
      {order.item.id === 'filter' && <EditorialPhoto scene="coffee" style={styles.landscape} />}
      <Materialize style={[styles.hero, ready && styles.ready]}>
        <View style={styles.copy}>
          <Text accessibilityLiveRegion="polite" style={[styles.eyebrow, ready ? styles.signal : styles.preparing]}>
            {ready ? 'Ready for pickup' : 'Preparing'}
          </Text>
          <Text accessibilityRole="header" style={[styles.orderNumber, ready && styles.inverse]}>Order #{order.number}</Text>
          <Text style={[styles.detail, ready && styles.inverse]}>{order.item.name} · ₹{order.item.price}</Text>
        </View>
        {fontScale <= 1.4 && order.item.id !== 'filter' && (
          <View aria-hidden>
            {order.item.id === 'flat-white' ? (
              <Image source={flatWhite} style={[styles.cup, width < 360 && styles.smallCup]} accessible={false} />
            ) : <Sandwich size={54} color={ready ? colors.onInk : colors.ink} />}
          </View>
        )}
      </Materialize>
      <Materialize index={1}>
        <Step icon={CircleCheck} complete title="Order received">
          {campusTime(order.placedAt)}
        </Step>
        <Step icon={ready ? CircleCheck : Clock3} complete={ready} title={ready ? 'Prepared' : 'In the kitchen'}>
          {ready ? campusTime(order.readyAt) : <PickupTime readyAt={order.readyAt} />}
        </Step>
        <Step last icon={MapPin} title={`${order.outlet} counter`}>{order.location}</Step>
      </Materialize>
      <Materialize index={2} style={styles.footer}>
        {!!error && <Text accessibilityRole="alert" style={styles.note}>{error}</Text>}
        <Text style={styles.note}>Demo order · No charge</Text>
        {ready ? (
          <SpecularButton label="Mark as collected" onPress={collect} />
        ) : (
          <SpecularButton label="Done" tone="secondary" onPress={close} />
        )}
      </Materialize>
    </View>
  );
}

const styles = StyleSheet.create({
  body: { flexGrow: 1, gap: 22, paddingTop: 8 },
  landscape: { width: '100%', aspectRatio: 2.45, borderRadius: radii.card },
  ready: { borderRadius: radii.card, padding: 20, backgroundColor: colors.ink },
  signal: { ...type.label, color: colors.lime },
  inverse: { color: colors.onInk },
  compact: { gap: 14, paddingTop: 0 },
  hero: {
    flexDirection: 'row', alignItems: 'center', gap: 8, paddingBottom: 20,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.rule,
  },
  copy: { flex: 1, gap: 4 },
  eyebrow: { color: colors.ink, fontSize: 14, lineHeight: 19, fontWeight: '600' },
  number: {
    color: colors.ink, fontSize: 38, lineHeight: 46, letterSpacing: -0.76,
    fontWeight: '700', fontVariant: ['tabular-nums'],
  },
  orderNumber: {
    color: colors.ink, fontSize: 29, lineHeight: 36, letterSpacing: -0.58,
    fontWeight: '700', fontVariant: ['tabular-nums'],
  },
  detail: { ...type.detail, color: colors.muted, fontVariant: ['tabular-nums'] },
  subtitle: { ...type.heading, color: colors.ink, marginBottom: 16 },
  step: { flexDirection: 'row', gap: 14 },
  betweenSteps: { paddingBottom: 20 },
  stepTitle: { color: colors.ink, fontWeight: '600', fontSize: 17, lineHeight: 21, letterSpacing: -0.34 },
  track: { alignItems: 'center', gap: 5 },
  line: { flex: 1, width: 2, backgroundColor: colors.rule, marginBottom: 5 },
  complete: { color: colors.success },
  preparing: { color: colors.warning },
  note: { color: colors.muted, fontSize: 13, textAlign: 'center', lineHeight: 18 },
  footer: { gap: 12, marginTop: 'auto' },
  menuHeader: { gap: 5 },
  options: { gap: 6 },
  cup: { width: 102, height: 102 },
  smallCup: { width: 76, height: 76 },
  thumbnail: { width: 36, height: 36 },
});
