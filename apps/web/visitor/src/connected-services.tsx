import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { ApiError } from '@rmz/api-clients';
import type { Input, Output } from '@rmz/contracts';
import {
  QuerySessionProvider, useCreatePaymentIntent, useGetFinanceOperation, useGetFoodOperation,
  useGetFoodOrder, useGetIndoorRoute, useGetOutletMenu, useGetParkingSession, useGetPaymentIntent,
  useGetPaymentMethods, useGetMobilityOperation, usePlaceFoodOrder, useQuerySession, useQuoteFoodCart,
  useListWayfindingLocations, useRequestValetReturn, useStartPaymentAttempt,
} from '@rmz/query-hooks';
import { Action, Card, ItemList, Status } from '@rmz/web-ui';
import { Directions, MenuCard, money, OrderStatus, Parking, Pay, Review } from './services';
import { Blocked, Expiring, NotGranted, ReviewPending, useRecorded, type GuestScope } from './access';
import { HandoverCode } from './handover';
import { ServiceVisible } from './visit';

// A pilot attempt is reconciled on the server. The browser never redirects,
// resolves a provider callback, simulates an approval or collects credentials.
export type Checkout = 'PILOT' | ((attempt: Output<'startPaymentAttempt'>) => Promise<void>);
export type Outstanding = Input<'getOutstandingVisitService'>;
// The owner of a post-checkout grant must retire the service when its final
// authorised read confirms settlement. No receipt or balance leaves the grant.
export const ParkingPaymentClosed = createContext<((resourceId: string) => void) | undefined>(undefined);

// The owning query observes this same scoped read. A rejected or mismatched
// response removes the service and its controls without retrying an action.
export async function refreshOutstanding(session: ReturnType<typeof useQuerySession>, input: Outstanding, version: number) {
  try {
    const grant = await session.read('getOutstandingVisitService', input);
    return grant.kind === input.kind && grant.version === version && grant.resourceId === input.resourceId && Date.parse(grant.expiresAt) > Date.now();
  } catch {
    return false;
  }
}

export function Waiting({ error, retry }: { error?: Error | null; retry?: () => Promise<unknown> }) {
  if (!error) return <Status state="loading">Checking current details…</Status>;
  const denied = error instanceof ApiError && ['UNAUTHENTICATED', 'FORBIDDEN', 'EXPIRED'].includes(error.code);
  return <Status state={denied ? 'denied' : 'error'}>
    {denied ? 'This link is no longer available. Ask reception for a fresh link.'
      : 'Unable to confirm this request. Ask reception to check before you submit again.'}
    {error instanceof ApiError && <> Reference {error.correlationId}.</>}
    {!denied && retry && <Action tone="secondary" onClick={() => void retry().catch(() => {})}>Check again</Action>}
  </Status>;
}

type Route = Input<'getIndoorRoute'>;

