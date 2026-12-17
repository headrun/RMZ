import type { Output } from '@rmz/contracts';
import { CampusField, campusTheme, EditorialPhoto, SpecularButton, SpringPressable } from '@rmz/mobile-design-system';
import { QuerySessionProvider, useListShuttleTimetables, type QuerySession } from '@rmz/query-hooks';
import {
  Accessibility, BusFront, CircleDot, Clock3, MapPin, MessageSquare, Send, Ticket, Wrench,
} from 'lucide-react-native';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useCustomerScope } from '../Scope';
import { when } from '../commerce/shared';
import { Rating } from '../commerce/rating';
import { Body, Card, ErrorNote, Field, Heading, Note, Stack } from '../ui';
import { Detail, Link, Options, Page, Picker, Status, Timeline, clock, date, useService, useSubpage, words } from './controls';
import { CampusPlan } from './illustrations';
import { AttachPhoto, Evidence, type Attachment } from './evidence';
import { FoundItems, ItemList } from './items';
import { RepairReader } from './tracking';
import type { OpenDirections } from './visitors';

const { colors, type, radii } = campusTheme;

type Locations = Output<'listWayfindingLocations'>;
type Place = Locations['locations'][number];

function Places({ label, places, value, select }: {
  label: string; places: Place[]; value: string; select: (id: string) => void;
}) {
  return <Picker label={label} icon={label === 'From' ? CircleDot : MapPin}
    placeholder="Choose a location" values={places.map(place => [place.id, place.label] as const)}
    value={value} select={select} />;
}

function floor(id: string) {
  if (id === 'ground') return 'Ground floor';
  if (/^B\d+$/.test(id)) return 'Basement ' + id.slice(1);
  if (/^(floor|level)-/.test(id)) return words(id);
  return 'Floor ' + words(id);
}

function RouteGuide({ route }: { route: Output<'getIndoorRoute'> }) {
  const [index, setIndex] = useState<number>();
  const { steps } = route;
  const last = steps.length - 1;
  const floors = [...new Set(steps.map(step => step.location.floorId))];
  const current = index === undefined ? undefined : steps[index].location.id;
  return (
    <Stack>
      <CampusPlan from={steps[0].location.id} to={steps[last].location.id}
        steps={steps.map(step => step.location.id)} current={current} />
      {index !== undefined && <Note>Follow the steps manually. Your location isn’t tracked.</Note>}
      {floors.length > 1 && (
        <Picker icon={MapPin} label="Go to floor" values={floors.map(id => [id, floor(id)] as const)}
          value={index === undefined ? '' : steps[index].location.floorId} placeholder="All floors"
          select={id => setIndex(steps.findIndex(step => step.location.floorId === id))} />
      )}
      <View style={styles.route} accessibilityLiveRegion="polite">
        {steps.map(({ location, instruction }, i) => {
          if (index !== undefined && i !== index) return null;
          const next = steps[i + 1]?.location;
          const level = floor(location.floorId);
          const change = next && next.floorId !== location.floorId;
          // The service uses an arrival phrase for the last node, even in a preview.
          const text = i === last && instruction === 'You have arrived.' ? 'End of route.' : instruction;
          return (
            <View style={[styles.direction, index === undefined && i > 0 && styles.follow]} key={location.id}>
              {index === undefined && <Text style={styles.number}>{i + 1}</Text>}
              <View style={styles.copy}>
                {index !== undefined && <Text style={styles.progress}>Step {i + 1} of {steps.length}</Text>}
                <Text style={styles.landmark}>{location.label} · {level}{change ? ' → ' + floor(next.floorId) : ''}</Text>
                <Text style={index === undefined ? styles.instruction : styles.guidance}>{text}</Text>
              </View>
            </View>
          );
        })}
      </View>
      {index === undefined ? <SpecularButton label="Start directions" onPress={() => setIndex(0)} /> : (
        <Stack>
          <View style={styles.controls}>
            <SpecularButton label="Previous" compact tone="secondary" style={styles.stepButton}
              disabled={index === 0} onPress={() => setIndex(index - 1)} />
            <SpecularButton label={index === last ? 'End directions' : 'Next'} compact style={styles.stepButton}
              onPress={() => setIndex(index === last ? undefined : index + 1)} />
          </View>
          <Link label="All steps" onPress={() => setIndex(undefined)} />
        </Stack>
      )}
    </Stack>
  );
}

