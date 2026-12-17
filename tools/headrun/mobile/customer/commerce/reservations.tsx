import type { Output } from '@rmz/contracts';
import type { Employee } from '@rmz/employee-journeys';
import { campusTheme, SpecularButton, SpringPressable, type EditorialScene } from '@rmz/mobile-design-system';
import { CalendarDays, CalendarCheck, Check, Dumbbell, LockKeyhole, ShowerHead, ChevronDown, Clock3, DoorOpen, MapPin, Ticket, Users, Wallet } from 'lucide-react-native';
import { useCallback, useContext, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import Svg, { Circle, G, Path, Rect } from 'react-native-svg';
import { Heading, Note, Stack } from '../ui';
import { Payment } from './checkout';
import { Facilities, LockerSize, Rooms } from './facilities';
import { Rating } from './rating';
import { Cancel, Choice, Empty, Entry, Glyph, Hero, Info, Ledger, Link, OpenContext, Reference, Refresh, Segments, Status, Step, styles } from './presentation';
import { Pages, Read, format, price, useAction, useExpired, when, type DetailProps, type PanelProps } from './shared';

type Slot = Output<'getBookingSlot'>;
type CampusEvent = Output<'listCampusEvents'>['items'][number];
type Reservation = Output<'getBooking'>['booking'];
type Registration = Output<'getEventRegistration'>;
type Opportunity = Slot | CampusEvent;
type Kind = Slot['kind'];
const { colors: c, radii, spacing } = campusTheme;
const kinds: Record<Kind, { label: string; scene: EditorialScene }> = {
  COURT: { label: 'Courts', scene: 'badminton' }, MEETING_ROOM: { label: 'Rooms', scene: 'meeting' },
  GYM: { label: 'Gym', scene: 'wellness' }, CLASS: { label: 'Classes', scene: 'wellness' },
  SHARED_SPACE: { label: 'Spaces', scene: 'campus' }, SHOWER: { label: 'Showers', scene: 'wellness' },
  LOCKER: { label: 'Lockers', scene: 'wellness' },
};
const mapped = new Set(['room-a', 'room-b', 'room-c', 'locker-l12', 'locker-l18', 'gym-a', 'studio-a',
  'court-a', 'shared-space-a', 'shower-step-free', 'shower-standard']);
const facilityIcons = { SHOWER: ShowerHead, LOCKER: LockKeyhole, GYM: Dumbbell };
const rate = (item: Opportunity) => item.pricePaise === 0 ? 'Free' : price(item.pricePaise);
const venue = (item: CampusEvent) => format(item.venueId.replaceAll('-', ' '));
const day = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'long', month: 'short', day: 'numeric' });
const clock = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
const duration = (item: Slot) => Math.round((Date.parse(item.endsAt) - Date.parse(item.startsAt)) / 60_000) + ' min';
const range = (item: Slot) => clock.format(new Date(item.startsAt)) + ' – ' + clock.format(new Date(item.endsAt));