export function LiveDirections({ input, tower, choose }: { input: Route; tower: string; choose?: boolean }) {
  const [manual, select] = useState<Route>();
  const approved = useListWayfindingLocations({ buildingId: tower }, { enabled: !!choose });
  const locations = approved.data?.locations.filter(item => item.buildingId === tower) ?? [];
  const route = manual ?? input;
  const available = (id: string) => locations.some(item => item.id === id);
  return <div className="visit-flow">
    {choose && <Card title="Find your way" description="Choose a nearby landmark and destination. Every route is step-free.">
      {!approved.data ? <Waiting error={approved.error} retry={approved.refetch} /> :
        locations.length < 2 ? <Status state="empty">Ask reception to confirm other destinations.</Status> :
          <form className="visit-flow" key={approved.data.mapVersion} onSubmit={event => {
            event.preventDefault();
            const fields = new FormData(event.currentTarget);
            const fromLocationId = String(fields.get('from'));
            const toLocationId = String(fields.get('to'));
            if (approved.data && available(fromLocationId) && available(toLocationId))
              select({ fromLocationId, toLocationId, mapVersion: approved.data.mapVersion, stepFree: true });
          }}>
            {(['from', 'to'] as const).map(field => {
              const defaultId = field === 'from' ? route.fromLocationId : route.toLocationId;
              return <label className="rmz-field" key={field}>{field === 'from' ? 'Starting point' : 'Destination'}
                <select className="rmz-input" name={field} required defaultValue={available(defaultId) ? defaultId : ''}>
                  <option value="" disabled>Choose a location</option>
                  {locations.map(item => <option key={item.id} value={item.id}>
                    {item.label} · {item.floorId === 'ground' ? 'Ground floor' : 'Floor ' + item.floorId}
                  </option>)}
                </select>
              </label>;
            })}
            <Action type="submit">Show route</Action>
          </form>}
    </Card>}
    {manual && (!available(manual.fromLocationId) || !available(manual.toLocationId) ||
      approved.data?.mapVersion !== manual.mapVersion) ? <NotGranted /> :
      route.fromLocationId === route.toLocationId ? <Status state="default">You’re already at your destination.</Status> :
        <RouteSteps input={route} tower={tower} />}
  </div>;
}

function RouteSteps({ input, tower }: { input: Route; tower: string }) {
  const route = useGetIndoorRoute(input);
  const steps = route.data?.steps;
  if (!route.data || !steps) return <Waiting error={route.error} retry={route.refetch} />;
  if (route.data.mapVersion !== input.mapVersion || steps.at(0)?.location.id !== input.fromLocationId ||
    steps.at(-1)?.location.id !== input.toLocationId || steps.at(-1)?.location.buildingId !== tower) {
    return <Status state="denied">Ask reception to confirm this route.</Status>;
  }
  return <Directions route={route.data} />;
}

function paymentGrants(scope: GuestScope) {
  return scope.can('getPaymentIntent', 'getPaymentMethods', 'startPaymentAttempt', 'getFinanceOperation');
}

function CheckFinance({ operationId }: { operationId: string }) {
  const recovery = useGetFinanceOperation({ id: operationId });
  return <Status state="pending">
    {recovery.data?.status === 'COMMITTED'
      ? 'The original request was recorded. Check its payment status before continuing.'
      : 'Payment unconfirmed. Ask reception to check the original payment. Do not pay again.'}
  </Status>;
}

