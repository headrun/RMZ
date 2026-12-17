'use client';

import { ApiError } from '@rmz/api-clients';
import type { Output } from '@rmz/contracts';
import { useState } from 'react';
import { EventPicker, Roster } from './events';
import { Admission, NewEvent, Offers, type Listing } from './forms';
import { OrderBoard, Payouts, Sales } from './orders';
import { Choice, Workspace } from './portal';

// Only the development preview imports these invented snapshots. No transport or credentials.
const updated = '2027-01-15T07:00:00Z';
const outlet = 'sample-outlet';
const partner = 'sample-arts';
const orders: Output<'listOutletOrders'> = {
  items: [
    { orderId: 'B-108', fulfilment: 'DESK', status: 'READY', grossPaise: 38500, createdAt: '2027-01-15T06:55:00Z', reviewOpen: false, version: 4, outletId: outlet },
    { orderId: 'B-107', fulfilment: 'PICKUP', status: 'PREPARING', grossPaise: 25500, createdAt: '2027-01-15T06:53:00Z', reviewOpen: false, version: 3, outletId: outlet },
    { orderId: 'B-106', fulfilment: 'PICKUP', status: 'POS_PENDING', grossPaise: 18000, createdAt: '2027-01-15T06:51:00Z', reviewOpen: true, version: 2, outletId: outlet },
    { orderId: 'B-105', fulfilment: 'DESK', status: 'DELIVERED', grossPaise: 29500, createdAt: '2027-01-15T06:20:00Z', reviewOpen: false, version: 6, outletId: outlet },
  ],
};
const menu: Output<'getOutletMenu'> = {
  outletId: outlet, version: 22, asOf: updated, items: [
    { sku: 'bowl', name: 'Millet lunch bowl', stock: 18, pricePaise: 25500 },
    { sku: 'sandwich', name: 'Pesto toastie', stock: 7, pricePaise: 18000 },
    { sku: 'salad', name: 'Citrus salad', stock: 0, pricePaise: 21500 },
    { sku: 'tea', name: 'Ginger iced tea', stock: 21, pricePaise: 13000 },
  ],
};
const door = { id: 'studio-north', label: 'North entrance' };
const venue = { id: 'studio', label: 'Garden Studio', doors: [door] };
const concert: Listing = {
  id: 'acoustic', title: 'Acoustic evening', venueId: venue.id, doorIds: [door.id], pricePaise: 50000,
  startsAt: '2027-01-15T12:30:00Z', endsAt: '2027-01-15T14:00:00Z', admissionOpensAt: '2027-01-15T12:00:00Z',
  admissionClosesAt: '2027-01-15T13:00:00Z', salesOpenAt: '2027-01-01T04:00:00Z', salesCloseAt: '2027-01-15T11:30:00Z',
  capacity: 48, version: 1, state: 'PUBLISHED',
};
const terms: Output<'getOrganiserTerms'> = {
  termsId: 'agreement-01', version: 2, effectiveAt: '2027-01-01T00:00:00Z', partnerShareBps: 8000, dueBasis: 'POST_EVENT', delayDays: 2,
};
const dueAt = '2027-01-17T14:00:00Z';
const sales: Output<'getOrganiserEventSales'> = {
  eventId: concert.id, asOf: updated, bookedCount: 2, grossPaise: 100000,
  items: ['01', '02', '03'].map((id, index) => ({
    registrationId: 'Seat-' + id, state: index === 2 ? 'CANCELLED' : 'CONFIRMED', version: 2,
    funding: index === 2 ? 'REVERSED' : 'CONFIRMED', bookedAt: '2027-01-14T06:20:00Z', pricePaise: 50000,
    receipt: { obligationId: 'event-' + id, terms, discountPaise: 0, benefitPaise: 0, cashPaise: 50000,
      refundedCashPaise: index === 2 ? 50000 : 0, partnerPayablePaise: index === 2 ? 0 : 40000,
      dueAt: index === 2 ? null : dueAt, settledAt: null, payoutId: null },
  })),
};
const report = { day: '2027-01-15', version: 1, asOf: updated, freshness: 'CURRENT' } as const;