function RoutePlanner({ locations, mapVersion, destination }: Locations & { destination?: string }) {
  const { employee, busy, run } = useService();
  const [from, setFrom] = useState(locations.find(place => place.id === (destination === 'lobby-a' ? 'room-a' : 'lobby-a'))
    ?? locations.find(place => place.id !== destination));
  const [to, setTo] = useState(locations.find(place => place.id === destination && place.id !== from?.id)
    ?? locations.find(place => place.kind === 'ROOM' && place.id !== from?.id)
    ?? locations.find(place => place.id !== from?.id));
  const [mode, setMode] = useState<'stepFree' | 'any'>('stepFree');
  const [route, setRoute] = useState<Output<'getIndoorRoute'>>();
  useSubpage(route && to?.label, () => setRoute(undefined));
  if (destination && !locations.some(place => place.id === destination)) {
    return <Note>This destination is unavailable on the current campus map.</Note>;
  }
  if (!from || !to) return <Note>There are too few mapped locations to plan a route.</Note>;
  if (route) return (
    <Stack>
      <Status>{from.label} → {to.label} · {mode === 'stepFree' ? 'Step-free' : 'Standard'}</Status>
      <RouteGuide route={route} />
      <Link label="Change route" onPress={() => setRoute(undefined)} />
    </Stack>
  );
  return (
    <Stack>
      <View>
        <Places label="From" value={from.id} places={locations} select={id => {
          if (to.id === id) setTo(from);
          setFrom(locations.find(place => place.id === id) ?? from);
        }} />
        <Places label="To" value={to.id} places={locations.filter(place => place.id !== from.id)}
          select={id => setTo(locations.find(place => place.id === id))} />
      </View>
      <CampusPlan from={from.id} to={to.id} />
      <Note>Choose a landmark to start. Your location stays private.</Note>
      <SpringPressable accessibilityRole="switch" accessibilityLabel="Step-free route" disabled={busy}
        accessibilityState={{ checked: mode === 'stepFree' }} style={styles.toggle}
        onPress={() => setMode(mode === 'stepFree' ? 'any' : 'stepFree')}>
        <Accessibility aria-hidden color={colors.ink} size={23} strokeWidth={1.75} />
        <Text style={styles.toggleLabel}>Step-free route</Text>
        <View style={[styles.switchTrack, mode === 'stepFree' && styles.enabled]}><View style={styles.knob} /></View>
      </SpringPressable>
      <SpecularButton label="Get directions" disabled={busy} onPress={() => run(() => employee.workplace.route({
        fromLocationId: from.id, toLocationId: to.id, stepFree: mode === 'stepFree', mapVersion,
      }), setRoute)} />
    </Stack>
  );
}

export function Directions({ recordId }: { recordId?: string }) {
  const { employee } = useService();
  return <Page read={() => employee.workplace.locations()} refreshLabel="Refresh map">
    {map => <RoutePlanner {...map} destination={recordId} />}
  </Page>;
}