type ParkingPayer = GuestScope & { parkingVersion: number; obligationId: string; expires: string };
type ReadTicket = () => Promise<Output<'getParkingSession'>>;
function Payment({ scope, source, obligationId, checkout, outstanding, readTicket, parkingVersion, expectedCash, readOnly }: {
  expectedCash: number; readOnly?: boolean;
  readTicket?: ReadTicket; parkingVersion?: number;
  scope: GuestScope;
  source: Input<'createPaymentIntent'>; obligationId: string; checkout?: Checkout; outstanding?: Outstanding;
}) {
  const start = useRecorded(scope, 'startPaymentAttempt', useStartPaymentAttempt());
  const [submittedBalance, setSubmittedBalance] = useState<Output<'getPaymentIntent'>>();
  const attemptVersion = submittedBalance?.version;
  const parkingPilot = checkout === 'PILOT' && source.sourceType === 'PARKING';
  const accepted = parkingPilot && submittedBalance && start.phase.state === 'confirmed' &&
    start.phase.result.obligationId === obligationId && start.phase.result.version === submittedBalance.version + 1
    ? start.phase.result : undefined;
  const intent = useGetPaymentIntent({ id: obligationId }, {
    // Settlement retires the ticket's payer grant. Wait for the acknowledged
    // intermediate revision before observing the authoritative settlement.
    enabled: !parkingPilot || !submittedBalance || !!accepted,
    poll: {
      kind: 'order',
      // Only the exact OPEN representation used by this command has advanced
      // to its verified PENDING revision. Any other gap still requires a read.
      version: current => accepted && current === submittedBalance ? accepted.version : current.version,
      terminal: current => !['OPEN', 'PENDING'].includes(current.status) &&
        !(checkout === 'PILOT' && source.sourceType === 'FOOD' && current.status === 'CONFIRMED'),
    },
  });
  const payment = intent.data;
  const matches = payment?.obligationId === obligationId && payment.sourceId === source.sourceId &&
    payment.sourceType === source.sourceType && payment.grossPaise === expectedCash &&
    payment.cashDuePaise === expectedCash && payment.benefitPaise === 0 && payment.discountPaise === 0 &&
    (!accepted || payment === submittedBalance || (payment.version >= accepted.version &&
      payment.latestAttempt?.attemptId === accepted.attempt.attemptId &&
      payment.latestAttempt.method === accepted.attempt.method &&
      payment.latestAttempt.amountPaise === accepted.attempt.amountPaise));
  const [unknown, setUnknown] = useState(false);
  const closePayment = useContext(ParkingPaymentClosed);
  const completed = outstanding?.kind === 'PARKING_PAYMENT' && outstanding.resourceId === source.sourceId &&
    source.sourceType === 'PARKING' && matches && !!payment?.receiptId &&
    (payment.status === 'CONFIRMED' || payment.status === 'COMMITTED') && payment.latestAttempt?.status === 'CAPTURED';
  useEffect(() => { if (completed) closePayment?.(source.sourceId); }, [completed, closePayment, source.sourceId]);
  // A submitted attempt invalidates the methods for that payment version.
  // Only ask for them again after a confirmed failure and a newer balance.
  const retryable = attemptVersion === undefined || (!unknown && payment && payment.version > attemptVersion &&
    (payment.latestAttempt?.status === 'DECLINED' || payment.latestAttempt?.status === 'FAILED'));
  const methods = useGetPaymentMethods({ id: obligationId }, {
    enabled: !readOnly && matches && payment?.status === 'OPEN' && !!retryable,
  });
  const session = useQuerySession();
  const submitted = useRef(false);
  const [checking, setChecking] = useState(false);
  const [changed, setChanged] = useState(false);
  if (!payment) return <Waiting error={intent.error} retry={intent.refetch} />;
  if (!matches)
    return <Status state="denied">Payment details could not be verified. Ask reception for help.</Status>;
  if (payment.status === 'COMMITTED' || (payment.status === 'CONFIRMED' &&
    (checkout !== 'PILOT' || source.sourceType === 'PARKING' && payment.receiptId)))
    return <Status state="success">{checkout === 'PILOT' ? 'Test payment confirmed.' : 'Payment confirmed.'}
      {payment.receiptId && <> Receipt {payment.receiptId}</>}</Status>;
  if (payment.status === 'PENDING' || payment.status === 'CONFIRMED' || readOnly) {
    const reversed = ['REVERSED', 'PARTIALLY_REVERSED', 'REVERSING'].includes(payment.status);
    return <Status state="pending">{reversed ? 'Reversal recorded. Ask support to check the original payment.' :
      'Waiting for payment confirmation. Do not pay again.'}
      <Action tone="secondary" busy={intent.isFetching} onClick={() => void intent.refetch().catch(() => {})}>
        Check payment status
      </Action>
    </Status>;
  }
  if (!scope.journal || start.phase.state === 'blocked') return <Blocked />;
  if (start.phase.state === 'unknown') return <>
    <CheckFinance operationId={start.phase.operationId} /><ReviewPending scope={scope} />
  </>;
  if (start.phase.state === 'failed') return <Waiting error={start.phase.error} />;
  const last = payment.latestAttempt;
  if (payment.status !== 'OPEN' || !payment.cashDuePaise || (last && !['DECLINED', 'FAILED'].includes(last.status)) ||
    (attemptVersion && (payment.version <= attemptVersion || !last || start.phase.state === 'saving' || unknown))) {
    return <Status state="pending">No further payment is available. Check the original payment or ask reception.</Status>;
  }
  if (changed) return <Status state="conflict">Parking details changed. Ask reception to confirm your balance.</Status>;
  if (!checkout) return <Status state="offline">Secure checkout unavailable. Ask reception to check the payment.</Status>;
  if (!methods.data) return <Waiting error={methods.error} retry={methods.refetch} />;
  if (methods.data.version !== payment.version)
    return <Status state="conflict">The balance changed. <Action onClick={() => void methods.refetch().catch(() => {})}>Refresh methods</Action></Status>;

  const available = methods.data.methods.filter(m => (m.method === 'UPI' || m.method === 'CARD') && m.flow !== 'AUTOMATIC');
  async function pay(method: Input<'startPaymentAttempt'>['method']) {
    if (!payment || !checkout || submitted.current || !available.some(entry => entry.method === method)) return;
    submitted.current = true;
    if (source.sourceType === 'PARKING') {
      setChecking(true);
      if (!readTicket || (outstanding && (outstanding.kind !== 'PARKING_PAYMENT' ||
          outstanding.resourceId !== source.sourceId ||
          !await refreshOutstanding(session, outstanding, scope.proofVersion)))) {
        session.guard(() => setChanged(true))();
        return;
      }
      try {
        const ticket = await readTicket();
        const fee = ticket.settlement;
        if (ticket.version !== parkingVersion || ticket.state === 'PARKED' || ticket.id !== source.sourceId || ticket.payer !== 'VISITOR' || fee.obligationId !== obligationId ||
            (fee.state !== 'UNPAID' && fee.state !== 'REQUESTED') || fee.cashPaise !== payment.cashDuePaise ||
            fee.benefitPaise !== 0 || fee.cashPaise !== fee.feePaise) {
          session.guard(() => setChanged(true))();
          return;
        }
      } catch { session.guard(() => setChanged(true))(); return; }
      if (!session.guard(() => true)()) return;
      setChecking(false);
    }
    try {
      // Close the observer before a fast reply invalidates observed reads.
      flushSync(() => setSubmittedBalance(payment));
      start.reset();
      const result = await start.submit({ id: obligationId, expectedVersion: payment.version, method },
        reply => reply.obligationId === obligationId && reply.attempt.method === method &&
          reply.attempt.amountPaise === payment.cashDuePaise &&
          (!parkingPilot || (reply.version === payment.version + 1 && reply.attempt.status === 'PENDING')));
      if (!result || !session.guard(() => true)()) return;
      if (checkout !== 'PILOT' && result.checkoutHandle && result.attempt.status === 'PENDING') await checkout(result);
      // A browser return is only a hint. The authoritative read decides what can be shown.
      // Re-enabling the invalidated parking observer already requests this read.
      if (!parkingPilot) await intent.refetch();
      submitted.current = false;
    } catch {
      session.guard(() => setUnknown(true))();
    }
  }
  return <>
    {checkout === 'PILOT' && <p>Choose a test payment. No money moves and no bank details are needed.</p>}
    <Pay amount={payment.cashDuePaise} methods={available} onPay={method => void pay(method)}
      busy={checking || start.phase.state === 'saving'} />
  </>;
}