export function Bookings({ employee, recordId }: PanelProps) {
  const [id, open] = useState(recordId);
  const [slot, choose] = useState<Slot>();
  const [extras, setExtras] = useState<Slot[]>([]);
  const [origin, setOrigin] = useState<string>();
  const [history, showHistory] = useState(false);
  const [from] = useState(() => new Date().toISOString());
  const slots = useCallback((page: { cursor?: string | undefined }) => employee.bookings.slots({ ...page, from }),
    [employee, from]);
  if (id) return (
    <Details employee={employee} id={id} plan={extras} continueWith={item => {
      setOrigin(id); open(undefined); choose(item);
    }} back={() => {
      setOrigin(undefined); setExtras([]); open(undefined); choose(undefined); showHistory(true);
    }} />
  );
  if (slot) return (
    <Review employee={employee} item={slot} back={() => { choose(undefined); open(origin); }}
      open={(bookingId, plan) => {
        setExtras(plan ?? extras.filter(item => item.slotId !== slot.slotId));
        choose(undefined); setOrigin(undefined); open(bookingId);
      }} />
  );
  if (history) return (
    <Stack>
      <Step title="My bookings" back={() => showHistory(false)} />
      <Pages employee={employee} read={employee.bookings.history}>
        {items => items.length ? (
          <View>
            {items.map(item => (
              <Entry key={item.bookingId} title={item.label}
                {...(item.kind === 'GYM' || item.kind === 'LOCKER' || item.kind === 'SHOWER' ?
                  { icon: facilityIcons[item.kind] } : { scene: kinds[item.kind].scene })}
                detail={format(item.state) + ' · ' + when(item.startsAt, item.endsAt)}
                label={'View booking · ' + item.label + ' · ' + when(item.startsAt)} press={() => open(item.bookingId)} />
            ))}
          </View>
        ) : <Empty icon={CalendarDays} title="No bookings yet" detail="Reserve a space to see it here." />}
      </Pages>
      <SpecularButton label="Find a space" onPress={() => showHistory(false)} />
    </Stack>
  );
  return (
    <Stack>
      <Pages employee={employee} read={slots}>
        {(items, refresh) => !items.length ? (
          <>
            <Empty icon={CalendarDays} title="No times available" detail="Check back for new openings at your campus." />
            <Refresh onPress={refresh} />
          </>
        ) : <Schedule items={items} choose={choose} refresh={refresh} />}
      </Pages>
      <Entry title="My bookings" detail="View or manage a reservation" icon={CalendarCheck} press={() => showHistory(true)} />
    </Stack>
  );
}

function Schedule({ items, choose, refresh }: { items: Slot[]; choose: (item: Slot) => void; refresh: () => void }) {
  const filters = (Object.keys(kinds) as Kind[]).filter(kind => items.some(item => item.kind === kind))
    .map(value => ({ value, label: kinds[value].label }));
  const [kind, select] = useState(filters[0].value);
  const [index, setDate] = useState(0);
  const [picker, toggle] = useState(false);
  const selected = items.filter(item => item.kind === kind);
  const label = (item: Slot) => day.format(new Date(item.startsAt));
  const dates = [...new Set(selected.map(label))];
  const current = selected.filter(item => label(item) === dates[index]);
  return (
    <View style={styles.group}>
      <Segments items={filters} value={kind} change={value => { select(value); setDate(0); toggle(false); }} />
      <SpringPressable style={[styles.row, styles.line]} accessibilityLabel={'Choose date · ' + dates[index]}
        disabled={dates.length === 1} accessibilityState={{ expanded: picker }} onPress={() => toggle(!picker)}>
        <Glyph icon={CalendarDays} />
        <Text style={[styles.flex, styles.label]}>{dates[index]}</Text>
        {dates.length > 1 && <Glyph icon={ChevronDown} />}
      </SpringPressable>
      {picker && <View style={local.dates}>{dates.map((date, i) => (
        <SpecularButton key={date} compact tone={i === index ? 'primary' : 'secondary'} label={date}
          onPress={() => { setDate(i); toggle(false); }} />
      ))}</View>}
      {kind === 'SHOWER' ? <Showers key={dates[index]} items={current} choose={choose} /> : (
        <>
          <View style={local.photo}><SpaceArt item={current[0]} /></View>
          {kind === 'MEETING_ROOM' ? (
            <Rooms key={dates[index]} items={current}>
              {item => <SlotCard key={item.slotId} item={item} choose={choose} />}
            </Rooms>
          ) : current.map(item => <SlotCard key={item.slotId} item={item} choose={choose} />)}
        </>
      )}
      <Refresh onPress={refresh} />
    </View>
  );
}

function SlotCard({ item, choose }: { item: Slot; choose: (item: Slot) => void }) {
  const started = useExpired(item.startsAt);
  const available = item.availability === 'PUBLISHED' && item.remaining > 0 && !started;
  return (
    <Stack>
      <View style={styles.group}>
        <Text style={styles.title}>{item.label}</Text>
        <Note>{duration(item)} · {rate(item)}</Note>
        <LockerSize item={item} />
        <View style={[styles.row, styles.line, local.wrap]}>
          <View style={styles.row}><Glyph icon={Clock3} /><Text style={styles.label}>{range(item)}</Text></View>
          <View style={styles.row}>
            <View style={[local.dot, available && local.available]} />
            <Text style={styles.label}>{available ? item.remaining + ' available' : 'Unavailable'}</Text>
          </View>
        </View>
      </View>
      <SpecularButton label={item.kind === 'CLASS' ? 'Book class' : item.kind === 'MEETING_ROOM' ? 'Reserve room' :
        item.kind === 'LOCKER' ? 'Reserve locker' : 'Review booking'}
        disabled={!available} accessibilityLabel={'Review booking for ' + item.label + ' on ' + when(item.startsAt)}
        onPress={() => choose(item)} />
    </Stack>
  );
}

