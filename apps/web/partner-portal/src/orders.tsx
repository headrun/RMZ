'use client';

import type { Output } from '@rmz/contracts';
import { Card, CardGrid, Detail, ItemList, Status } from '@rmz/web-ui';
import { useState, type ReactNode } from 'react';
import { Choice, human, money, Stats, when } from './portal';

type Orders = Output<'listOutletOrders'>;

export function OrderBoard({ outlet, orders, menu, hours, next, refresh, delivery, details, pickup }: {
  outlet: string; orders: Orders; menu?: Output<'getOutletMenu'>; hours?: string; details?: ReactNode; delivery?: (orderId: string) => ReactNode; next?: ReactNode; refresh?: ReactNode;
  pickup?: (order: Orders['items'][number]) => ReactNode;
}) {
  const [filter, setFilter] = useState('all');
  if (orders.items.some(item => item.outletId !== outlet) || (menu && menu.outletId !== outlet)) {
    return <Status state="denied">Outlet changed. Reopen your assigned workspace.</Status>;
  }
  const ready = orders.items.filter(item => item.status === 'READY' && !item.reviewOpen);
  const pending = orders.items.filter(item => item.reviewOpen || item.status === 'POS_PENDING');
  const rows = filter === 'ready' ? ready : filter === 'review' ? pending :
    filter === 'pickup' ? ready.filter(item => item.fulfilment === 'PICKUP') :
    filter === 'desk' ? orders.items.filter(item => item.fulfilment === 'DESK') : orders.items;
  return <>
    <Stats items={[[orders.nextCursor ? 'On this page' : 'Orders shown', orders.items.length],
      ['Ready', ready.length], ['Desk deliveries', orders.items.filter(item => item.fulfilment === 'DESK').length],
      ['Awaiting review', pending.length]]} />
    <CardGrid>
      <Card title="Orders" description={pickup ?
        'Pilot POS · Verify the customer’s code for ready pickups. Desk orders go to the assigned runner. Never collect payment here.' :
        'Prepare orders and confirm handover in your POS. All payments are online.'} actions={refresh}>
        <Choice label="Show orders" value={filter} onChange={setFilter}
          options={[[ 'all', 'All orders' ], [ 'ready', 'Ready' ], [ 'pickup', 'Ready for pickup' ],
            [ 'desk', 'Desk deliveries' ], [ 'review', 'Awaiting review' ]]} />
        {rows.length === 0 ? <Status state="empty">No matching orders. Check the filter or refresh the list.</Status> :
          <ItemList>{rows.map(order => <div className="partner-line" key={order.orderId}>
            <div className="partner-details"><strong>{order.orderId} · {order.fulfilment === 'PICKUP' ? 'Counter pickup' : 'Desk delivery'}</strong>
              <small>{when(order.createdAt)}</small>{' '}
              {order.fulfilment === 'DESK' && ready.includes(order) && delivery?.(order.orderId)}
            </div>
            <div><strong>{money(order.grossPaise)}</strong>
              <span className="partner-label" data-waiting={pending.includes(order)}>
                {order.reviewOpen ? 'Under review' : order.status === 'POS_PENDING' ? 'Awaiting POS' : human(order.status)}
              </span></div>
            {order.fulfilment === 'PICKUP' && ready.includes(order) && pickup?.(order)}
          </div>)}</ItemList>}
        {pending.length > 0 && <Status state="pending">Check outstanding orders in the original POS before taking any further action.</Status>}
        {next}
      </Card>
      <Card title="Outlet details" description={hours}>
        {details ?? (menu ? <Stock menu={menu} /> : <p>Check current prices, hours and stock in your POS.</p>)}
      </Card>
    </CardGrid>
  </>;
}

export function Stock({ menu }: { menu: Output<'getOutletStock'> }) {
  return <>
    <p className="partner-caption">Stock at {when(menu.asOf)} · Menu v{menu.version}</p>
    {!menu.items.length && <Status state="empty">No menu items on this page.</Status>}
    <ItemList>{menu.items.map(item => <div className="partner-line" key={item.sku}>
      <div><strong>{item.name}</strong><small>{item.stock ? item.stock + ' available' : 'Out of stock'}</small></div>
      <strong>{money(item.pricePaise)}</strong>
    </div>)}</ItemList>
  </>;
}