function ScannerSample() {
  const [reply, choose] = useState('admit');
  return <Admission key={reply} listing={concert} door={door} read={async () => 'sample-pass'}
    alternative={<Choice label="Sample reader result" options={[['admit', 'Valid booking'], ['duplicate', 'Already admitted'], ['deny', 'Cancelled booking']]}
      value={reply} onChange={choose} />}
    validate={async () => {
      if (reply === 'deny') throw new ApiError('FORBIDDEN', 'preview-denied');
      return { eventId: concert.id, decision: reply === 'admit' ? 'ADMITTED' : 'DUPLICATE', version: 2 };
    }} />;
}

function EventSample({ actions }: { actions: React.ReactNode }) {
  const [events, setEvents] = useState([concert]);
  return <Workspace preview name="The Courtyard Collective" campus="Garden Campus" duty="Event organiser" actions={actions}
    pages={[
      { title: 'Events', content: <>
        <NewEvent sample venues={[venue]} publish={async ({ eventRef, ...data }) => {
          const event: Listing = { ...data, id: eventRef, version: 1, state: 'PUBLISHED' };
          setEvents(current => [event, ...current]);
          return event;
        }} />
        <EventPicker events={events} venues={[venue]} cancel={async input => {
          const event = events.find(row => row.id === input.id)!;
          const cancelled = { ...event, state: 'CANCELLED', version: event.version + 1 } as const;
          setEvents(current => current.map(row => row.id === input.id ? cancelled : row));
          return cancelled;
        }}>{event => <Roster eventId={event.id} sales={event.id === concert.id ? sales :
          { eventId: event.id, asOf: updated, bookedCount: 0, grossPaise: 0, items: [] }} />}</EventPicker>
      </> },
      { title: 'Settlements', content: <>
        <Sales eventId={concert.id} report={{ ...report, result: { type: 'ORGANISER_SALES', eventId: concert.id,
          bookings: 2, admissions: 0, salesPaise: 100000, refundsPaise: 50000,
          settlements: [{ termsVersion: 2, payoutPaise: 80000, dueOn: '2027-01-17', paidOn: null }] } }} />
        <Payouts terms={terms} payouts={{ items: sales.items.slice(0, 2).map((item, i) => ({
          payoutId: partner + '-' + i, termsId: terms.termsId, obligationId: item.receipt!.obligationId, version: 1,
          dueAt, payablePaise: 40000, heldPaise: 0, instructedPaise: 0, settledPaise: 0,
        })) }} />
      </> },
    ]} />;
}

export function PartnerPreview() {
  const [role, choose] = useState('owner');
  const actions = <Choice label="Preview assignment" value={role} onChange={choose}
    options={[['owner', 'Outlet owner'], ['staff', 'Outlet staff'], ['organiser', 'Event organiser'], ['scanner', 'Door attendant']]} />;
  if (role === 'organiser') return <EventSample actions={actions} />;
  if (role === 'scanner') return <Workspace preview name="Garden Studio" campus="Garden Campus"
    duty="Door attendant" actions={actions} pages={[{ title: 'Admissions', content: <ScannerSample /> }]} />;
  const board = { title: 'Orders', content: <OrderBoard outlet={outlet} orders={orders} menu={menu} hours="East Arcade · Open 8 am to 6 pm IST" /> };
  return <Workspace key={role} preview name="Cedar & Rye" campus="Garden Campus" duty={role === 'owner' ? 'Outlet owner' : 'Outlet staff'}
    actions={actions} pages={role === 'staff' ? [board] : [board,
      { title: 'Offers', content: <Offers outlet={outlet} sample
        publish={async () => ({ id: 'demo-offer', version: 2, state: 'SCHEDULED' })}
        withdraw={async () => ({ id: 'demo-offer', version: 3, state: 'WITHDRAWN' })} /> },
      { title: 'Sales & payouts', content: <>
        <Sales report={{ ...report, result: {
          type: 'OUTLET_DAILY', orders: 54, salesPaise: 1425000, refundsPaise: 18000, payoutsPaise: 1125600, ratings: 18, ratingSum: 85,
        } }} rating={{ kind: 'OUTLET', id: outlet, count: 18, scoreSum: 85 }} />
        <Payouts terms={{ ...terms, partnerId: outlet, partnerKind: 'OUTLET', rulesId: 'standard', dueBasis: 'FULFILMENT' }}
          payouts={{ items: [{ payoutId: 'Cedar-152', obligationId: 'invoice-152', termsId: terms.termsId, version: 2,
            dueAt, payablePaise: 1125600, heldPaise: 15000, instructedPaise: 1110600, settledPaise: 0 }] }} />
      </> },
    ]} />;
}