function Report({ places, repair, done }: { places: Place[]; repair: boolean; done: () => void }) {
  const { newId } = useCustomerScope();
  const { employee, busy, run, updated } = useService();
  const [kind, setKind] = useState<'LOST' | 'FOUND'>('LOST');
  const [locationId, setPlace] = useState('');
  const [title, setTitle] = useState('');
  const [details, setDetails] = useState('');
  const [attached, attach] = useState<Attachment>();
  const [day, setDay] = useState<'today' | 'yesterday'>('today');
  const [seen, setSeen] = useState('');
  const [now, setNow] = useState(Date.now);
  const today = now + 330 * 60_000;
  const on = new Date(today - (day === 'today' ? 0 : 86_400_000)).toISOString().slice(0, 10);
  const time = seen ? on + 'T' + seen + ':00+05:30' : '';
  const invalidTime = !!seen && (!/^([01]\d|2[0-3]):[0-5]\d$/.test(seen) || Date.parse(time) > now);
  const observed = (kind === 'LOST' ? 'Last seen' : 'Found') + ' · ' + on + (seen ? ' ' + seen + ' IST' : '') + '\n';
  const summary = title.trim();
  const description = details.trim();

  function submit() {
    if (repair) {
      const upload = attached?.kind === 'uploaded' ? attached : undefined;
      run(() => employee.workplace.raise({ requestRef: upload?.requestRef ?? newId(), title: summary,
        details: description, locationId, ...(attached && { photoRef: upload?.reference ?? 'pilot-request-photo' }) }), job => {
        updated('Repair request recorded · ' + words(job.state));
        done();
      });
    } else {
      run(() => employee.workplace.report({ reportRef: newId(), kind, category: summary,
        description: observed + description, locationId, ...(attached && { photoRef: 'pilot-item-photo' }) }), record => {
        updated(words(record.kind) + ' item reported.');
        done();
      });
    }
  }

  if (!places.length) return <Note>No locations are available for this report.</Note>;
  return (
    <Stack>
      {!repair && <Options label="Report type" values={[['LOST', 'I lost'], ['FOUND', 'I found']]}
        value={kind} select={setKind} />}
      <Places label="Location" places={places} value={locationId} select={setPlace} />
      <Field label={repair ? 'What needs fixing?' : 'Item'} value={title} onChangeText={setTitle} maxLength={120}
        editable={!busy} placeholder={repair ? 'Flickering light' : 'Blue backpack'} />
      {!repair && <View>
        <Picker icon={Clock3} label={kind === 'LOST' ? 'Last seen' : 'Found on'} value={day}
          values={[[ 'today', 'Today' ], [ 'yesterday', 'Yesterday' ]]} select={value => { setDay(value); setNow(Date.now()); }} />
        <CampusField label="Time in IST (optional)" placeholder="HH:MM" value={seen} maxLength={5}
          autoComplete="off" editable={!busy} onChangeText={value => { setSeen(value.replace(/[^0-9:]/g, '')); setNow(Date.now()); }}
          error={invalidTime ? 'Enter a past time in 24-hour format.' : ''} />
      </View>}
      <Field label="Details" value={details} onChangeText={setDetails} maxLength={repair ? 1000 : 960} multiline
        editable={!busy} placeholder={repair ? 'Which fitting? When did it start?' : 'Where and when did you see it?'} />
      <Note>Use sample details only. Leave out names and contact information.</Note>
      <AttachPhoto repair={repair} attached={attached} change={attach} />
      <SpecularButton label={repair ? 'Submit repair request' : 'Submit item report'} onPress={submit}
        disabled={busy || !locationId || !summary || !description || invalidTime} />
    </Stack>
  );
}

function RepairList({ recordId, open }: ServiceProps) {
  const { employee, onPage } = useService();
  const [selected, setSelected] = useState(recordId ?? '');
  useSubpage(selected ? 'Request progress' : undefined, () => setSelected(''));
  if (selected) return (
    <Stack>
      {!onPage && <Link label="All repairs" onPress={() => setSelected('')} />}
      <RepairReader key={selected} id={selected}>
        {job => (
          <Stack>
            <View>
              <Heading>{job.title}</Heading>
              <Note>{words(job.locationId)} · {words(job.priority)} priority</Note>
            </View>
            <Body>{job.details}</Body>
            <Evidence reference={job.photoRef} requestId={job.id} purpose="request" />
            <Text style={styles.result}>{words(job.state)}</Text>
            <Timeline items={[
              { label: 'Reported', detail: 'Request ' + job.id.slice(-8) },
              ...(job.assigneeId ? [{ label: 'Facilities assigned' }] : []),
              ...(job.progress ? [{ label: 'Work in progress', detail: job.progress }] : []),
              ...(job.resolution ? [{ label: 'Resolved', detail: job.resolution }] :
                [{ label: job.overdue ? 'Overdue' : 'Due', detail: when(job.dueAt), pending: true }]),
            ]} />
            <Note>Updated {when(job.updatedAt)}</Note>
            {job.state === 'CLOSED' && <>
              <Evidence reference={job.repairPhotoRef} requestId={job.id} purpose="repair" />
              <Rating employee={employee} kind="SERVICE" evidenceId={job.id} />
            </>}
            {open && <Link label="Still need help?" onPress={() => open('help', 'repair-' + job.id)} />}
          </Stack>
        )}
      </RepairReader>
    </Stack>
  );
  return (
    <Page read={cursor => employee.workplace.requests({ cursor, openOnly: false })} next={page => page.nextCursor}
      refreshLabel="Refresh repairs">
      {({ requests }) => requests.length ? (
        <View>{requests.map(job => (
          <Detail key={job.id} icon={Wrench} label={words(job.state) + (job.overdue ? ' · Overdue' : '') + ' · ' + when(job.updatedAt)}
            value={job.title} name={'View progress for ' + job.title} onPress={() => setSelected(job.id)} />
        ))}</View>
      ) : <Note>No repair requests yet.</Note>}
    </Page>
  );
}