function Showers({ items, choose }: { items: Slot[]; choose: (item: Slot) => void }) {
  const times = [...new Set(items.map(item => item.startsAt))].sort();
  const [time, setTime] = useState(times[0]);
  const [resource, select] = useState(items[0].resourceId);
  const options = items.filter(item => item.startsAt === time);
  const selected = options.find(item => item.resourceId === resource);
  const started = useExpired(time);
  const available = selected && !started && selected.remaining > 0 && selected.availability === 'PUBLISHED';
  return (
    <Stack>
      <Info icon={ShowerHead}>Book a shower</Info>
      <Heading>{duration(items[0])} slots</Heading>
      <View style={local.dates}>
        {times.map(value => <SpecularButton key={value} compact selected={time === value}
          label={clock.format(new Date(value))} onPress={() => setTime(value)} />)}
      </View>
      <View accessibilityRole="radiogroup" accessibilityLabel="Shower type">
        {options.map(item => <Choice key={item.slotId} label={item.label}
          active={selected === item} select={() => select(item.resourceId)} />)}
      </View>
      {selected && <Ledger title={available ? 'Fee' : 'Unavailable'} value={rate(selected)} />}
      <Note>Your shower, gym and locker reservations are separate.</Note>
      <SpecularButton label={selected ? 'Review ' + range(selected) : 'Choose a shower'} disabled={!available}
        onPress={() => { if (available) choose(selected); }} />
    </Stack>
  );
}

function SpaceArt({ item, wide }: { item: Pick<Slot, 'kind' | 'label'>; wide?: boolean }) {
  if (item.kind === 'SHOWER') return <Info icon={ShowerHead}>Shower reservation</Info>;
  if (item.kind !== 'LOCKER') return <Hero scene={kinds[item.kind].scene} wide={wide} />;
  return (
    <View aria-hidden style={local.court}>
      <Svg width="100%" height="100%" viewBox="0 0 360 150">
        <G stroke={c.mint} strokeWidth={1.5} fill="none" transform="skewY(-4)">
          <Path d="M0 34H360M0 162H360" />
          {Array.from({ length: 8 }, (_, i) => (
            <G key={i} transform={'translate(' + (5 + 44 * i) + ' 40)'}>
              <Rect width={41} height={115} rx={2} fill={i === 4 ? c.lime : c.ink} />
              <Path stroke={i === 4 ? c.ink : c.mint} d="M11 9h19M11 13h19M11 17h19M34 51v14M11 104h19M11 108h19" />
            </G>
          ))}
        </G>
      </Svg>
    </View>
  );
}

function Court() {
  return (
    <View aria-hidden style={local.court}>
      <Svg width="100%" height="100%" viewBox="0 0 360 150">
        <G stroke={c.mint} fill="none" strokeWidth="1.4" strokeLinejoin="round">
          <Path d="M-28 150 111 48H249L388 150M-5 133H365M55 90H305M87 66H273M180 90V150M180 48V66M65 73H295M20 150 120 48M340 150 240 48" />
          <Path d="M65 74V16H295V74M65 45H295M65 24H295M65 31H295M65 38H295" />
          {Array.from({ length: 28 }, (_, i) => <Path key={i} d={'M' + (73 + i * 8) + ' 16v29'} strokeWidth={0.6} />)}
        </G>
        <G fill={c.lime}><Path d="M228 118 237 98Q247 97 251 113L232 121Z" /><Circle cx={228} cy={123} r={4} /></G>
      </Svg>
    </View>
  );
}