export function PartnerRating({ rating }: { rating: Output<'getRatingSummary'> }) {
  return <Card title={rating.kind === 'EVENT' ? 'Event rating' : 'Outlet rating'}>
    <p>{rating.count ? (rating.scoreSum / rating.count).toFixed(1) + ' out of 5' : 'No scores yet'} · {rating.count} ratings</p>
  </Card>;
}

export function Sales({ report, rating, eventId }: {
  report: Output<'getScopedReport'>; rating?: Output<'getRatingSummary'>; eventId?: string;
}) {
  const data = report.result;
  const outlet = data.type === 'OUTLET_DAILY' && eventId === undefined;
  if (!outlet && (data.type !== 'ORGANISER_SALES' || eventId !== data.eventId)) {
    return <Status state="denied">This report does not match the selected workspace.</Status>;
  }
  return <>
    <p className="partner-caption">Business day {report.day} · Updated {when(report.asOf)}</p>
    {report.freshness !== 'CURRENT' && <Status state="pending">Report {report.freshness === 'GAP' ? 'incomplete' : 'delayed'}. Wait for reconciliation before relying on these totals.</Status>}
    <Stats items={data.type === 'OUTLET_DAILY' ? [['Sales', money(data.salesPaise)], ['Orders', data.orders],
      ['Refunds', money(data.refundsPaise)], ['Payouts', money(data.payoutsPaise)]] :
      [['Sales', money(data.salesPaise)], ['Bookings', data.bookings], ['Admissions', data.admissions], ['Refunds', money(data.refundsPaise)]]} />
    {data.type === 'OUTLET_DAILY' && <p>Daily ratings · {data.ratings ?
      (data.ratingSum / data.ratings).toFixed(1) + ' out of 5 from ' + data.ratings + ' ratings' : 'No ratings for this day'}</p>}
    {outlet && rating?.kind === 'OUTLET' && <PartnerRating rating={rating} />}
    {data.type === 'ORGANISER_SALES' && data.settlements.length > 0 && <Card title="Event settlements">
      <ItemList>{data.settlements.map((entry, index) => <div className="partner-line" key={index}>
        <div><strong>{money(entry.payoutPaise)}</strong><small>Terms v{entry.termsVersion} · Due {entry.dueOn}</small></div>
        <span>{entry.paidOn ? 'Paid ' + entry.paidOn : 'Awaiting settlement'}</span>
      </div>)}</ItemList>
    </Card>}
  </>;
}

type Terms = Output<'getOrganiserTerms'> | Output<'getPartnerTerms'>;

export function Payouts({ terms, payouts, next }: {
  terms?: Terms; payouts: Output<'getPartnerPayouts'>; next?: ReactNode;
}) {
  return <CardGrid>
    <Card title="Partner payouts" description="Amounts are reported by Finance. Holds and transfers appear separately.">
      {!payouts.items.length && <Status state="empty">No payouts recorded for this partner.</Status>}
      <ItemList>{payouts.items.map(item => <div key={item.payoutId} className="partner-stack">
        <div className="partner-line"><strong>{money(item.payablePaise)}</strong><small>Due {when(item.dueAt)}</small></div>
        <Detail items={[{ label: 'On hold', value: money(item.heldPaise) }, { label: 'Instructed', value: money(item.instructedPaise) },
          { label: 'Settled', value: money(item.settledPaise) }, { label: 'Settlement date', value: item.settledAt ? when(item.settledAt) : 'Awaiting confirmation' }]} />
        <small>{item.payoutId} · {item.termsId}</small>
      </div>)}</ItemList>
      {next}
    </Card>
    {terms && <EffectiveTerms terms={terms} />}
  </CardGrid>;
}

export function EffectiveTerms({ terms }: { terms: Terms }) {
  return <Card title="Effective terms" description={terms.termsId + ' · Version ' + terms.version}>
      <Detail items={[{ label: 'Partner share', value: terms.partnerShareBps / 100 + '%' },
        { label: 'Payout due', value: terms.delayDays + ' days after ' + (terms.dueBasis === 'POST_EVENT' ? 'the event' : 'fulfilment') },
        { label: 'Effective from', value: when(terms.effectiveAt) }]} />
  </Card>;
}