function ValetRecovery({ operationId, record }: { operationId: string; record: Output<'getParkingSession'> }) {
  const lookup = useGetMobilityOperation({ id: operationId });
  const result = lookup.data?.result;
  const committed = lookup.data?.id === operationId && result?.state === 'COMMITTED' && result.entityId === record.id;
  const current = useGetParkingSession({ id: record.id }, { enabled: committed });
  const ticket = current.data;
  if (committed && ticket?.id === record.id && ticket.version >= result.version &&
      ticket.service.mode === 'VALET' && ticket.service.custody.state !== 'PARKED') {
    return <Status state="success">The valet received your request.</Status>;
  }
  return <Status state="pending">Return unconfirmed. Check with the valet before requesting again.
    <Action tone="secondary" busy={lookup.isFetching}
      onClick={() => void lookup.refetch().catch(() => {})}>Check return request</Action>
  </Status>;
}

function ParkingPayment({ scope, payer, record, outstanding, checkout, readTicket }: {
  scope: GuestScope; payer?: ParkingPayer; record: Output<'getParkingSession'>;
  outstanding?: Outstanding; checkout?: Checkout; readTicket: ReadTicket;
}) {
  const fee = record.settlement;
  if (record.state === 'PARKED' || (fee.state !== 'REQUESTED' && fee.state !== 'UNPAID') ||
      fee.benefitPaise !== 0 || fee.cashPaise <= 0 || fee.cashPaise !== fee.feePaise) return <NotGranted />;
  const obligationId = fee.obligationId;
  const source = { sourceType: 'PARKING', sourceId: record.id } as const;
  if (outstanding?.kind === 'PARKING_PAYMENT' && paymentGrants(scope)) {
    return <Payment scope={scope} source={source} obligationId={obligationId}
      checkout={checkout} readTicket={readTicket} outstanding={outstanding} parkingVersion={record.version} expectedCash={fee.cashPaise} />;
  }
  if (!payer || !paymentGrants(payer) || payer.resource !== record.id ||
      payer.obligationId !== obligationId || payer.parkingVersion !== record.version) return <NotGranted />;
  return <Expiring until={payer.expires} stop={payer.session.close}>
    <QuerySessionProvider session={payer.session}>
      <Payment scope={payer} source={source} obligationId={obligationId} checkout={checkout}
        readTicket={readTicket} parkingVersion={payer.parkingVersion} expectedCash={fee.cashPaise} />
      <ReviewPending scope={payer} />
    </QuerySessionProvider>
  </Expiring>;
}

