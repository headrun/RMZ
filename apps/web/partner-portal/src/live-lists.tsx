'use client';

import type { Output } from '@rmz/contracts';
import {
  useCancelCampusEvent, useCreateCampusEvent, useGetDeliveryProgress, useGetOrganiserEventSales,
  useGetOrganiserTerms, useGetOutletStock, useGetPartnerPayouts, useGetPartnerTerms,
  useListCampusEvents, useListOutletOrders, useListRetailListings,
} from '@rmz/query-hooks';
import { Card, Status } from '@rmz/web-ui';
import { useLayoutEffect, useRef, useState } from 'react';
import type { Binding, Run } from './connected';
import { EventPicker, Roster } from './events';
import { NewEvent, Submit, type Listing } from './forms';
import { EffectiveTerms, OrderBoard, Payouts, Stock } from './orders';
import { ReadState, usePages } from './pagination';
import { Pickup } from './pickup';
import { human, when } from './portal';
import { DailyReport, type RequestExport } from './reports';

function DeliveryStatus({ orderId }: { orderId: string }) {
  const progress = useGetDeliveryProgress({ id: orderId }, {
    poll: { kind: 'runner', terminal: result => result.state === 'DELIVERED' },
  });
  return progress.data && !progress.error ? <small>Delivery · {human(progress.data.state)} · {when(progress.data.updatedAt)}</small>
    : <ReadState query={progress} />;
}

function OpeningHours({ id }: { id: string }) {
  const pages = usePages('Opening hours');
  const listings = useListRetailListings({ cursor: pages.cursor });
  if (!listings.data || listings.error) return <ReadState query={listings} back={pages.controls()} />;
  const current = listings.data.items.find(row => row.content.outletId === id);
  if (!current) return <>
    <p>{listings.data.nextCursor ? 'Check the next page for your listing.' : 'No hours listed on this page. Check your POS.'}</p>
    {pages.controls(listings.data.nextCursor)}
  </>;
  return <div>
    <strong>{current.content.locationLabel} · {current.openNow ? 'Open now' : 'Closed'}</strong>
    {current.content.hours.map(hour => <p key={hour.startsAt}>{when(hour.startsAt)} to {when(hour.endsAt)}</p>)}
  </div>;
}

function LiveStock({ id }: { id: string }) {
  const pages = usePages('Stock');
  const stock = useGetOutletStock({ id, cursor: pages.cursor });
  if (!stock.data || stock.error) return <>
    {stock.error && <p>Stock could not be verified. Check the POS before confirming availability.</p>}
    <ReadState query={stock} back={pages.controls()} />
  </>;
  if (stock.data.outletId !== id) return <Status state="denied">Stock belongs to a different outlet.</Status>;
  return <>
    <Stock menu={stock.data} />
    {pages.controls(stock.data.nextCursor)}
    <Submit label="Refresh stock" run={async () => { await stock.refetch(); }} />
  </>;
}

export function OutletDetails({ partner }: { partner: Binding }) {
  return <>
    {partner.can('listRetailListings') && <OpeningHours id={partner.id} />}
    {partner.onShift && partner.can('getOutletStock') ? <LiveStock id={partner.id} /> :
      <p>Check current prices and stock in your POS.</p>}
  </>;
}

export function LiveOrders({ partner, run }: { partner: Binding; run: Run }) {
  const pages = usePages('Orders');
  const query = useListOutletOrders({ id: partner.id, cursor: pages.cursor }, { poll: { kind: 'order', terminal: () => false } });
  const [receipt, collected] = useState<Output<'redeemFoodPickup'>>();
  const confirmation = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (receipt) confirmation.current?.focus(); }, [receipt]);
  const counter = partner.pilot && partner.journal && partner.can('redeemFoodPickup', 'getFoodOperation');
  return <>
    {receipt && <Status ref={confirmation} tabIndex={-1} className="partner-review" state="success">
      Pickup confirmed for {receipt.orderId} at {when(receipt.collectedAt)}. Hand over once.
    </Status>}
    {!query.data || query.error ? <ReadState query={query} back={pages.controls()} /> :
      <OrderBoard outlet={partner.id} orders={query.data}
        pickup={counter ? order => order.orderId === receipt?.orderId ?
          <small>Collection recorded. Refresh the order status.</small> :
          <Pickup key={order.version} order={order} run={run} collected={collected} /> : undefined}
        delivery={partner.can('getDeliveryProgress') ? id => <DeliveryStatus orderId={id} /> : undefined}
        details={<OutletDetails partner={partner} />} next={pages.controls(query.data.nextCursor)}
        refresh={<Submit label="Refresh orders" run={async () => { await query.refetch(); }} />} />}
  </>;
}

