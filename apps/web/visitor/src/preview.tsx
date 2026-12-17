'use client';

import type { Output } from '@rmz/contracts';
import { Action, Card, Status } from '@rmz/web-ui';
import { useEffect, useState } from 'react';
import { Directions, Help, LostItem, MenuCard, OrderStatus, Parking, Pay, Privacy, Review } from './services';
import { Ended, Invitation, Visit } from './visit';

// Only the development route and local tests import this scenario. All records
// represent one fictional visit. No credentials, QR payloads or payment handles.
const itinerary: Output<'getVisitorItinerary'> = {
  id: 'visit-preview', memberId: 'member-preview', entitlementId: 'entitlement-preview',
  startsAt: '2027-01-05T04:00:00Z', endsAt: '2027-01-05T09:00:00Z', meetingPlaceId: 'room-b6', version: 1,
};
const menu: Output<'getOutletMenu'> = {
  outletId: 'garden-cafe', version: 1, asOf: itinerary.startsAt,
  items: [
    { sku: 'bowl', name: 'Paneer rice bowl', pricePaise: 18500, stock: 3 },
    { sku: 'lime', name: 'Fresh lime soda', pricePaise: 6500, stock: 4 },
    { sku: 'dosa', name: 'Masala dosa', pricePaise: 9500, stock: 0 },
  ],
};
const methods: Output<'getPaymentMethods'>['methods'] = [
  { method: 'UPI', flow: 'REDIRECT' }, { method: 'CARD', flow: 'HOSTED' },
];
const parking: Output<'getParkingSession'> = {
  id: 'parking-preview', level: 'B1', bayId: 'E-18', version: 1, payer: 'VISITOR',
  service: { mode: 'SELF' }, state: 'EXIT_REQUESTED', entryMethod: 'CAMPUS_PASS', enteredAt: itinerary.startsAt,
  settlement: { state: 'REQUESTED', feePaise: 8500, cashPaise: 8500, benefitPaise: 0, obligationId: 'fee-preview' },
};
const route: Output<'getIndoorRoute'> = {
  mapVersion: 1, steps: [
    { location: { id: 'east', label: 'East reception', floorId: 'G', buildingId: 'A', kind: 'LANDMARK' },
      instruction: 'From the desk, follow the covered walkway past the garden to Tower B.' },
    { location: { id: 'lift-b', label: 'Tower B lifts', floorId: 'G', buildingId: 'B', kind: 'LANDMARK' },
      instruction: 'Take the accessible lift to level 6.' },
    { location: { id: 'room-b6', label: 'Meeting room 6B', floorId: '6', buildingId: 'B', kind: 'ROOM' },
      instruction: 'Turn left at the lift. Room 6B is the second door on your right.' },
  ],
};

function SamplePass() {
  const [frame, setFrame] = useState(1);
  useEffect(() => {
    const timer = setInterval(() => setFrame(n => n + 1), 30_000);
    return () => clearInterval(timer);
  }, []);
  return <>
    <div className="visit-sample" aria-hidden="true">SAMPLE · {frame}</div>
    <Status state="default">Preview only. This sample changes every 30 seconds and cannot open a gate.</Status>
  </>;
}

function SampleHelp() {
  const [shared, setShared] = useState(false);
  return <Help state="OPEN" contact={<strong>Simulation only. No alert was sent. For help, speak to a guard or reception.</strong>}
    update={() => setShared(true)}>
    {shared && <Status state="success">Landmark added to the sample request.</Status>}
  </Help>;
}

function SamplePrivacy() {
  const [choices, setChoices] = useState<Output<'getConsentChoices'>['choices']>([
    { purposeId: 'news', title: 'Campus news', text: 'Occasional events and updates.', noticeVersion: 1, version: 1, decision: 'ACCEPTED' },
    { purposeId: 'feedback', title: 'Visit surveys', text: 'Invite me to give feedback.', noticeVersion: 1, version: 0, decision: 'UNANSWERED' },
  ]);
  return <Privacy choices={choices} save={input => setChoices(choices.map(choice => choice.purposeId === input.id
    ? { ...choice, decision: input.decision, version: choice.version + 1 } : choice))} />;
}

type Order = Output<'getFoodOrder'>;
function SampleMenu({ place }: { place: (order: Order) => void }) {
  const [quote, setQuote] = useState<Output<'quoteFoodCart'>>();
  return <div className="visit-flow">
    <p>Garden Café · Sample outlet code</p>
    <div hidden={!!quote}>
      <MenuCard menu={menu} onQuote={input => {
        const lines = input.lines.map(line => ({ ...line, pricePaise: menu.items.find(item => item.sku === line.sku)!.pricePaise }));
        setQuote({ lines, outletId: menu.outletId, cartId: 'sample-cart', version: 1, menuVersion: menu.version,
          expiresAt: itinerary.endsAt, grossPaise: lines.reduce((sum, l) => sum + l.quantity * l.pricePaise, 0) });
      }} />
    </div>
    {quote && <Review menu={menu} quote={quote} edit={() => setQuote(undefined)} submit={() => place({
      orderId: 'sample-order', outletId: menu.outletId, lines: quote.lines, grossPaise: quote.grossPaise,
      createdAt: itinerary.startsAt, reviewOpen: false, status: 'AWAITING_FUNDING', version: 1, fulfilment: 'PICKUP',
    })} />}
  </div>;
}