type ServiceProps = { recordId?: string; open?: OpenDirections };

function Reports({ repair, open, recordId }: ServiceProps & { repair: boolean }) {
  const { employee } = useService();
  const [tab, select] = useState<'form' | 'list' | 'found'>(recordId ? 'list' : 'form');
  const [focus, setFocus] = useState(recordId);
  return (
    <Stack>
      <Options values={repair ? [['form', 'New request'], ['list', 'My repairs']] :
        [['form', 'Report an item'], ['list', 'Reports & claims'], ['found', 'Found items']]}
        value={tab} select={next => { setFocus(undefined); select(next); }} />
      {tab === 'form' ? <Page read={() => employee.workplace.locations()} refreshLabel="Refresh locations">
        {map => <Report places={map.locations} repair={repair} done={() => select('list')} />}
      </Page> : repair ? <RepairList recordId={focus} open={open} /> :
        tab === 'found' ? <FoundItems open={open} done={() => select('list')} /> : <ItemList />}
    </Stack>
  );
}

export function Repairs(props: ServiceProps) {
  return <Reports repair {...props} />;
}

export function Lost(props: ServiceProps) {
  return <Reports repair={false} {...props} />;
}

function NewCase({ opened, context }: { opened: (id: string) => void; context?: string }) {
  const { newId } = useCustomerScope();
  const { employee, busy, run, updated } = useService();
  const [channel, setChannel] = useState<'CHAT' | 'TICKET'>('TICKET');
  const [subject, setSubject] = useState(context ?? '');
  const [body, setBody] = useState('');
  return (
    <Stack>
      <Options label="Contact the lobby" values={[['TICKET', 'Ticket', Ticket], ['CHAT', 'Chat', MessageSquare]]}
        value={channel} select={setChannel} />
      <Field label="Subject" value={subject} onChangeText={setSubject} placeholder="Opening hours" maxLength={120}
        editable={!busy} />
      <Field label="Message" value={body} onChangeText={setBody} placeholder="When does the café open?"
        multiline maxLength={1000} editable={!busy} />
      <Note>Use sample details only. The pilot help desk is for testing.</Note>
      <SpecularButton label={channel === 'CHAT' ? 'Start chat' : 'Open ticket'} disabled={busy || !subject.trim() || !body.trim()}
        onPress={() => run(() => employee.workplace.open({
          caseRef: newId(), channel, subject: subject.trim(), body: body.trim(),
        }), thread => {
          updated(words(thread.helpCase.channel) + ' opened.');
          opened(thread.helpCase.id);
        })} />
    </Stack>
  );
}

function Thread({ id }: { id: string }) {
  const { newId } = useCustomerScope();
  const { employee, busy, run, updated } = useService();
  const [reply, setReply] = useState('');
  return (
    <Page read={() => employee.workplace.history(id)} refreshLabel="Refresh conversation">
      {({ helpCase, messages }) => (
        <Stack>
          <Heading>{helpCase.subject}</Heading>
          <Status>{words(helpCase.channel)} · {words(helpCase.state)}</Status>
          {messages.map(message => (
            <View key={message.id} style={[styles.chat, message.sender === 'LOBBY' ? styles.incoming : styles.outgoing]}>
              <Text style={[styles.sender, message.sender !== 'LOBBY' && styles.onDark]}>
                {message.sender === 'LOBBY' ? 'Lobby desk' : 'You'} · {when(message.sentAt)}
              </Text>
              <Text style={[styles.message, message.sender !== 'LOBBY' && styles.onDark]}>{message.body}</Text>
            </View>
          ))}
          {helpCase.state === 'OPEN' && (
            <Card>
              <Field label="Reply" value={reply} onChangeText={setReply} maxLength={1000} editable={!busy} multiline />
              <SpecularButton label="Send reply" icon={<Send size={20} color={colors.onInk} strokeWidth={1.75} />} disabled={busy || !reply.trim()} onPress={() =>
                run(() => employee.workplace.reply({ id, expectedVersion: helpCase.version,
                  messageRef: newId(), body: reply.trim() }), () => {
                  setReply('');
                  updated('Reply recorded.');
                })} />
            </Card>
          )}
        </Stack>
      )}
    </Page>
  );
}