export function LiveParking({ scope, id, checkout, outstanding, payer, onSettled }: {
  onSettled?: () => void;
  payer?: ParkingPayer;
  scope: GuestScope; id: string; checkout?: Checkout; outstanding?: Outstanding;
}) {
  const enabled = scope.can('getParkingSession') && (outstanding ? id === scope.resource : scope.parking);
  const visible = useContext(ServiceVisible);
  const parking = useGetParkingSession({ id }, {
    // Reception can rotate this grant while the guest is displaying their
    // pass. Leave polling to the visible service and the session owner.
    enabled: enabled && visible,
    poll: { kind: 'arrival', terminal: record => record.state === 'EXITED' && record.settlement.state === 'SETTLED' },
  });
  const valet = useRecorded(scope, 'requestValetReturn', useRequestValetReturn());
  const session = useQuerySession();
  const settled = enabled && !outstanding && payer?.resource === id && parking.data?.id === id &&
    parking.data.payer === 'VISITOR' && parking.data.settlement.state === 'SETTLED' &&
    parking.data.settlement.obligationId === payer.obligationId;
  useEffect(() => { if (settled) onSettled?.(); }, [settled, onSettled]);
  if (!enabled) return <NotGranted />;
  const record = parking.data;
  if (!record) return <Waiting error={parking.error} retry={parking.refetch} />;
  const fee = record.settlement;
  if (record.id !== id || record.payer === 'EMPLOYEE' || (outstanding && record.version !== scope.proofVersion) ||
    (outstanding?.kind === 'PARKING_PAYMENT' && (record.state === 'PARKED' || !['UNPAID', 'REQUESTED', 'PENDING', 'ESCALATED'].includes(fee.state) || record.payer !== 'VISITOR')) ||
    (outstanding?.kind === 'RETURN' && (record.state !== 'PARKED' || record.service.mode !== 'VALET' || record.service.custody.state !== 'REQUESTED'))) {
    return <Status state="empty">This service is no longer available.</Status>;
  }
  const ready = record.state === 'PARKED' && record.service.mode === 'VALET' &&
    record.service.custody.state === 'REQUESTED' && record.service.custody.readyAt;
  const pin = ready && scope.can('getValetPin') &&
    <HandoverCode key={record.version} label="valet PIN" read={async signal => {
      if (outstanding && (outstanding.kind !== 'RETURN' ||
        !await refreshOutstanding(session, outstanding, scope.proofVersion))) return;
      if (signal.aborted) return;
      const fresh = await parking.refetch();
      if (signal.aborted || fresh.id !== id || fresh.version !== record.version || fresh.state !== 'PARKED' ||
          fresh.service.mode !== 'VALET' || fresh.service.custody.state !== 'REQUESTED' ||
          fresh.service.custody.readyAt !== ready) return;
      const value = await scope.reveal('getValetPin', { id }, signal);
      if (value?.id === id) return { value: value.pin, expiresAt: value.expiresAt };
    }} />;
  if (outstanding?.kind === 'RETURN') return <Card title="Vehicle return">
    <Status state={ready ? 'success' : 'pending'}>{ready ? 'Your vehicle is ready for collection.' :
      'Return requested. Wait for the attendant to confirm your vehicle is ready.'} Give the valet your PIN when you collect the vehicle.</Status>
    {pin}
  </Card>;
  return <Parking record={record} limited={!!outstanding}
    retrieve={!outstanding && scope.journal && scope.can('requestValetReturn', 'getMobilityOperation') && valet.phase.state === 'idle'
      ? input => void valet.submit(input, reply => reply.id === id && reply.version > input.expectedVersion &&
        reply.service.mode === 'VALET' && reply.service.custody.state === 'REQUESTED') : undefined}>
    {valet.phase.state === 'saving' && <Waiting />}
    {valet.phase.state === 'failed' && <Waiting error={valet.phase.error} />}
    {valet.phase.state === 'blocked' && <Blocked />}
    {valet.phase.state === 'unknown' && <>
      <ValetRecovery operationId={valet.phase.operationId} record={record} /><ReviewPending scope={scope} />
    </>}
    {pin}
    {record.payer === 'VISITOR' &&
      (fee.state === 'REQUESTED' || fee.state === 'UNPAID') &&
      <ParkingPayment scope={scope} payer={payer} record={record} outstanding={outstanding}
        readTicket={parking.refetch} checkout={checkout} />}
    {outstanding?.kind === 'PARKING_PAYMENT' && <ReviewPending scope={scope} />}
  </Parking>;
}