export function LiveTerms({ partner }: { partner: Binding }) {
  const organiser = useGetOrganiserTerms({}, { enabled: partner.role === 'organiser' });
  const outlet = useGetPartnerTerms({ id: partner.id }, { enabled: partner.role === 'outlet' });
  const terms = partner.role === 'organiser' ? organiser : outlet;
  if (!terms.data || terms.error) return <ReadState query={terms} />;
  if (outlet.data && (outlet.data.partnerId !== partner.id || outlet.data.partnerKind !== 'OUTLET')) {
    return <Status state="denied">These terms do not match your assignment.</Status>;
  }
  return <EffectiveTerms terms={terms.data} />;
}

export function LivePayouts({ partner }: { partner: Binding }) {
  const pages = usePages('Payouts');
  const payments = useGetPartnerPayouts({ id: partner.id, cursor: pages.cursor });
  if (!payments.data || payments.error) return <ReadState query={payments} back={pages.controls()} />;
  return <Payouts payouts={payments.data} next={<>
    {pages.controls(payments.data.nextCursor)}
    <Submit label="Refresh payouts" run={async () => { await payments.refetch(); }} />
  </>} />;
}

function LiveRoster({ event }: { event: Listing }) {
  const pages = usePages('Bookings');
  const query = useGetOrganiserEventSales({ id: event.id, cursor: pages.cursor }, {
    poll: { kind: 'arrival', terminal: () => event.state === 'CANCELLED' || Date.now() >= Date.parse(event.endsAt) },
  });
  if (!query.data || query.error) return <ReadState query={query} back={pages.controls()} />;
  return <Roster sales={query.data} eventId={event.id} capacity={event.capacity} next={pages.controls(query.data.nextCursor)}
    refresh={<Submit label="Refresh bookings" run={async () => { await query.refetch(); }} />} />;
}

export function LiveEvents({ partner, run, request }: { partner: Binding; run: Run; request?: RequestExport }) {
  const pages = usePages('Events');
  const [publishedId, selectPublished] = useState<string>();
  const list = useListCampusEvents({ cursor: pages.cursor });
  const hasTerms = partner.can('getOrganiserTerms');
  const terms = useGetOrganiserTerms({}, { enabled: hasTerms });
  const verifiedTerms = terms.isSuccess && terms.isFetchedAfterMount ? terms.data : undefined;
  const publish = useCreateCampusEvent();
  const cancel = useCancelCampusEvent();
  return <>
    {hasTerms && (verifiedTerms ? <EffectiveTerms terms={verifiedTerms} /> : <ReadState query={terms} />)}
    {partner.journal && partner.can('createCampusEvent', 'getEventOperation') && (!hasTerms || verifiedTerms) &&
      <NewEvent venues={partner.venues ?? []} freeEventsOnly={partner.freeEventsOnly || (!!partner.pilot && !hasTerms)}
        ticketPricePaise={partner.pilot?.ticketPricePaise}
        publish={async input => {
          const published = await run('createCampusEvent', input, publish.mutateAsync,
            result => result.venueId === input.venueId && result.title === input.title && result.capacity === input.capacity &&
              result.pricePaise === input.pricePaise && result.doorIds.length === input.doorIds.length &&
              input.doorIds.every(door => result.doorIds.includes(door)) &&
              result.startsAt === input.startsAt && result.endsAt === input.endsAt &&
              result.salesOpenAt === input.salesOpenAt && result.salesCloseAt === input.salesCloseAt &&
              result.admissionOpensAt === input.admissionOpensAt && result.admissionClosesAt === input.admissionClosesAt);
          // Publishing changes the list snapshot and invalidates its cursors.
          pages.first();
          selectPublished(published.id);
          return published;
        }} />}
    {!list.data || list.error ? <ReadState query={list} back={pages.controls()} /> : <>
      <div className="partner-line">
        <Submit label="Refresh events" run={async () => { await list.refetch(); }} />
        {pages.controls(list.data.nextCursor)}
      </div>
      <EventPicker key={JSON.stringify([pages.cursor, publishedId])} events={list.data.items} venues={partner.venues}
        preferredId={publishedId}
        cancel={partner.journal && !list.isFetching && partner.can('cancelCampusEvent', 'getEventOperation') ?
          input => run('cancelCampusEvent', input, cancel.mutateAsync,
            result => result.id === input.id && result.version > input.expectedVersion) : undefined}>
        {event => <>
          {partner.can('getOrganiserEventSales') && <LiveRoster event={event} />}
          {partner.can('getScopedReport') && <Card title="Daily event sales">
            <DailyReport event={event} partner={partner} request={request} />
          </Card>}
        </>}
      </EventPicker>
    </>}
  </>;
}