export function Help({ recordId }: ServiceProps) {
  const { employee, busy } = useService();
  const linked = recordId?.match(/^(booking|repair|parcel|valet)-([a-zA-Z0-9_-]{1,100})$/);
  const context = linked ? words(linked[1]) + ' help · ' + linked[2] : undefined;
  const [view, setView] = useState<'new' | 'list' | 'thread'>(recordId && !context ? 'thread' : 'new');
  const [id, setId] = useState(recordId ?? '');
  useSubpage(view === 'thread' ? 'Conversation' : undefined, () => setView('list'));
  function open(selected: string) {
    setId(selected);
    setView('thread');
  }
  return (
    <Stack>
      <Options values={[['new', 'New conversation'], ['list', 'My conversations']]}
        value={view === 'new' ? 'new' : 'list'} select={setView} />
      {view === 'new' ? <NewCase opened={open} context={context} /> : view === 'thread' ? <Thread id={id} /> : (
        <Page read={cursor => employee.workplace.cases({ cursor })} next={page => page.nextCursor}
          refreshLabel="Refresh conversations">
          {({ cases }) => cases.length ? cases.map(row => (
            <Card key={row.id}>
              <Status>{words(row.channel)} · {words(row.state)}</Status>
              <Heading>{row.subject}</Heading>
              <Note>Updated {when(row.updatedAt)}</Note>
              <SpecularButton label="Read conversation" accessibilityLabel={'Read conversation about ' + row.subject}
                compact tone="secondary" disabled={busy} onPress={() => open(row.id)} />
            </Card>
          )) : <Note>No conversations yet.</Note>}
        </Page>
      )}
    </Stack>
  );
}

function stopName(id: string) {
  return id === 'stop-a' ? 'Tower A' : id === 'stop-b' ? 'North Gate' : words(id);
}

type Timetable = Output<'listShuttleTimetables'>['timetables'][number];

function Upcoming({ timetables, open }: { timetables: Timetable[]; open?: OpenDirections }) {
  const [now, tick] = useState(Date.now);
  const [limit, show] = useState(5);
  const [route, setRoute] = useState('');
  const trips = timetables.filter(line => !route || line.id === route).flatMap(line => line.runs.map(run => ({
    line, run, time: Date.parse(run.stops[0].departureAt),
  }))).filter(trip => trip.time > now).sort((a, b) => a.time - b.time);
  const first = trips[0]?.time;
  useEffect(() => {
    if (first === undefined) return;
    const timer = setTimeout(() => tick(Date.now()), Math.min(86_400_000, Math.max(0, first - Date.now())));
    return () => clearTimeout(timer);
  }, [first, now]);

  const routes = timetables.length > 1 && <Picker icon={BusFront} label="Shuttle route" value={route}
    values={[[ '', 'All routes' ], ...timetables.map(line => [line.id, line.lineName] as const)]}
    select={id => { setRoute(id); show(5); }} />;
  if (!trips.length) return (
    <Stack>
      {routes}
      <Card>
        <Heading>No upcoming departures</Heading>
        <Body>{timetables.length ? 'This timetable has ended. Check again when the next schedule is published.' :
          'The campus team hasn’t published a shuttle timetable yet.'}</Body>
      </Card>
    </Stack>
  );
  const next = trips[0];
  const start = next.run.stops[0];
  return (
    <Stack>
      {routes}
      <Detail icon={BusFront} label="Route" value={next.line.lineName} />
      <View style={styles.departure}>
        <View style={styles.departureTime}>
          <Text style={styles.time}>{clock(start.departureAt)}</Text>
          <Note>Next departure</Note>
          <Note>{date(start.departureAt)} · IST</Note>
        </View>
        <View style={styles.copy}>
          <Note>Board at</Note>
          <Heading>{stopName(start.locationId)}</Heading>
          {next.run.stops.slice(1).map((stop, i) => (
            <Note key={i}>{stopName(stop.locationId)} · {clock(stop.departureAt)}</Note>
          ))}
        </View>
      </View>
      {open && ['stop-a', 'stop-b'].includes(start.locationId) &&
        <SpecularButton label="Walk to stop" onPress={() => open('directions', start.locationId)} />}
      {trips.length > 1 && (
        <View>
          <Heading>Later departures</Heading>
          {trips.slice(1, limit).map(({ line, run }) => (
            <View style={styles.run} key={line.id + '/' + run.runId}>
              <View>
                <Status>{clock(run.stops[0].departureAt)}</Status>
                <Note>{date(run.stops[0].departureAt)}</Note>
              </View>
              <View style={styles.copy}>
                <Body>{line.lineName}</Body>
                {run.stops.slice(1).map((stop, i) => <Note key={i}>{stopName(stop.locationId)} · {clock(stop.departureAt)}</Note>)}
              </View>
            </View>
          ))}
        </View>
      )}
      {limit < trips.length && <Link label="More departures" onPress={() => show(limit + 4)} />}
    </Stack>
  );
}