export function LivePickup({ scope, id, outlet, checkout, limited = false }: {
  scope: GuestScope; id: string; outlet?: string; checkout?: Checkout; limited?: boolean;
}) {
  const terminal = (order: Output<'getFoodOrder'>) =>
    ['COLLECTED', 'DELIVERED', 'REJECTED', 'EXPIRED', 'CANCELLED'].includes(order.status);
  const enabled = scope.can('getFoodOrder') && (limited ? id === scope.resource : !!outlet && scope.pickup(outlet));
  const order = useGetFoodOrder({ id }, { enabled, poll: { kind: 'order', terminal } });
  const { phase, submit } = useRecorded(scope, 'createPaymentIntent', useCreatePaymentIntent());
  if (!enabled) return <NotGranted />;
  const value = order.data;
  if (!value) return <Waiting error={order.error} retry={order.refetch} />;
  if (value.orderId !== id || (outlet && value.outletId !== outlet) || value.fulfilment !== 'PICKUP' ||
    (limited && (value.version !== scope.proofVersion || value.reviewOpen ||
      !['POS_PENDING', 'ACCEPTED', 'PREPARING', 'READY'].includes(value.status)))) return <Status state="empty">This pickup is no longer available.</Status>;
  const source = { sourceId: id, sourceType: 'FOOD' } as const;
  const pay = !limited && !value.reviewOpen && value.status === 'AWAITING_FUNDING';
  const permitted = !!checkout && !!scope.journal && scope.can('createPaymentIntent') && paymentGrants(scope);
  return <OrderStatus order={value} pilot={checkout === 'PILOT'}>
    {!limited && !value.reviewOpen && value.status === 'READY' && scope.can('getFoodPickupCode') &&
      <HandoverCode key={value.version} label="pickup code" read={async signal => {
        const fresh = await order.refetch();
        if (signal.aborted || fresh.status !== 'READY' || fresh.reviewOpen || fresh.orderId !== id ||
            fresh.version !== value.version || fresh.fulfilment !== 'PICKUP' || fresh.outletId !== outlet) return;
        const result = await scope.reveal('getFoodPickupCode', { id }, signal);
        if (result?.orderId === id && result.outletId === outlet && result.version === value.version)
          return { value: result.code, expiresAt: result.expiresAt };
      }} />}
    {pay && <>
      {phase.state === 'idle' && (permitted ? <Action onClick={() => void submit(source,
        result => result.sourceId === id && result.sourceType === 'FOOD')}>Review payment methods</Action> : <Blocked />)}
      {phase.state === 'saving' && <Waiting />}
      {phase.state === 'blocked' && <Blocked />}
      {phase.state === 'failed' && <Waiting error={phase.error} />}
      {phase.state === 'unknown' && <><CheckFinance operationId={phase.operationId} /><ReviewPending scope={scope} /></>}
    </>}
    {!limited && phase.state === 'confirmed' && (pay || checkout === 'PILOT') &&
      <Payment scope={scope} source={source} obligationId={phase.result.obligationId} checkout={checkout}
        expectedCash={value.grossPaise} readOnly={!pay} />}
    {!limited && !terminal(value) && <Action tone="secondary" busy={order.isFetching}
      onClick={() => void order.refetch().catch(() => {})}>Refresh pickup</Action>}
  </OrderStatus>;
}