function SampleVisit({ onEnd }: { onEnd: () => void }) {
  const [sos, send] = useState(false);
  const [reported, setReported] = useState(false);
  const [ticket, setTicket] = useState(parking);
  const [order, place] = useState<Order>();
  const [paymentPending, setPending] = useState(false);
  const [access, select] = useState<'visit' | 'closed' | 'pickup' | 'parking'>('visit');
  const active = access === 'visit';
  const settlement = ticket.settlement;
  const parkingOpen = settlement.state === 'PENDING' || settlement.state === 'REQUESTED';
  const pickupOpen = order && ['POS_PENDING', 'PREPARING', 'READY'].includes(order.status);
  const parkingView = <Parking record={ticket} limited={!active}>
    {settlement.state === 'REQUESTED' && <Pay amount={settlement.cashPaise} methods={methods}
      onPay={() => setTicket({ ...ticket, state: 'EXIT_AUTHORISED', settlement: { ...settlement, state: 'PENDING' } })} />}
    {settlement.state === 'PENDING' && <Action onClick={() => {
      setTicket({ ...ticket, state: 'EXITED', settlement: { ...settlement, state: 'SETTLED', receiptId: 'sample-85' } });
      if (!active) select('closed');
    }}>Check parking payment</Action>}
  </Parking>;
  const pickupView = order ? <OrderStatus order={order}>
    {order.status === 'AWAITING_FUNDING' && active && (paymentPending
      ? <Action onClick={() => place({ ...order, status: 'POS_PENDING' })}>Check payment status</Action>
      : <Pay amount={order.grossPaise} methods={methods} onPay={() => setPending(true)} />)}
    {order.status === 'POS_PENDING' && <Action onClick={() => place({ ...order, status: 'PREPARING' })}>Check outlet status</Action>}
    {order.status === 'PREPARING' && <Action onClick={() => place({ ...order, status: 'READY' })}>Refresh pickup</Action>}
    {order.status === 'READY' && <Action tone="secondary" onClick={() => {
      place({ ...order, status: 'COLLECTED' });
      if (!active) select('closed');
    }}>Simulate outlet collection</Action>}
  </OrderStatus> : <SampleMenu place={place} />;

  if (!active) return <Ended preview>
    {access === 'closed' && <Card title="Remaining services">
      {pickupOpen && <Action onClick={() => select('pickup')}>Open pickup link</Action>}
      {parkingOpen && <Action onClick={() => select('parking')}>Open parking payment link</Action>}
      {!pickupOpen && !parkingOpen && <Status state="empty">No remaining services.</Status>}
      {paymentPending && order?.status === 'AWAITING_FUNDING' &&
        <Status state="pending">Payment unconfirmed. Ask the outlet to check the original payment. Do not pay again.</Status>}
    </Card>}
    {access === 'parking' && parkingOpen && parkingView}
    {access === 'pickup' && pickupOpen && pickupView}
    {access !== 'closed' && <Action tone="secondary" onClick={() => select('closed')}>Close service</Action>}
    <Action tone="secondary" onClick={onEnd}>End preview</Action>
  </Ended>;

  return <Visit preview itinerary={itinerary} campus="Garden Square" destination="Tower B · Room 6B"
    sosActive={sos} sendSOS={() => send(true)} sos={<SampleHelp />}
    pass={<SamplePass />}
    screens={{
      Directions: <Directions route={route} />, Parking: parkingView, Food: pickupView, Privacy: <SamplePrivacy />,
      Help: reported ? <Status state="success">Sample report recorded. Ask reception to check for a match.</Status>
        : <LostItem location="Tower B · Room 6B" report={() => setReported(true)} />,
    }}>
    <div className="visit-row visit-footer">
      <small>Preview only. All charges, messages and emergency requests are simulated.</small>
      <Action tone="secondary" onClick={() => select('closed')}>Simulate reception checkout</Action>
    </div>
  </Visit>;
}

export function Preview() {
  const [open, setOpen] = useState(false);
  if (process.env.NODE_ENV === 'production') return <Invitation />;
  return open ? <SampleVisit onEnd={() => setOpen(false)} /> :
    <Invitation preview onOpen={() => setOpen(true)}>
      <small>Fictional visit. No messages, payments or emergency alerts are sent.</small>
    </Invitation>;
}
