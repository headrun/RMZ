'use client';

import { ApiError } from '@rmz/api-clients';
import type { Input, Output } from '@rmz/contracts';
import { Action, Card, CardGrid, Field, Status } from '@rmz/web-ui';
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { asUtc, Choice, money, when } from './portal';

export function Submit({ label, run, danger = false, onPending }: {
  label: string; run: () => Promise<void>; danger?: boolean; onPending?: (pending: boolean) => void;
}) {
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function execute() {
    if (inFlight.current) return;
    inFlight.current = true;
    onPending?.(true);
    setPending(true);
    setError('');
    try {
      await run();
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message + ' Reference ' + reason.correlationId :
        'Unable to confirm this action. Check its status with the campus team before trying again.');
    } finally {
      inFlight.current = false;
      onPending?.(false);
      setPending(false);
    }
  }
  return <>
    <Action tone={danger ? 'danger' : 'primary'} busy={pending} onClick={execute}>{label}</Action>
    {error && <Status state="error">{error}</Status>}
  </>;
}

type Timing = Pick<Input<'schedulePublication'>, 'startsAt' | 'endsAt'>;
type Publication = Output<'schedulePublication'>;
type Draft = { title: string; terms: string; timing: Timing };

export function Offers({ outlet, publish, withdraw, sample = false }: {
  outlet: string; sample?: boolean;
  publish: (input: Input<'createPublication'>, timing: Timing) => Promise<Publication>;
  withdraw?: (input: Input<'withdrawPublication'>) => Promise<Output<'withdrawPublication'>>;
}) {
  const [draft, setDraft] = useState<Draft>();
  const [publication, setPublication] = useState<Publication | Output<'withdrawPublication'>>();
  const [error, setError] = useState('');
  const previewButton = useRef<HTMLButtonElement>(null);
  const focusPreview = useCallback((node: HTMLDivElement | null) => { node?.focus(); }, []);
  const [publishing, setPublishing] = useState(false);
  const [publicationKey, setPublicationKey] = useState('');
  return <CardGrid>
    <Card title="Schedule an offer" description="Choose a window in India Standard Time. Customers see the offer only during that window.">
      <form className="partner-form" onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const text = (field: string) => String(data.get(field)).trim();
        const timing = { startsAt: asUtc(text('start')), endsAt: asUtc(text('end')) };
        if (!text('title') || !text('terms') || timing.endsAt <= timing.startsAt) {
          setError('Enter the offer and terms, then choose an end after the start.');
          return;
        }
        setError('');
        setPublicationKey(crypto.randomUUID());
        setDraft({ title: text('title'), terms: text('terms'), timing });
      }}>
        <fieldset className="partner-form" disabled={!!draft}>
          <Field label="Offer title" name="title" required maxLength={140} defaultValue={sample ? '20% off the lunch bowl' : ''} />
          <Field label="Offer terms" name="terms" required maxLength={4000} defaultValue={sample ? 'One bowl per order, while stocks last.' : ''} />
          <CardGrid>
            <Field label="Starts" type="datetime-local" name="start" required defaultValue={sample ? '2027-01-15T12:00' : ''} />
            <Field label="Ends" type="datetime-local" name="end" required defaultValue={sample ? '2027-01-15T15:00' : ''} />
          </CardGrid>
          <Action type="submit" ref={previewButton}>Preview offer</Action>
        </fieldset>
        {error && <Status state="error">{error}</Status>}
      </form>
    </Card>
    <Card title="Customer preview">
      {!draft ? <p>Preview the wording and dates before scheduling.</p> : <>
        <div className="partner-ticket partner-review" ref={focusPreview} tabIndex={-1}>
          <h3>{draft.title}</h3><p>{draft.terms}</p>
          <small>{when(draft.timing.startsAt)} to {when(draft.timing.endsAt)}</small>
        </div>
        {!publication ? <>
          <Submit label="Schedule offer" onPending={setPublishing} run={async () => setPublication(await publish({
            publicationKey, draft: { title: draft.title, content: {
              kind: 'OFFER', sponsor: { kind: 'OUTLET', outletId: outlet }, terms: draft.terms,
            } },
          }, draft.timing))} />
          <Action tone="secondary" disabled={publishing} onClick={() => {
            setDraft(undefined);
            requestAnimationFrame(() => previewButton.current?.focus());
          }}>Edit offer</Action>
        </> : <>
          <Status state="success">{publication.state === 'WITHDRAWN' ? 'Offer withdrawn.' :
            publication.state === 'SCHEDULED' ? 'Offer scheduled.' : 'Offer is live.'}</Status>
          {withdraw && publication.state !== 'WITHDRAWN' && <Submit danger label="Withdraw offer" run={async () =>
            setPublication(await withdraw({ id: publication.id, expectedVersion: publication.version }))} />}
          {publication.state === 'WITHDRAWN' && <Action tone="secondary" onClick={() => {
            setPublication(undefined);
            setDraft(undefined);
          }}>Start another offer</Action>}
        </>}
      </>}
    </Card>
  </CardGrid>;
}