// The campus observer watches the catalogue revision. The existing page still
// uses the employee controller to check campus scope, row IDs and version floors.
export function ShuttleUpdates({ session, active, children }: {
  session: QuerySession; active: boolean; children: ReactNode;
}) {
  if (!active) return null;
  return <QuerySessionProvider session={session}><TimetableRevision>{children}</TimetableRevision></QuerySessionProvider>;
}

function TimetableRevision({ children }: { children: ReactNode }) {
  const current = useListShuttleTimetables({}, { poll: { kind: 'arrival', terminal: () => false } });
  if (current.isError) return <Card>
    <ErrorNote error={current.error} />
    <SpecularButton compact tone="secondary" label="Refresh timetable" disabled={current.isFetching}
      onPress={() => { void current.refetch().catch(() => {}); }} />
  </Card>;
  const page = current.isFetchedAfterMount && current.data;
  if (!page) return <View accessibilityLiveRegion="polite"><Note>Loading…</Note></View>;
  // A cursor is bound to the whole catalogue generation. When it changes,
  // return to page one instead of using an invalidated continuation.
  const revision = JSON.stringify([page.nextCursor, page.timetables.map(line => [line.id, line.version])]);
  return <Fragment key={revision}>{children}</Fragment>;
}

export function Shuttles({ open }: ServiceProps) {
  const { employee } = useService();
  return (
    <Page read={cursor => employee.workplace.shuttles({ cursor })} next={page => page.nextCursor}
      refreshLabel="Refresh timetable">
      {({ timetables }) => (
        <View>
          <EditorialPhoto scene="shuttle" style={styles.photo} />
          <Upcoming timetables={timetables} open={open} />
        </View>
      )}
    </Page>
  );
}

const styles = StyleSheet.create({
  photo: { width: '100%', aspectRatio: 2.25, borderRadius: radii.card },
  route: { paddingHorizontal: 18, backgroundColor: colors.ink, borderRadius: radii.card },
  direction: { flexDirection: 'row', gap: 12, paddingVertical: 18, alignItems: 'flex-start' },
  follow: { borderTopWidth: 1, borderColor: colors.border },
  number: { ...type.heading, color: colors.lime },
  progress: { ...type.label, color: colors.lime, marginBottom: 6 },
  guidance: { ...type.heading, color: colors.onInk },
  controls: { flexDirection: 'row', gap: 10 },
  stepButton: { flex: 1 },
  landmark: { ...type.detail, color: colors.mutedOnInk },
  instruction: { ...type.label, color: colors.onInk },
  copy: { flex: 1, gap: 4 },
  toggle: { flexDirection: 'row', gap: 10, alignItems: 'center', minHeight: 48 },
  toggleLabel: { ...type.label, color: colors.ink, flex: 1 },
  switchTrack: { width: 50, height: 30, padding: 3, borderRadius: radii.pill, backgroundColor: colors.border },
  enabled: { backgroundColor: colors.ink, alignItems: 'flex-end' },
  knob: { width: 24, height: 24, borderRadius: radii.pill, backgroundColor: colors.white },
  result: { ...type.title, color: colors.ink },
  chat: { maxWidth: '88%', paddingHorizontal: 16, paddingVertical: 12, gap: 5, borderRadius: radii.card },
  incoming: { alignSelf: 'flex-start', backgroundColor: colors.subtle, borderBottomLeftRadius: 2 },
  outgoing: { alignSelf: 'flex-end', backgroundColor: colors.ink, borderBottomRightRadius: 2 },
  sender: { ...type.caption, color: colors.muted },
  message: { ...type.body, color: colors.ink },
  onDark: { color: colors.onInk },
  departure: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 18, rowGap: 14, paddingVertical: 6, alignItems: 'center' },
  departureTime: { paddingRight: 18, borderRightWidth: 1, borderColor: colors.rule, gap: 2 },
  time: { ...type.display, fontVariant: ['tabular-nums'], color: colors.ink },
  run: { flexDirection: 'row', alignItems: 'center', gap: 24, paddingVertical: 14,
    borderBottomWidth: 1, borderColor: colors.rule },
});