type MenuProps = { scope: GuestScope; outlet: string; checkout?: Checkout };

// Reopen only the references supplied by the visit owner after reconnect.
// Each selection still needs a fresh, matching, scoped order from the writer.
export function FoodService({ orders = [], ...menu }: MenuProps & { orders?: readonly string[] }) {
  const [selection, choose] = useState<string | undefined>(orders[0]);
  const current = selection && orders.includes(selection) ? selection : undefined;
  const { outlet, scope } = menu;
  if (!scope.pickup(outlet)) return <NotGranted />;
  return <div className="visit-flow">
    {orders.length > 0 && <div className="visit-controls" role="group" aria-label="Pickup orders">
      {orders.map((id, index) => <Action key={id} tone="secondary" aria-pressed={current === id}
        onClick={() => choose(id)}>Pickup {index + 1}</Action>)}
      <Action tone="secondary" aria-pressed={!current} onClick={() => choose(undefined)}>New order</Action>
    </div>}
    {current ? <LivePickup key={current} {...menu} id={current} /> : <LiveMenu {...menu} />}
  </div>;
}

// The host can explicitly limit an eligible guest to browsing. This path
// never mounts the basket, order or payment mutations.
export function ReadOnlyMenu({ outlet, awaitingReception }: { outlet: string; awaitingReception?: boolean }) {
  const [pages, setPages] = useState<string[]>([]);
  const menu = useGetOutletMenu({ id: outlet, cursor: pages.at(-1) });
  if (!menu.data) return <Waiting error={menu.error} retry={menu.refetch} />;
  if (menu.data.outletId !== outlet) return <NotGranted />;
  const { items, nextCursor } = menu.data;
  return <Card title="Outlet menu" description={awaitingReception ?
    'Browse the menu now. Check in at reception and refresh your visit to see available ordering options.' :
    'You can browse the menu. Ordering and payment are unavailable for this visit.'}>
    {!items.length && <Status state="empty">No items are available on this page.</Status>}
    <ItemList>{items.map(item => <div key={item.sku} className="visit-row">
      <strong>{item.name}</strong>
      <span>{money(item.pricePaise)}{item.stock === 0 && ' · Sold out'}</span>
    </div>)}</ItemList>
    <div className="visit-controls">
      {!!pages.length && <Action tone="secondary" disabled={menu.isFetching}
        onClick={() => setPages(pages.slice(0, -1))}>Previous items</Action>}
      {nextCursor && !pages.includes(nextCursor) && <Action tone="secondary" disabled={menu.isFetching}
        onClick={() => setPages([...pages, nextCursor])}>More items</Action>}
      <Action tone="secondary" busy={menu.isFetching}
        onClick={() => void menu.refetch().catch(() => {})}>Refresh menu</Action>
    </div>
  </Card>;
}