function Review({ employee, item, back, open }: {
  employee: Employee; item: Opportunity; back: () => void; open: (id: string, plan?: Slot[]) => void;
}) {
  const action = useAction(employee);
  const [plan, change] = useState<Slot[]>([]);
  const booking = 'slotId' in item;
  const gym = booking && item.kind === 'GYM';
  const ended = useExpired(booking ? item.startsAt : item.salesCloseAt);
  function submit() {
    if (ended) return;
    if (booking) {
      action.run(() => employee.bookings.hold(item.slotId, item.version, 'SELECT_METHOD'),
        result => open(result.bookingId, gym ? plan : undefined));
    } else {
      action.run(() => employee.community.events.register({ eventId: item.id, expectedVersion: item.version }),
        result => open(result.id));
    }
  }
  if (action.denied) return action.notice;
  return (
    <Stack>
      <Step title={booking ? item.label : 'Event details'} back={back} />
      {booking ? (
        <>
          <Note>{format(item.kind)} · {duration(item)}</Note>
          {item.kind === 'COURT' ? <Court /> : <SpaceArt item={item} wide />}
          <Info icon={CalendarDays}>{when(item.startsAt, item.endsAt)}</Info>
          <View>
            <Ledger icon={Users} title="Availability" value={item.remaining + ' open'} />
            <LockerSize item={item} />
            <Ledger icon={Wallet} title="Payment" value={item.pricePaise ? 'Choose after hold' : 'Free session'} />
            <Ledger strong title="Total" value={price(item.pricePaise)} />
          </View>
          {gym && <Facilities employee={employee} session={item} plan={plan} change={change} disabled={action.blocked} />}
        </>
      ) : (
        <>
          <Hero scene="event" />
          <Text style={styles.title}>{item.title}</Text>
          <Info icon={CalendarDays}>{when(item.startsAt, item.endsAt)}</Info>
          <Info icon={MapPin}>{venue(item)}</Info>
          <Info icon={DoorOpen}>Doors open {when(item.admissionOpensAt)}</Info>
          <Ledger icon={Ticket} title="1 ticket" value={rate(item)} />
          <View style={styles.group}>
            <Heading>Cancellation terms</Heading>
            <Note>You can cancel a held or confirmed ticket in My events before admission. Cancelling releases your place.</Note>
            {item.pricePaise > 0 && (
              <Note>An unpaid hold expires at the displayed deadline. Check Payments and refunds for any reversal after cancellation.</Note>
            )}
          </View>
        </>
      )}
      <Note>{item.pricePaise ? (booking ? 'Hold your place, then choose eligible benefits and a payment method. No real charge.' :
        'Hold your ticket, then choose a payment method. No real charge.') :
        'This pilot reservation is free.'}</Note>
      {ended && <Note>This window has closed. Check availability again.</Note>}
      {action.notice}
      <SpecularButton label={booking ? 'Simulate booking' : item.pricePaise ? 'Hold ticket · ' + rate(item) :
        'Simulate registration'} onPress={submit} disabled={ended || action.blocked} />
      <Link label={booking ? 'Back to slots' : 'Back to events'} disabled={action.sending} press={back} />
    </Stack>
  );
}

export function Events({ employee, recordId }: PanelProps) {
  const [id, open] = useState(recordId);
  const [event, choose] = useState<CampusEvent>();
  const [view, setView] = useState<'browse' | 'mine'>('browse');
  const events = employee.community.events;
  if (id) return <Details employee={employee} id={id} event back={() => { open(undefined); choose(undefined); setView('mine'); }} />;
  if (event) return <Review employee={employee} item={event} back={() => choose(undefined)} open={open} />;
  return (
    <Stack>
      <Segments items={[{ label: 'Explore', value: 'browse' }, { label: 'My events', value: 'mine' }]}
        value={view} change={setView} />
      {view === 'browse' ? (
        <Pages key="events" employee={employee} read={events.list}>
          {(items, refresh) => (
            <>
              {!items.length && <Empty icon={CalendarDays} title="No upcoming events" detail="New events will appear here when registration opens." />}
              {items.map((item, index) => <EventCard key={item.id} item={item} choose={choose} featured={!index} />)}
              <Refresh onPress={refresh} />
            </>
          )}
        </Pages>
      ) : (
        <Pages key="tickets" employee={employee} read={events.history}>
          {items => items.length ? (
            <Read employee={employee} read={events.list}>
              {list => (
                <View>{items.map(item => (
                  <Entry key={item.id} icon={Ticket} title={list.items.find(row => row.id === item.eventId)?.title ?? 'Event registration'}
                    detail={format(item.state) + ' · ' + price(item.pricePaise)} label={'View registration · ' + item.id}
                    press={() => open(item.id)} />
                ))}</View>
              )}
            </Read>
          ) : <Empty icon={Ticket} title="No registrations yet" detail="Find your first event in Explore." />}
        </Pages>
      )}
    </Stack>
  );
}

