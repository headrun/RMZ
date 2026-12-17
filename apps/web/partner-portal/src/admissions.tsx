'use client';

import { useListCampusEvents, useValidateEventTicket } from '@rmz/query-hooks';
import { Status } from '@rmz/web-ui';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Binding, Run } from './connected';
import { Admission, Submit, type Listing } from './forms';
import { ReadState, usePages } from './pagination';
import { Choice, when } from './portal';

type Scanner = NonNullable<Binding['scanner']>;
type DoorProps = { partner: Binding; scanner: Scanner; run: Run; clear: () => void };

function assigned(event: Listing, scanner: Scanner) {
  return event.venueId === scanner.venueId && event.doorIds.includes(scanner.door.id);
}

// A restarted session knows only the operation ID. Check the historical result
// against the current organiser's own event list and the host-assigned door.
export async function matchesDoor(partner: Binding, eventId: string) {
  const { scanner } = partner;
  if (!scanner || !partner.can('listCampusEvents')) return false;
  const visited = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await partner.session.read('listCampusEvents', { cursor });
    const event = page.items.find(candidate => candidate.id === eventId);
    if (event) return assigned(event, scanner);
    cursor = page.nextCursor;
    if (!cursor || visited.has(cursor)) return false;
    visited.add(cursor);
  } while (partner.active());
  return false;
}

function open(event: Listing, now: number) {
  return event.state === 'PUBLISHED' && Date.parse(event.admissionOpensAt) <= now && now < Date.parse(event.admissionClosesAt);
}

function EntryReader({ event, scanner, clear, run }: DoorProps & { event: Listing }) {
  const validate = useValidateEventTicket();
  const current = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => {
    const scope = new AbortController();
    current.current = scope;
    return () => scope.abort();
  }, []);
  return <Admission listing={event} door={scanner.door}
    alternative={<p className="partner-caption">Choose one image of the attendee’s current campus QR. The image stays
      on this device. A confirmed booking and a valid pass are both required.</p>}
    read={async () => {
      clear();
      const signal = current.current!.signal;
      signal.throwIfAborted();
      const ref = await scanner.read(signal);
      signal.throwIfAborted();
      if (!open(event, Date.now())) throw new Error();
      return ref;
    }}
    validate={input => run('validateEventTicket', input, validate.mutateAsync, result => result.eventId === event.id)} />;
}

function SelectEvent({ events, ...props }: DoorProps & { events: Listing[] }) {
  const [now, tick] = useState(() => Date.now());
  const [id, choose] = useState(() => (events.find(event => open(event, now)) ?? events[0])?.id);
  const current = events.find(event => event.id === id);
  const deadline = current && current.state === 'PUBLISHED' ?
    [current.admissionOpensAt, current.admissionClosesAt].map(Date.parse).find(at => at > now) : undefined;
  useEffect(() => {
    if (deadline === undefined) return;
    const timeout = window.setTimeout(() => tick(Date.now()), Math.min(60_000, Math.max(0, deadline - Date.now())));
    return () => window.clearTimeout(timeout);
  }, [deadline, now]);
  if (!events.length) return <Status state="empty">No events for this entrance on this page.</Status>;
  const options: [string, string][] = events.map(event => [event.id, event.title + ' · ' + when(event.startsAt)]);
  if (!current) options.unshift(['', 'Choose another event']);
  return <>
    <Choice label="Event at this entrance" value={current?.id ?? ''} options={options}
      onChange={next => { props.clear(); tick(Date.now()); choose(next); }} />
    {current && (open(current, now)
      ? <EntryReader key={current.id + '/' + current.version} event={current} {...props} />
      : <Status state="denied">{current.state === 'CANCELLED' ? 'Event cancelled. Doors are closed.' :
        'Admission is closed. Entry is available from ' + when(current.admissionOpensAt) + ' to ' + when(current.admissionClosesAt) + '.'}</Status>)}
  </>;
}

export function AssignedDoor(props: DoorProps) {
  const pages = usePages('Entrance events');
  const list = useListCampusEvents({ cursor: pages.cursor }, { poll: { kind: 'arrival', terminal: () => false } });
  if (!list.data || list.error) return <ReadState query={list} back={pages.controls()} />;
  return <>
    <div className="partner-line">
      <strong>{props.scanner.door.label}</strong>
      <Submit label="Refresh entrance" run={async () => { await list.refetch(); }} />
    </div>
    <SelectEvent key={pages.cursor ?? ''} events={list.data.items.filter(event => assigned(event, props.scanner))} {...props} />
    {pages.controls(list.data.nextCursor)}
  </>;
}