function CheckOrder({ operationId, ...menu }: MenuProps & { operationId: string }) {
  const recovery = useGetFoodOperation({ id: operationId });
  if (recovery.data?.operationId === operationId && recovery.data.outcome === 'COMMITTED')
    return <LivePickup id={recovery.data.resourceId} {...menu} />;
  return <Status state="pending">Order unconfirmed. Ask the outlet to check before ordering again.</Status>;
}

export function LiveMenu({ scope, outlet, checkout }: MenuProps) {
  const enabled = scope.pickup(outlet) && scope.can('getOutletMenu', 'quoteFoodCart', 'placeFoodOrder', 'getFoodOperation', 'getFoodOrder',
    'createPaymentIntent') && paymentGrants(scope);
  const menu = useGetOutletMenu({ id: outlet }, { enabled });
  const quote = useRecorded(scope, 'quoteFoodCart', useQuoteFoodCart());
  const place = useRecorded(scope, 'placeFoodOrder', usePlaceFoodOrder());
  if (!enabled) return <NotGranted />;
  if (!scope.journal || quote.phase.state === 'blocked' || place.phase.state === 'blocked') return <Blocked />;
  if (place.phase.state === 'unknown') return <>
    <CheckOrder operationId={place.phase.operationId} scope={scope} outlet={outlet} checkout={checkout} />
    <ReviewPending scope={scope} />
  </>;
  if (place.phase.state === 'confirmed')
    return <LivePickup scope={scope} id={place.phase.result.orderId} outlet={outlet} checkout={checkout} />;
  if (place.phase.state === 'failed') return <Waiting error={place.phase.error} />;
  if (!menu.data) return <Waiting error={menu.error} retry={menu.refetch} />;
  if (menu.data.outletId !== outlet) return <Status state="denied">Open the outlet code again in this browser.</Status>;
  if (!checkout) return <Card title="Pickup unavailable"><Status state="offline">
    Secure checkout is unavailable. Check with the outlet before ordering.
  </Status></Card>;
  if (quote.phase.state === 'failed') return <Waiting error={quote.phase.error} />;
  if (quote.phase.state === 'unknown') return <><Blocked /><ReviewPending scope={scope} /></>;
  return <>
    <div hidden={quote.phase.state === 'confirmed'}>
      <MenuCard menu={menu.data} busy={quote.phase.state === 'saving'}
        onQuote={input => void quote.submit(input, result => result.outletId === outlet)} />
    </div>
    {quote.phase.state === 'confirmed' && <Review menu={menu.data} quote={quote.phase.result} edit={quote.reset}
      busy={place.phase.state === 'saving'} submit={input => void place.submit(
        checkout === 'PILOT' ? { ...input, checkout: 'SELECT_METHOD' } : input,
        value => value.outletId === outlet && value.fulfilment === 'PICKUP')} />}
  </>;
}
