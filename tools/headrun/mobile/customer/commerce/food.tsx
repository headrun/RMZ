import { ApiError } from '@rmz/api-clients';
import type { Input, Output } from '@rmz/contracts';
import type { Employee } from '@rmz/employee-journeys';
import { CampusSearch, campusTheme, EditorialPhoto, SpecularButton, SpringPressable, type EditorialScene } from '@rmz/mobile-design-system';
import { Building2, Check, CircleHelp, Clock3, Coffee, MapPin, Minus, Plus, ReceiptText, Search, ShoppingBag, Utensils, Wallet } from 'lucide-react-native';
import { useCallback, useContext, useState } from 'react';
import { StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { Body, Heading, Note, Stack } from '../ui';
import { Payment } from './checkout';
import { Rating } from './rating';
import { OrderReader, RunnerReader, useVisible } from './tracking';
import { Choice, Empty, Entry, Glyph, Hero, Info, Ledger, Link, OpenContext, Reference, Refresh, Segments, Status, Step, styles } from './presentation';
import { Pages, Read, format, price, useAction, useExpired, when, type DetailProps, type PanelProps } from './shared';

type Outlet = Output<'listCampusOutlets'>['items'][number];
type Menu = Output<'getOutletMenu'>;
type Cart = Output<'quoteFoodCart'>;
type Mode = Input<'placeFoodOrder'>['fulfilment'];
type Order = Output<'getFoodOrder'>;
type Previous = Output<'listMyFoodOrders'>['items'][number];
const completed = (order: Previous) => !order.reviewOpen && (order.status === 'COLLECTED' || order.status === 'DELIVERED');
type Ordering = { employee: Employee; outlet: Outlet; open: (id: string, menu: Menu) => void; back: () => void };
const { colors: c, type: t, radii, spacing } = campusTheme;
const delivery = (mode: Mode['mode']) => mode === 'PICKUP' ? 'Counter pickup' : 'Desk delivery';
const dish = (sku?: string): EditorialScene => sku === 'coffee' ? 'coffee' : sku === 'wrap' ? 'wrap' : 'thali';
const time = new Intl.DateTimeFormat('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });

export function Food({ employee, recordId }: PanelProps) {
  const [id, open] = useState(recordId);
  const [outlet, choose] = useState<Outlet>();
  const [menu, remember] = useState<Menu>();
  const [previous, reorder] = useState<Previous>();
  const [search, change] = useState('');
  const query = search.trim().toLowerCase();
  if (previous) return <Reorder employee={employee} previous={previous} back={() => reorder(undefined)}
    open={(newId, current, shop) => { remember(current); choose(shop); reorder(undefined); open(newId); }} />;
  if (id) return <Receipt employee={employee} id={id} menu={menu} outlet={outlet} reorder={reorder}
    back={() => { open(undefined); choose(undefined); remember(undefined); }} />;
  if (outlet) return <MenuPage employee={employee} outlet={outlet}
    open={(orderId, reviewed) => { remember(reviewed); open(orderId); }} back={() => choose(undefined)} />;
  return (
    <Stack>
      <CampusSearch label="Find an outlet or dish" value={search} autoComplete="off" onChangeText={change} />
      <Pages employee={employee} read={employee.cafeteria.outlets}>
        {(outlets, refresh) => outlets.length ? outlets.map(item => (
          <OutletFeature key={item.outletId} employee={employee} outlet={item} query={query} choose={choose} />
        )) : <><Empty icon={Utensils} title="No outlets available" detail="Check back when the campus menu opens." />
          <Refresh onPress={refresh} /></>}
      </Pages>
      {!query && (
        <View style={styles.group}>
          <Pages employee={employee} read={employee.cafeteria.orders}>
            {orders => {
              const last = orders.find(completed);
              return (
                <>
                  {last && <OrderAgain key={last.orderId} employee={employee} last={last} reorder={reorder} />}
                  <View style={styles.group}>
                    <Heading>My orders</Heading>
                    {orders.length ? orders.map(order => (
                      <Entry key={order.orderId} icon={order.fulfilment === 'DESK' ? Building2 : ShoppingBag}
                        title={delivery(order.fulfilment) + ' · ' + price(order.grossPaise)}
                        detail={(order.reviewOpen ? 'Under review' : format(order.status)) + ' · ' + when(order.createdAt)}
                        label={'View order · ' + when(order.createdAt)} press={() => open(order.orderId)} />
                    )) : <Empty icon={ReceiptText} title="No orders yet" detail="Your order status and receipts will appear here." />}
                  </View>
                </>
              );
            }}
          </Pages>
        </View>
      )}
    </Stack>
  );
}

function OrderAgain({ employee, last, reorder }: {
  employee: Employee; last: Previous; reorder: (entry: Previous) => void;
}) {
  const read = useCallback(() => employee.cafeteria.order(last.orderId), [employee, last.orderId]);
  return (
    <Read employee={employee} read={read}>
      {order => completed(order) && order.outletId === last.outletId ? (
        <View style={food.feature}>
          <Heading>Order again</Heading>
          <Hero scene={dish(order.lines[0].sku)} wide />
          <View style={styles.row}>
            <View style={styles.flex}>
              <Text style={styles.label}>{delivery(order.fulfilment)}</Text>
              <Note>{when(order.createdAt)}</Note>
            </View>
            <SpecularButton compact label="Reorder" onPress={() => reorder(last)} />
          </View>
        </View>
      ) : null}
    </Read>
  );
}

function OutletFeature({ employee, outlet, query, choose }: {
  employee: Employee; outlet: Outlet; query: string; choose: (item: Outlet) => void;
}) {
  const read = useCallback(() => employee.cafeteria.menu({ id: outlet.outletId }), [employee, outlet]);
  if (!outlet.open) return <Empty icon={Coffee} title={outlet.name} detail="Closed" />;
  return (
    <Read employee={employee} read={read}>
      {menu => {
        const matches = menu.items.filter(item => !query || item.name.toLowerCase().includes(query) ||
          outlet.name.toLowerCase().includes(query));
        const first = matches.find(item => item.stock > 0) ?? matches[0];
        if (!first) return <Empty icon={Search} title={query ? 'No matches' : 'No dishes available'}
          detail={query ? 'Try the name of another dish or outlet.' : 'The menu is being updated.'} />;
        return (
          <View style={food.feature}>
            <Heading>{query ? 'Search results' : 'Open now'}</Heading>
            <Hero scene={dish(first.sku)} wide />
            <View style={styles.row}>
              <View style={styles.flex}>
                <Text style={styles.bold}>{outlet.name}</Text>
                <Note>{first.name} · {first.stock ? price(first.pricePaise) : 'Sold out'}</Note>
              </View>
              <SpecularButton compact label="View menu" accessibilityLabel={'View menu for ' + outlet.name} onPress={() => choose(outlet)} />
            </View>
          </View>
        );
      }}
    </Read>
  );
}

// Rebuild a selection from current inventory. The original cart, quote,
// destination and transaction reference are never reused.
function Reorder({ employee, previous, back, open }: {
  employee: Employee; previous: Previous; back: () => void; open: (id: string, menu: Menu, outlet: Outlet) => void;
}) {
  const read = useCallback(async () => {
    const order = await employee.cafeteria.order(previous.orderId);
    if (!completed(order) || order.outletId !== previous.outletId) return;
    const outlets = await employee.cafeteria.outlets();
    const outlet = outlets.items.find(row => row.open && row.outletId === order.outletId);
    if (!outlet) return;
    const menu = await employee.cafeteria.menu({ id: outlet.outletId });
    if (menu.outletId !== outlet.outletId) return;
    const quantities = new Map(order.lines.map(line => [line.sku, line.quantity]));
    const items = menu.items.filter(item => item.stock > 0 && quantities.has(item.sku));
    const counts = new Map(items.map(item => [item.sku, Math.min(item.stock, quantities.get(item.sku) ?? 0)]));
    const changed = order.lines.some(line => counts.get(line.sku) !== line.quantity);
    return { outlet, page: { ...menu, items }, counts, changed };
  }, [employee, previous]);
  return (
    <Read employee={employee} read={read}>
      {(result, refresh) => result?.page.items.length ? (
        <Basket employee={employee} back={back} refresh={refresh} initial={result.counts}
          reduced={result.changed} outlet={result.outlet} page={result.page}
          open={(id, menu) => open(id, menu, result.outlet)} />
      ) : (
        <Stack>
          <Step title="Order again" back={back} />
          <Empty icon={Utensils} title="Order unavailable" detail="We couldn’t match this order to an open outlet with stock." />
          <Link label="Go back" press={back} />
        </Stack>
      )}
    </Read>
  );
}

function MenuPage(props: Ordering) {
  const { employee, outlet } = props;
  const menu = useCallback(() => employee.cafeteria.menu({ id: outlet.outletId }), [employee, outlet]);
  return (
    <Read employee={employee} read={menu}>
      {(page, refresh) => page.outletId === outlet.outletId ? <Basket {...props} page={page} refresh={refresh} /> :
        <Empty icon={Utensils} title="Menu unavailable" detail="The menu didn’t match this outlet." />}
    </Read>
  );
}

function useHandoff(employee: Employee) {
  // Resolve the whole handoff before displaying the order action. A desk
  // appearing during a press must not move the confirmation out from under it.
  return useCallback(async () => {
    try {
      const { destinations } = await employee.cafeteria.destinations();
      return { destinations, unavailable: false };
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'UNAVAILABLE') throw error;
      return { destinations: [], unavailable: true };
    }
  }, [employee]);
}

function Basket({ employee, outlet, open, back, page, refresh, initial, reduced }: Ordering & {
  page: Menu; refresh: () => void; initial?: Map<string, number>; reduced?: boolean;
}) {
  const [counts, setCounts] = useState(() => initial ?? new Map<string, number>());
  const [quote, setQuote] = useState<Cart>();
  const [mode, select] = useState<Mode>({ mode: 'PICKUP' });
  const handoff = useHandoff(employee);
  const action = useAction(employee);
  const { width, fontScale } = useWindowDimensions();
  const wrap = width < 372 || fontScale > 1.15;
  if (action.denied) return action.notice;
  if (quote) return (
    <Review employee={employee} menu={page} quote={quote} open={open} outlet={outlet} mode={mode} select={select}
      back={() => setQuote(undefined)} refresh={refresh} />
  );
  const lines = page.items.flatMap(({ sku }) => {
    const quantity = counts.get(sku);
    return quantity ? [{ sku, quantity }] : [];
  });
  const estimated = page.items.reduce((sum, item) => sum + item.pricePaise * (counts.get(item.sku) ?? 0), 0);
  const menu = (
    <View>
      <Heading>Menu</Heading>
      {!page.items.length && <Empty icon={Utensils} title="Menu unavailable" detail="Try refreshing in a moment." />}
      {page.items.map(({ sku, name, pricePaise, stock }) => {
        const count = counts.get(sku) ?? 0;
        const controls = stock ? (
          <View style={food.stepper}>
            {!!count && (
              <>
                <SpringPressable radius={radii.small} accessibilityLabel={'Remove one ' + name} style={food.square}
                  disabled={action.blocked} onPress={() => setCounts(new Map(counts).set(sku, count - 1))}>
                  <Glyph icon={Minus} size={20} />
                </SpringPressable>
                <Text accessibilityLiveRegion="polite" style={styles.label}>{count}</Text>
              </>
            )}
            <SpringPressable radius={radii.small} accessibilityLabel={'Add one ' + name}
              style={[food.square, !count && styles.active]}
              disabled={action.blocked || count >= Math.min(99, stock) || (!count && lines.length >= 50)}
              onPress={() => setCounts(new Map(counts).set(sku, count + 1))}>
              <Glyph icon={Plus} size={20} inverse={!count} />
            </SpringPressable>
          </View>
        ) : <Note>Sold out</Note>;
        return (
          <View key={sku} style={[styles.row, styles.line]}>
            <EditorialPhoto scene={dish(sku)} style={food.photo} />
            <View style={styles.flex}>
              <Text style={styles.label}>{name}</Text>
              <Body>{price(pricePaise)}</Body>
              {wrap && controls}
            </View>
            {!wrap && controls}
          </View>
        );
      })}
    </View>
  );
  return (
    <Stack>
      <Step title={outlet.name} back={back} />
      <Read employee={employee} read={handoff}>
        {({ destinations, unavailable }, retry) => {
          const available = mode.mode === 'PICKUP' || destinations.some(item => item.destinationId === mode.destinationId);
          return <>
            {initial && (
              <View style={styles.group}>
                <Heading>Order again</Heading>
                <Note>Check today’s prices, quantities and handoff before ordering.</Note>
                {reduced && <Body>Some items or quantities are unavailable. Only available portions are included.</Body>}
              </View>
            )}
            {destinations.length > 0 ? (
              <>
                <Segments items={[{ value: 'PICKUP', label: 'Pickup' }, { value: 'DESK', label: 'Desk delivery' }]}
                  value={mode.mode} change={value => select(value === 'PICKUP' ? { mode: 'PICKUP' } :
                    { mode: 'DESK', destinationId: destinations[0].destinationId })} disabled={action.blocked} />
                {mode.mode === 'DESK' && destinations.length > 1 && (
                  <View>{destinations.map(({ destinationId, label }) => (
                    <Choice key={destinationId} label={label} active={mode.destinationId === destinationId}
                      disabled={action.blocked} select={() => select({ mode: 'DESK', destinationId })} />
                  ))}</View>
                )}
              </>
            ) : available ? <Info icon={ShoppingBag}>Counter pickup</Info> :
              <Choice label="Counter pickup" active={false} disabled={action.blocked} select={() => select({ mode: 'PICKUP' })} />}
            {unavailable && <>
              <Note>Desk delivery could not be checked. Counter pickup is available.</Note>
              <Link label="Try desk delivery again" press={retry} disabled={action.blocked} />
            </>}
            {!available && <Note>Choose counter pickup or an available desk to continue.</Note>}
            {menu}
            {action.notice}
            <SpecularButton label={lines.length ? 'Review order · ' + price(estimated) : 'Review order'}
              disabled={!available || action.blocked || !lines.length} onPress={() => action.run(() => employee.cafeteria.quote({
                id: outlet.outletId, expectedVersion: page.version, lines,
              }), setQuote)} />
            {!action.sending && <Refresh onPress={refresh} />}
          </>;
        }}
      </Read>
    </Stack>
  );
}

function Review({ employee, outlet, quote, menu, open, mode, select, back, refresh }: Ordering & {
  quote: Cart; menu: Menu; mode: Mode; select: (mode: Mode) => void; refresh: () => void;
}) {
  const action = useAction(employee);
  const expired = useExpired(quote.expiresAt);
  const navigate = useContext(OpenContext);
  const handoff = useHandoff(employee);
  if (action.denied) return action.notice;
  const edit = expired ? refresh : back;
  return (
    <Stack>
      <Step title="Checkout" back={edit} />
      <View>
        <Heading>{outlet.name}</Heading>
        <Lines data={quote} menu={menu} />
      </View>
      <Read employee={employee} read={handoff}>
        {({ destinations, unavailable }, retry) => {
          const available = mode.mode === 'PICKUP' || destinations.some(item => item.destinationId === mode.destinationId);
          return <>
            <View>
              <Info icon={MapPin}>Handoff</Info>
              <Choice label="Counter pickup" active={mode.mode === 'PICKUP'} disabled={action.blocked}
                select={() => select({ mode: 'PICKUP' })} />
              {destinations.map(({ destinationId, label }) => (
                <Choice key={destinationId} label={'Desk delivery · ' + label} disabled={action.blocked}
                  active={mode.mode === 'DESK' && mode.destinationId === destinationId}
                  select={() => select({ mode: 'DESK', destinationId })} />
              ))}
              {unavailable && <>
                <Note>Desk delivery could not be checked. Counter pickup is available.</Note>
                <Link label="Try desk delivery again" press={retry} disabled={action.blocked} />
              </>}
              {!available && <Note>Choose counter pickup or an available desk to continue.</Note>}
            </View>
            <View>
              <Heading>Payment</Heading>
              <Ledger icon={Wallet} title="Pay next" value="Choose at checkout" />
              <Ledger strong title="Total" value={price(quote.grossPaise)} />
              {navigate && <Link label="View vouchers and points" press={() => navigate('benefits')} disabled={action.blocked} />}
            </View>
            <Note>Review eligible vouchers, points and payment methods after you place the pilot order.</Note>
            <Note>{expired ? 'This quote has expired.' : 'Price held until ' + when(quote.expiresAt)} No real charge, meal or delivery.</Note>
            {action.notice}
            <SpecularButton label={'Simulate order · ' + price(quote.grossPaise)} disabled={expired || !available || action.blocked}
              onPress={() => action.run(() => employee.cafeteria.place(quote, mode, 'SELECT_METHOD'), order => open(order.orderId, menu))} />
            {!action.blocked && <Link label={expired ? 'Refresh menu' : 'Edit items'} press={edit} />}
          </>;
        }}
      </Read>
    </Stack>
  );
}

function Lines({ data, menu }: { data: Pick<Cart, 'lines'>; menu?: Menu }) {
  return data.lines.map(({ sku, quantity, pricePaise }) => (
    <Ledger key={sku} title={quantity + ' × ' + (menu?.items.find(item => item.sku === sku)?.name ?? format(sku))}
      value={price(pricePaise * quantity)} />
  ));
}

function Receipt({ employee, id, back, menu, outlet, reorder }: DetailProps & {
  menu?: Menu; outlet?: Outlet; reorder: (order: Previous) => void;
}) {
  const open = useContext(OpenContext);
  const active = useVisible();
  const [checkout, setCheckout] = useState(false);
  const [revision, hide] = useState(0);
  const navigate = (panel: 'help' | 'directions') => {
    hide(last => last + 1);
    if (panel === 'help') open?.('help');
    else open?.('directions', 'cafe-a');
  };
  return (
    <Stack>
      <Step title="Order details" back={back} />
      <OrderReader employee={employee} id={id} checkout={checkout}>
        {(order, refresh) => {
          const payable = !order.reviewOpen && order.status === 'AWAITING_FUNDING' && order.grossPaise > 0;
          if (payable && checkout) return (
            <Payment employee={employee} sourceType="FOOD" sourceId={order.orderId} grossPaise={order.grossPaise}
              refresh={() => { setCheckout(false); refresh(); }} />
          );
          const ready = !order.reviewOpen && order.status === 'READY';
          const done = completed(order);
          const pickup = order.fulfilment === 'PICKUP';
          return (
            <Stack>
              {ready ? (
                <View style={styles.panel}>
                  <Text accessibilityLiveRegion="polite" style={[styles.title, styles.inverse]}>Ready</Text>
                  <Info icon={pickup ? ShoppingBag : Building2} inverse>{outlet?.name ?? delivery(order.fulfilment)}</Info>
                  <Hero scene={dish(order.lines[0].sku)} wide />
                  {pickup && active && <Pickup key={revision + '/' + order.version} employee={employee} id={id} />}
                </View>
              ) : <Status positive={done}>{order.reviewOpen ? 'Under review' : format(order.status)}</Status>}
              {open && pickup && ready && order.outletId === 'outlet-a' && (
                <Link label="Directions to outlet" icon={MapPin} press={() => navigate('directions')} />
              )}
              {payable && <SpecularButton label="Choose payment and benefits" onPress={() => setCheckout(true)} />}
              <OrderProgress order={order} />
              {!pickup && (ready || done) && <Delivery employee={employee} id={id} done={done} />}
              <View>
                <Heading>{payable ? 'Order summary' : 'Pilot receipt'}</Heading>
                <Note>{when(order.createdAt)}</Note>
                <Lines data={order} menu={menu} />
                <Ledger icon={MapPin} title="Handoff" value={delivery(order.fulfilment)} />
                <Ledger strong title="Total" value={price(order.grossPaise)} />
              </View>
              <Note>Simulation only. No real charge, meal or delivery.</Note>
              <Reference id={order.orderId} />
              {open && <Link label="Payments and refunds" icon={Wallet} press={() => open('payments')} />}
              {done && (
                <>
                  <Rating employee={employee} evidenceId={order.orderId} kind="OUTLET" />
                  <SpecularButton label="Reorder" onPress={() => reorder(order)} />
                </>
              )}
              {open && <Link label="Get help" icon={CircleHelp} press={() => navigate('help')} />}
              <Refresh onPress={refresh} />
            </Stack>
          );
        }}
      </OrderReader>
      {!checkout && <Link label="All orders and outlets" press={back} />}
    </Stack>
  );
}

function Delivery({ employee, id, done }: Pick<DetailProps, 'employee' | 'id'> & { done: boolean }) {
  const descriptions = {
    AVAILABLE: 'Waiting for a runner', ASSIGNED: 'Runner assigned', PICKED_UP: 'Out for delivery',
    TRANSFER_PENDING: 'Runner handover pending', HANDOVER_FAILED: 'Handover unsuccessful', DELIVERED: 'Delivery completed',
  };
  return (
    <RunnerReader key={String(done)} employee={employee} id={id} completed={done}>
      {progress => (
        <View style={styles.panel} accessibilityLiveRegion="polite">
          <Info icon={Building2} inverse>Desk delivery</Info>
          <Text style={[styles.bold, styles.inverse]}>{descriptions[progress.state]}</Text>
          <Text style={styles.mutedInverse}>Updated {when(progress.updatedAt)}</Text>
        </View>
      )}
    </RunnerReader>
  );
}

function OrderProgress({ order }: { order: Order }) {
  const { status, reviewOpen, fulfilment } = order;
  const describe = (value: Order['status']) => value === 'POS_PENDING' ? 'Waiting for outlet confirmation' :
    value === 'AWAITING_FUNDING' ? 'Awaiting payment' : value === 'READY' ?
      (fulfilment === 'PICKUP' ? 'Ready for pickup' : 'Awaiting delivery') : format(value);
  // Older receipts only identify placement and current state. Never attach a
  // timestamp to an implied milestone or infer a preparation or runner event.
  const steps: { label: string; at?: string }[] = [{ label: 'Order placed', at: order.createdAt }];
  if (order.timeline?.length) {
    for (const entry of order.timeline) {
      if (entry.status === 'AWAITING_FUNDING' && entry.at === order.createdAt) continue;
      steps.push({ label: describe(entry.status), at: entry.at });
    }
  } else if (!reviewOpen) {
    if (['PREPARING', 'READY', 'COLLECTED', 'DELIVERED'].includes(status)) steps.push({ label: 'Accepted' });
    if (completed(order)) steps.push({ label: 'Ready for handoff' });
  }
  const current = reviewOpen ? 'Under review' : describe(status);
  if (steps.at(-1)?.label !== current) steps.push({ label: current });
  return (
    <View accessibilityLabel="Order progress">
      {steps.map(({ label, at }, index) => {
        const last = index === steps.length - 1;
        return (
          <View style={[styles.row, styles.line]} key={index + ':' + label}>
            {last && !completed(order) ? <Glyph icon={Clock3} /> :
              <View style={styles.check}><Glyph icon={Check} size={16} /></View>}
            <View style={styles.flex}>
              <Text style={styles.label}>{label}</Text>
              {at && <Note>{time.format(new Date(at))} IST</Note>}
            </View>
            {last && <Note>Latest</Note>}
          </View>
        );
      })}
    </View>
  );
}

function Pickup({ employee, id }: Pick<DetailProps, 'employee' | 'id'>) {
  const [code, show] = useState<Output<'getFoodPickupCode'>>();
  const action = useAction(employee);
  if (code) return <Code code={code} hide={() => show(undefined)} />;
  return (
    <>
      {action.notice && <View style={food.warning}>{action.notice}</View>}
      <SpecularButton tone="inverse" label="Show pickup code" disabled={action.blocked}
        onPress={() => action.run(() => employee.cafeteria.pickupCode(id), show)} />
    </>
  );
}

function Code({ code, hide }: { code: Output<'getFoodPickupCode'>; hide: () => void }) {
  const expired = useExpired(code.expiresAt);
  return (
    <>
      {expired ? <Text style={styles.inverse}>Pickup code expired.</Text> : (
        <>
          <Text style={[styles.label, styles.inverse, food.center]}>Pickup code</Text>
          <Text style={food.code} accessibilityLabel={code.code.split('').join(' ')}>{code.code}</Text>
          <Text style={[styles.mutedInverse, food.center]}>Valid until {when(code.expiresAt)}</Text>
          <Text style={[styles.mutedInverse, food.center]}>Show this test code only to the pilot counter at collection.</Text>
        </>
      )}
      <SpecularButton compact tone="inverse" label={expired ? 'Dismiss' : 'Hide code'} onPress={hide} />
    </>
  );
}

const food = StyleSheet.create({
  feature: { gap: spacing.md, borderBottomWidth: 1, borderColor: c.rule, paddingBottom: spacing.xl },
  photo: { width: '24%', aspectRatio: 1, borderRadius: radii.button },
  stepper: { flexDirection: 'row', gap: spacing.sm, alignItems: 'center', flexWrap: 'wrap' },
  square: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: radii.small,
    borderColor: c.ink, borderWidth: 1 },
  warning: { backgroundColor: c.paper, padding: spacing.sm, borderRadius: radii.small },
  center: { textAlign: 'center' },
  code: { ...t.display, color: c.onInk, textAlign: 'center', letterSpacing: 5, fontVariant: ['tabular-nums'] },
});
