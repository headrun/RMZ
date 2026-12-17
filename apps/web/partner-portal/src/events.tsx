'use client';

import type { Input, Output } from '@rmz/contracts';
import { Action, Card, ItemList, Status } from '@rmz/web-ui';
import { useState, type ReactNode } from 'react';
import { Submit, type Listing, type Venue } from './forms';
import { Choice, human, money, Stats, when } from './portal';

export function EventPicker({ events, children, cancel, venues, preferredId }: {
  events: Listing[]; venues?: Venue[]; preferredId?: string;
  children: (event: Listing) => ReactNode;
  cancel?: (input: Input<'cancelCampusEvent'>) => Promise<Output<'cancelCampusEvent'>>;
}) {
  const [selected, select] = useState(preferredId);
  const [confirmation, setConfirmation] = useState<Input<'cancelCampusEvent'>>();
  const event = selected ? events.find(item => item.id === selected) : events[0];
  if (!events.length) return <Status state="empty">No events on this assignment. Ask the event lead to check your access.</Status>;
  const options: [string, string][] = events.map(item => [item.id, item.title]);
  if (!event) options.unshift(['', 'Select an event']);
  const picker = <Choice label="Event" value={event?.id ?? ''} options={options}
    onChange={id => { if (id) select(id); setConfirmation(undefined); }} />;
  if (!event) return <>
    {picker}
    <Status state="empty">The selected event is missing from this page. Refresh events or choose another event.</Status>
  </>;
  const venue = venues?.find(row => row.id === event.venueId);
  const entrances = event.doorIds.map(id => venue?.doors.find(door => door.id === id)?.label ?? id);
  const confirm = confirmation?.id === event.id && confirmation.expectedVersion === event.version;
  return <>
    {picker}
    <div className="partner-line">
      <div><strong>{when(event.startsAt)}</strong><small>{event.capacity} places · {event.pricePaise ? money(event.pricePaise) : 'Free entry'}</small></div>
      {event.state === 'CANCELLED' ? <Status state="denied">Event cancelled. Doors are closed.</Status> :
        cancel && !confirm && <Action tone="secondary" onClick={() => setConfirmation({ id: event.id, expectedVersion: event.version })}>Cancel event</Action>}
    </div>
    <div className="partner-details">
      <strong>{venue?.label ?? event.venueId} · {entrances.join(', ')}</strong>
      <small>Sales · {when(event.salesOpenAt)} to {when(event.salesCloseAt)}</small>
      <small>Admission · {when(event.admissionOpensAt)} to {when(event.admissionClosesAt)}</small>
    </div>
    {confirm && cancel && event.state === 'PUBLISHED' && <Card title={'Cancel ' + event.title + '?'}
      description="This closes every entrance. Review any pending refunds with Finance.">
      <div className="rmz-actions">
        <Action tone="secondary" onClick={() => setConfirmation(undefined)}>Keep event</Action>
        <Submit label="Confirm cancellation" danger run={async () => {
          await cancel(confirmation);
          setConfirmation(undefined);
        }} />
      </div>
    </Card>}
    <div className="partner-stack" key={event.id}>{children(event)}</div>
  </>;
}

export function Roster({ eventId, sales, next, refresh, capacity }: {
  eventId: string; sales: Output<'getOrganiserEventSales'>; next?: ReactNode; refresh?: ReactNode; capacity?: number;
}) {
  if (sales.eventId !== eventId) return <Status state="denied">This roster belongs to a different event. Refresh your assignment.</Status>;
  return <>
    <Stats items={[['Gross sales', money(sales.grossPaise)], ['Bookings', capacity ? sales.bookedCount + ' of ' + capacity : sales.bookedCount]]} />
    <Card title="Booking roster" description={'Updated ' + when(sales.asOf)} actions={refresh}>
      {sales.items.length === 0 && <Status state="empty">No bookings yet. Check again when sales open.</Status>}
      <ItemList>{sales.items.map(item => <div className="partner-line" key={item.registrationId}>
        <div><strong>{item.registrationId} · {human(item.state)}</strong>
          <small>{when(item.bookedAt)} · Funding {human(item.funding).toLowerCase()}</small>
        </div>
        <div className="partner-details">
          <strong>{money(item.pricePaise)}</strong>
          {item.receipt && <>
            <small>Terms v{item.receipt.terms.version} · {item.receipt.terms.partnerShareBps / 100}% partner share</small>
            <small>Online payment {money(item.receipt.cashPaise)} · Refunds {money(item.receipt.refundedCashPaise)}</small>
            <small>Discounts {money(item.receipt.discountPaise)} · Benefits {money(item.receipt.benefitPaise)}</small>
            {item.receipt.payoutId && <small>Payout {item.receipt.payoutId}</small>}
            <div className="partner-caption">Payable {money(item.receipt.partnerPayablePaise)} · {item.receipt.settledAt ?
              'Paid ' + when(item.receipt.settledAt) : item.receipt.dueAt ? 'Due ' + when(item.receipt.dueAt) : 'No due date'}</div>
          </>}
        </div>
      </div>)}</ItemList>
      {next}
    </Card>
  </>;
}