function EventCard({ item, choose, featured }: { item: CampusEvent; choose: (item: CampusEvent) => void; featured: boolean }) {
  const upcoming = !useExpired(item.salesOpenAt);
  const closed = useExpired(item.salesCloseAt);
  const paid = item.pricePaise > 0;
  const label = 'Review registration for ' + item.title;
  if (!featured && !upcoming && !closed && !paid) return <Entry title={item.title} scene="event" label={label}
    detail={when(item.startsAt) + ' · ' + rate(item)} press={() => choose(item)} />;
  return (
    <Stack>
      <View style={styles.group}>
        <Hero scene="event" />
        <Text style={styles.title}>{item.title}</Text>
        <Info icon={CalendarDays}>{when(item.startsAt, item.endsAt)}</Info>
        <Info icon={MapPin}>{venue(item)}</Info>
      </View>
      <Note>{upcoming ? 'Registration opens ' + when(item.salesOpenAt) :
        closed ? 'Registration closed' : 'Register by ' + when(item.salesCloseAt)}</Note>
      <SpecularButton tone="secondary" label={paid ? 'Register · ' + rate(item) : 'Register free'} disabled={upcoming || closed}
        accessibilityLabel={label} onPress={() => choose(item)} />
    </Stack>
  );
}

type Next = { plan?: Slot[]; continueWith?: (slot: Slot) => void };
function Details({ employee, id, back, event, ...next }: DetailProps & Next & { event?: boolean }) {
  const read = useCallback(() => event ? employee.community.events.registration(id) : employee.bookings.booking(id),
    [employee, id, event]);
  return (
    <Stack>
      <Step title={event ? 'My registration' : 'My booking'} back={back} />
      <Read<Registration | Reservation> employee={employee} read={read}>
        {(record, refresh) => <Receipt {...next} employee={employee} record={record} refresh={refresh} />}
      </Read>
      <Link label={event ? 'My events' : 'My bookings'} press={back} />
    </Stack>
  );
}