export type Venue = { id: string; label: string; maxCapacity?: number; doors: { id: string; label: string }[] };
export type Listing = Output<'listCampusEvents'>['items'][number];

export function NewEvent({ venues, publish, freeEventsOnly = false, ticketPricePaise, sample = false }: {
  venues: Venue[]; publish: (input: Input<'createCampusEvent'>) => Promise<Listing>;
  freeEventsOnly?: boolean; ticketPricePaise?: number; sample?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const approved = venues.filter(item => item.doors.length > 0);
  const [venueId, setVenue] = useState(approved[0]?.id);
  const venue = venues.find(item => item.id === venueId);
  const [created, setCreated] = useState('');
  const [pending, setPending] = useState(false);
  const [paid, setPaid] = useState(false);
  const [error, setError] = useState('');
  const running = useRef(false);
  const create = useRef<HTMLButtonElement>(null);
  const title = useRef<HTMLInputElement>(null);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (open) title.current?.focus();
    else if (wasOpen.current) create.current?.focus();
    wasOpen.current = open;
  }, [open]);
  if (!venue?.doors.length) return <Status state="denied">Request an approved venue and doors from the campus team.</Status>;
  if (!open) return <div className="partner-stack">
    {created && <Status state="success">{created} published.</Status>}
    <Action ref={create} onClick={() => { setCreated(''); setPaid(false); setOpen(true); }}>Create event</Action>
  </div>;
  return <Card title="Create event" description={freeEventsOnly ?
    'All times are IST. This assignment allows free events only.' : ticketPricePaise ?
      'All times are IST. Paid tickets use test credits. No money changes hands.' : 'All times are IST. Enter zero for a free event.'}>
    <form className="partner-form" onSubmit={async event => {
      event.preventDefault();
      if (running.current) return;
      const data = new FormData(event.currentTarget);
      const field = (key: string) => String(data.get(key)).trim();
      const time = (key: string) => asUtc(field(key));
      const salesOpenAt = time('salesOpenAt');
      const salesCloseAt = time('salesCloseAt');
      const startsAt = time('startsAt');
      const endsAt = time('endsAt');
      const admissionOpensAt = time('admissionOpensAt');
      const admissionClosesAt = time('admissionClosesAt');
      const capacity = Number(field('capacity'));
      if (venue.maxCapacity !== undefined && capacity > venue.maxCapacity) {
        setError('This venue allows up to ' + venue.maxCapacity + ' people.');
        return;
      }
      const chosen = data.getAll('door');
      const doorIds = venue.doors.filter(door => chosen.includes(door.id)).map(door => door.id);
      if (!doorIds.length || doorIds.length !== chosen.length) {
        setError('Choose at least one approved entrance.');
        return;
      }
      if (salesCloseAt > admissionClosesAt || admissionClosesAt > endsAt) {
        setError('Close sales by the time doors close, and close doors by the event end.');
        return;
      }
      if (!field('title') || salesOpenAt >= salesCloseAt || startsAt >= endsAt || admissionOpensAt >= admissionClosesAt) {
        setError('Enter a title and check that each time window closes after it opens.');
        return;
      }
      running.current = true;
      setPending(true);
      setError('');
      try {
        const result = await publish({ eventRef: crypto.randomUUID(), title: field('title'),
          venueId: venue.id, doorIds,
          capacity, pricePaise: freeEventsOnly ? 0 : ticketPricePaise ? (paid ? ticketPricePaise : 0) : Math.round(Number(field('price')) * 100),
          startsAt, endsAt, salesOpenAt, salesCloseAt, admissionOpensAt, admissionClosesAt });
        setCreated(result.title);
        setOpen(false);
      } catch (reason) {
        setError(reason instanceof ApiError ? reason.message + ' Reference ' + reason.correlationId :
          'Publication could not be confirmed. Check with the campus team.');
      } finally {
        running.current = false;
        setPending(false);
      }
    }}>
      <fieldset className="partner-form" disabled={pending}>
        <CardGrid>
          <Field ref={title} name="title" required label="Event name" maxLength={160} defaultValue={sample ? 'A morning of ceramics' : ''} />
          <Choice label="Approved venue" value={venue.id} onChange={setVenue} options={approved.map(item => [item.id, item.label])} />
          <Field name="capacity" required type="number" min="1" max={venue.maxCapacity ?? 2147483647} step="1"
            label="Capacity" hint={venue.maxCapacity && 'Up to ' + venue.maxCapacity + ' people'} defaultValue={sample ? 40 : undefined} />
          {!freeEventsOnly && (ticketPricePaise
            ? <Choice label="Ticket price" value={paid ? 'paid' : 'free'} onChange={value => setPaid(value === 'paid')}
                options={[[ 'free', 'Free entry' ], [ 'paid', money(ticketPricePaise) + ' · Test credits' ]]} />
            : <Field name="price" required type="number" min="0" step="0.01" label="Ticket price (₹)" defaultValue={sample ? 0 : undefined} />)}
        </CardGrid>
        <fieldset key={venue.id}>
          <legend>Approved entrances</legend>
          {venue.doors.map(door => <label key={door.id} className="partner-door">
            <input type="checkbox" name="door" value={door.id} defaultChecked /> {door.label}
          </label>)}
        </fieldset>
        <CardGrid>
          {[
            ['salesOpenAt', 'Sales open', '2027-02-01T10:00'], ['salesCloseAt', 'Sales close', '2027-02-05T09:00'],
            ['admissionOpensAt', 'Doors open', '2027-02-05T09:30'], ['admissionClosesAt', 'Doors close', '2027-02-05T10:30'],
            ['startsAt', 'Event starts', '2027-02-05T10:00'], ['endsAt', 'Event ends', '2027-02-05T12:00'],
          ].map(([name, label, value]) => <Field key={name} label={label} name={name} required type="datetime-local" defaultValue={sample ? value : ''} />)}
        </CardGrid>
        <div className="rmz-actions">
          <Action type="submit" busy={pending}>Publish event</Action>
          <Action tone="secondary" onClick={() => { setOpen(false); setError(''); }}>Discard</Action>
        </div>
      </fieldset>
      {error && <Status state="error">{error}</Status>}
    </form>
  </Card>;
}