function Receipt({ employee, record, refresh, plan, continueWith }: Next & {
  employee: Employee; record: Reservation | Registration; refresh: () => void;
}) {
  const action = useAction(employee);
  const open = useContext(OpenContext);
  const [pay, setPay] = useState(false);
  const [previous, showPrevious] = useState(false);
  const booking = 'bookingId' in record;
  const ended = useExpired(record.state === 'HELD' ? (booking ? record.expiresAt : record.holdUntil) :
    booking ? record.startsAt : undefined);
  if (action.denied) return action.notice;
  if (previous && booking && record.owner === 'LEGACY') {
    return <LegacyRecord employee={employee} initial={record} back={refresh} />;
  }
  const editable = !ended && (record.state === 'HELD' || record.state === 'CONFIRMED') &&
    (!booking || record.owner === 'PLATFORM');
  const confirmed = record.state === 'CONFIRMED' && (booking || record.funding === 'CONFIRMED');
  const payable = !ended && record.state === 'HELD' && record.pricePaise > 0 && (booking || record.funding === 'PENDING');
  if (payable && pay) return (
    <Payment employee={employee} sourceType={booking ? 'BOOKING' : 'EVENT'}
      sourceId={booking ? record.bookingId : record.id} grossPaise={record.pricePaise} refresh={refresh} />
  );
  function cancel() {
    const expectedVersion = record.version;
    if (booking) action.run(() => employee.bookings.cancel({ id: record.bookingId, expectedVersion }), refresh);
    else action.run(() => employee.community.events.cancel({ id: record.id, expectedVersion }), refresh);
  }
  return (
    <Stack>
      <Status positive={confirmed}>{booking ? 'Booking' : 'Registration'} · {format(record.state)}</Status>
      {booking ? (
        <>
          <SpaceArt item={record} wide />
          <Text style={styles.title}>{record.label}</Text>
          <Info icon={CalendarDays}>{when(record.startsAt, record.endsAt)}</Info>
          <LockerSize item={record} />
          {confirmed && open && (mapped.has(record.resourceId) ?
            <Link label="Directions to booking" icon={MapPin} press={() => open('directions', record.resourceId)} /> :
            <Note>This venue isn’t on the campus map. Ask reception for directions.</Note>)}
          {record.owner === 'LEGACY' && (
            <>
              <Note>Managed outside this app · Read only</Note>
              <Note>Last verified {when(record.verifiedAt)}. Use the original booking service to make changes.</Note>
              <SpecularButton tone="secondary" label="View in previous booking system" onPress={() => showPrevious(true)} />
              {open && <Link label="Ask for help with this booking" press={() => open('help', 'booking-' + record.bookingId)} />}
            </>
          )}
          {record.owner === 'PLATFORM' && confirmed && !ended && !!plan?.length && continueWith && (
            <Stack>
              <Heading>Finish planning your visit</Heading>
              <Note>Each facility needs its own confirmation. We’ll check availability again when you book.</Note>
              {plan.map(item => (
                <Entry key={item.slotId} title={item.label} detail={when(item.startsAt, item.endsAt) + ' · ' + rate(item)}
                  icon={item.kind === 'LOCKER' ? LockKeyhole : ShowerHead} label={'Review ' + item.label}
                  press={() => continueWith(item)} />
              ))}
            </Stack>
          )}
          {record.state === 'CANCELLED' && (
            <Pages employee={employee} read={employee.bookings.history}>
              {items => <Remaining items={items} cancelled={record.bookingId} />}
            </Pages>
          )}
          {'recovery' in record && <Ledger icon={Wallet} title="Payment adjustment" value={format(record.recovery)} />}
        </>
      ) : (
        <>
          <Read employee={employee} read={employee.community.events.list}>
            {page => {
              const event = page.items.find(item => item.id === record.eventId);
              return event ? (
                <View style={styles.panel}>
                  <Hero scene="event" wide />
                  <Text style={[styles.title, styles.inverse]}>{event.title}</Text>
                  <Info icon={CalendarDays} inverse>{when(event.startsAt, event.endsAt)}</Info>
                  <Info icon={MapPin} inverse>{venue(event)}</Info>
                  {confirmed && (
                    <>
                      <Info icon={Ticket} inverse>1 ticket · {record.pricePaise ? 'Paid ' + price(record.pricePaise) : 'Free'}</Info>
                      <Info icon={Check} inverse>Use your campus pass at the event entrance.</Info>
                      {open && event.venueId === 'courtyard' && (
                        <SpecularButton tone="inverse" label="Directions to event"
                          onPress={() => open('directions', event.venueId)} />
                      )}
                    </>
                  )}
                </View>
              ) : <Note>Event reference {record.eventId}</Note>;
            }}
          </Read>
          {confirmed && open && <SpecularButton label="Show campus pass" onPress={() => open('pass')} />}
          <Ledger icon={Wallet} title="Funding" value={format(record.funding)} />
          {record.state === 'ADMITTED' && <Rating employee={employee} kind="EVENT" evidenceId={record.id} />}
        </>
      )}
      {record.state === 'HELD' && <Note>{ended ? 'Hold window ended. Refresh to check the outcome.' :
        'Held until ' + when(booking ? record.expiresAt : record.holdUntil) + '. Awaiting confirmation.'}</Note>}
      {payable && <SpecularButton label={booking ? "Choose payment and benefits" : "Choose payment method"} disabled={action.blocked} onPress={() => setPay(true)} />}
      {'pricePaise' in record && (
        <>
          <Ledger title={record.state === 'HELD' ? 'Price' : 'Pilot receipt'} value={price(record.pricePaise)} />
          <Note>No real charge.</Note>
          {open && record.pricePaise > 0 && <Link label="Payments and refunds"
            press={() => open('payments', 'obligationId' in record ? 'BOOKING/' + record.obligationId : undefined)} />}
        </>
      )}
      <Reference id={booking ? record.bookingId : record.id} />
      {action.notice}
      {!action.sending && <Refresh onPress={refresh} />}
      {editable && <Cancel kind={booking ? 'booking' : 'registration'} onPress={cancel} disabled={action.blocked} />}
    </Stack>
  );
}

// The pilot represents the previous system through a scoped, read-only
// import. Never treat a booking reference or a publisher-provided URL as authority.
function LegacyRecord({ employee, initial, back }: {
  employee: Employee; initial: Extract<Reservation, { owner: 'LEGACY' }>; back: () => void;
}) {
  const open = useContext(OpenContext);
  const read = useCallback(async () => {
    const latest = await employee.bookings.booking(initial.bookingId);
    if (latest.owner !== 'LEGACY' || latest.slotId !== initial.slotId || latest.resourceId !== initial.resourceId ||
        latest.kind !== initial.kind || latest.version < initial.version ||
        Date.parse(latest.verifiedAt) < Date.parse(initial.verifiedAt)) return null;
    if (latest.version === initial.version && (latest.state !== initial.state || latest.label !== initial.label ||
        latest.startsAt !== initial.startsAt || latest.endsAt !== initial.endsAt)) return null;
    return latest;
  }, [employee, initial]);
  return (
    <Stack>
      <Step title="Previous booking system" back={back} />
      <Read employee={employee} read={read}>
        {(record, refresh) => record ? (
          <Stack>
            <View style={styles.panel}>
              <Info icon={CalendarDays} inverse>Read-only pilot record</Info>
              <Text style={[styles.title, styles.inverse]}>{record.label}</Text>
              <Info icon={Clock3} inverse>{when(record.startsAt, record.endsAt)}</Info>
            </View>
            <Status positive={record.state === 'CONFIRMED'}>{format(record.state)}</Status>
            <View style={styles.group}>
              <Note>Original reference</Note>
              <Text selectable style={styles.label}>{record.bookingId}</Text>
              <Ledger title="Verified" value={when(record.verifiedAt)} />
            </View>
            <Note>This copy comes from the previous system. Only that service can change or cancel the booking.</Note>
            {open && (
              <SpecularButton label="Ask for help with this booking" onPress={() => open('help', 'booking-' + record.bookingId)} />
            )}
            <Refresh onPress={refresh} />
          </Stack>
        ) : <Note>The original booking could not be verified. Return to your booking to check the latest details.</Note>}
      </Read>
      <Link label="Back to booking details" press={back} />
    </Stack>
  );
}

// A cancellation receipt speaks only for its own booking. Re-read the
// employee history before naming any other reservation as still confirmed.
function Remaining({ items, cancelled }: { items: Reservation[]; cancelled: string }) {
  const [now] = useState(Date.now);
  const confirmed = items.filter(item => item.bookingId !== cancelled && item.state === 'CONFIRMED' &&
    Date.parse(item.endsAt) > now).sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  const elapsed = useExpired(confirmed.map(item => item.endsAt).sort((a, b) => Date.parse(a) - Date.parse(b))[0]);
  if (!confirmed.length) return null;
  if (elapsed) return <Note>Refresh to check your other reservations.</Note>;
  return (
    <View style={styles.group}>
      <Heading>Still confirmed</Heading>
      {confirmed.map(item => (
        <View key={item.bookingId} style={[styles.row, styles.line]}>
          <Glyph icon={item.kind === 'GYM' || item.kind === 'LOCKER' || item.kind === 'SHOWER' ?
            facilityIcons[item.kind] : CalendarCheck} />
          <View style={styles.flex}>
            <Text style={styles.label}>{item.label}</Text>
            <Note>{when(item.startsAt, item.endsAt)}</Note>
          </View>
        </View>
      ))}
    </View>
  );
}

const local = StyleSheet.create({
  photo: { marginVertical: spacing.sm },
  court: { backgroundColor: c.ink, borderRadius: radii.card, overflow: 'hidden', aspectRatio: 2.4, width: '100%' },
  dates: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  dot: { width: 12, height: 12, borderRadius: radii.pill, backgroundColor: c.muted },
  available: { backgroundColor: c.lime, borderColor: c.success, borderWidth: 1 },
  wrap: { flexWrap: 'wrap', justifyContent: 'space-between' },
});