export function Admission({ listing, door, read, accessibleRead, validate, alternative }: {
  listing: Listing; door: Venue['doors'][number]; read?: () => Promise<string>; accessibleRead?: () => Promise<string>; alternative?: ReactNode;
  validate: (input: Input<'validateEventTicket'>) => Promise<Output<'validateEventTicket'>>;
}) {
  const [decision, setDecision] = useState<'ADMITTED' | 'DUPLICATE' | 'UNKNOWN' | 'UNREADABLE'>();
  const [mode, setMode] = useState('default');
  const [busy, setBusy] = useState(false);
  const current = useRef(false);
  useLayoutEffect(() => {
    current.current = true;
    return () => { current.current = false; };
  }, []);
  const reader = mode === 'alternative' ? accessibleRead : read;
  if (listing.state !== 'PUBLISHED' || !listing.doorIds.includes(door.id)) {
    return <Status state="denied">This door is unavailable for the selected event. Contact the event lead.</Status>;
  }
  return <Card title={listing.title} description={door.label + ' · ' + when(listing.startsAt)}>
    {alternative}
    {accessibleRead && <fieldset disabled={busy}>
      <Choice label="Pass reader" value={mode} onChange={value => { setMode(value); setDecision(undefined); }}
        options={[[ 'default', 'Assigned reader' ], [ 'alternative', 'Accessible reader' ]]} />
    </fieldset>}
    {reader ? <Submit label="Read campus pass" onPending={setBusy} run={async () => {
      setDecision(undefined);
      let presentationRef: string;
      try {
        presentationRef = await reader();
      } catch {
        if (current.current) setDecision('UNREADABLE');
        return;
      }
      if (!current.current) return;
      const result = await validate({ presentationRef, doorId: door.id, eventId: listing.id, expectedVersion: listing.version });
      setDecision(result.eventId === listing.id ? result.decision : 'UNKNOWN');
    }} /> : <Status state="offline">Reader unavailable. Ask the event lead for an authorised staffed reader.</Status>}
    {decision && <Status state={decision === 'ADMITTED' ? 'success' : 'denied'}>
      {decision === 'UNREADABLE' ? 'No pass submitted. Do not admit. Read a fresh campus pass or ask the event lead.' :
        decision === 'ADMITTED' ? 'Admitted. One entry confirmed.' : decision === 'DUPLICATE' ?
        'Duplicate. This pass has already been admitted.' : 'Unresolved. Do not admit. Ask the event lead to check this pass.'}
    </Status>}
  </Card>;
}
