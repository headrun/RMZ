import type { Output } from '@rmz/contracts';
import type { Employee } from '@rmz/employee-journeys';
import { campusTheme, EditorialPhoto, SpecularButton, SpringPressable, type EditorialScene } from '@rmz/mobile-design-system';
import { useGetHome } from '@rmz/query-hooks';
import { CalendarClock, ChartNoAxesColumn, ClipboardList, Coffee, MapPin, Megaphone, Newspaper, Store, Tag } from 'lucide-react-native';
import { type ComponentRef, type ReactNode, createContext, Fragment, useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Body, Heading, Note, Stack } from '../ui';
import { Choice, Empty, Entry, Hero, Info, Ledger, Link, OpenContext, Reference, Refresh, Segments, Status, Step, styles } from './presentation';
import { Rating } from './rating';
import { Pages, Read, format, useAction, useExpired, when, type DetailProps, type PanelProps } from './shared';

type Publication = Output<'getPublication'>;
type Poll = Extract<Publication['content'], { kind: 'POLL' | 'SURVEY' }>;
type Receipt = Output<'submitSurveyResponse'>;
type Filter = 'all' | 'popup' | 'offers';
const { colors: c, radii, spacing } = campusTheme;
const hours = new Intl.DateTimeFormat('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });
const day = new Intl.DateTimeFormat('en-IN', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'Asia/Kolkata' });

export function Retail({ employee, recordId }: PanelProps) {
  const [id, select] = useState(recordId);
  const [filter, change] = useState<Filter>('all');
  const [revision, setRevision] = useState(0);
  const { retail } = employee.community;
  const open = useContext(OpenContext);
  if (id) return <Detail employee={employee} id={id} back={() => select(undefined)} retail />;
  return (
    <Stack key={revision}>
      <Segments items={[{ label: 'All', value: 'all' }, { label: 'Pop-ups', value: 'popup' },
        { label: 'Offers', value: 'offers' }]} value={filter} change={change} />
      {open && <Link label="My vouchers and points" icon={Tag} press={() => open('benefits')} />}
      {filter !== 'offers' && (
        <Pages employee={employee} read={retail.listings}>
          {items => {
            const visible = items.filter(item => filter !== 'popup' || item.content.format === 'POP_UP');
            return visible.length ? visible.map(item => (
              <Listing key={item.id} item={item} select={() => select(item.id)} />
            )) : <Empty icon={Store} title={filter === 'popup' ? 'No pop-ups today' : 'No shops to show'}
              detail="Check again for new openings on campus." />;
          }}
        </Pages>
      )}
      {filter !== 'popup' && (
        <View style={styles.group}>
          {filter === 'all' && <Heading>On campus</Heading>}
          <Pages employee={employee} read={retail.offers}>
            {items => items.length ? items.map(item => (
              <Offer key={item.id} item={item} select={() => select(item.id)} />
            )) : <Empty icon={Tag} title="No offers right now" detail="New offers will appear here." />}
          </Pages>
        </View>
      )}
      <Refresh onPress={() => setRevision(value => value + 1)} />
    </Stack>
  );
}

function Listing({ item, select }: {
  item: Output<'listRetailListings'>['items'][number]; select: () => void;
}) {
  const [now] = useState(Date.now);
  const active = item.content.hours.find(period => Date.parse(period.startsAt) <= now && Date.parse(period.endsAt) > now);
  const closed = useExpired(active?.endsAt);
  const expired = useExpired(item.endsAt);
  if (expired) return null;
  const open = item.openNow && !!active && !closed;
  return (
    <View style={styles.group}>
      <Hero scene={item.content.format === 'RETAIL' ? 'coffee' : 'campus'} />
      <Note>{item.content.format === 'POP_UP' ? 'Pop-up' : 'Retail'} · {open ?
        'Open until ' + hours.format(new Date(active.endsAt)) : 'Closed'}</Note>
      <Text style={styles.title}>{item.title}</Text>
      <Info icon={MapPin}>{item.content.locationLabel}</Info>
      <Link label={'Opening hours for ' + item.title} icon={CalendarClock} press={select} />
    </View>
  );
}

function Offer({ item, select }: { item: Publication; select: () => void }) {
  const expired = useExpired(item.endsAt);
  return expired ? null : (
    <Entry scene="coffee" title={item.title} detail={'Offer · Until ' + when(item.endsAt)}
      press={select} label={'View offer · ' + item.title} arrow />
  );
}

// A foreground observer hints when to re-read a publication. The controller
// still checks audience, expiry and revision before rendering any content.
const Updates = createContext<Output<'getHome'> | undefined>(undefined);
export function PublicationUpdates({ active, children }: { active: boolean; children: ReactNode }) {
  const current = useGetHome({}, { enabled: active, poll: { kind: 'arrival', terminal: () => false } });
  if (current.isError) return <Refresh onPress={() => { void current.refetch(); }} />;
  if (!current.isFetchedAfterMount || !current.isSuccess || !current.data) return <Note>Loading community…</Note>;
  return <Updates.Provider value={current.data}>{children}</Updates.Provider>;
}

export function Community({ employee, recordId }: PanelProps) {
  const [id, select] = useState(recordId);
  const feed = useContext(Updates);
  if (id) {
    const item = feed?.items.find(row => row.id === id);
    if (feed && !feed.nextCursor && !item) {
      return <Stack><Empty icon={Newspaper} title="Publication unavailable"
        detail="It may have ended or been withdrawn." />
        <Link label="Back to community" press={() => select(undefined)} /></Stack>;
    }
    return <Detail key={item?.version ?? feed?.snapshot} employee={employee} id={id} back={() => select(undefined)} />;
  }
  return (
    <Pages key={feed?.snapshot} employee={employee} read={employee.community.publications.feed}>
      {(items, refresh) => {
        const posts = items.filter(({ content }) => content.kind !== 'LISTING' && content.kind !== 'OFFER');
        const feature = posts.find(item => item.content.kind === 'NEWS' || item.content.kind === 'HOME') ??
          posts.find(item => item.content.kind === 'ANNOUNCEMENT');
        const other = posts.filter(item => item !== feature);
        return (
          <>
            {!posts.length && <Empty icon={Newspaper} title="You’re up to date" detail="No new community updates today." />}
            {other.filter(item => item.content.kind === 'ANNOUNCEMENT').map(item => (
              <Teaser key={item.id} item={item} select={() => select(item.id)} />
            ))}
            {feature && <Feature item={feature} select={() => select(feature.id)} />}
            <View>
              {other.filter(item => item.content.kind !== 'ANNOUNCEMENT').map(item => (
                <Teaser key={item.id} item={item} select={() => select(item.id)} />
              ))}
            </View>
            <Refresh onPress={refresh} />
          </>
        );
      }}
    </Pages>
  );
}

function Feature({ item, select }: { item: Publication; select: () => void }) {
  const expired = useExpired(item.endsAt);
  if (expired) return null;
  return (
    <SpringPressable style={local.feature} radius={radii.card} accessibilityLabel={'Read more · ' + item.title} onPress={select}>
      <EditorialPhoto scene="campus" shade />
      <View style={local.overlay}>
        <View style={styles.row}>
          <View style={local.dot} />
          <Text style={[styles.label, styles.inverse]}>{item.content.kind === 'ANNOUNCEMENT' ? 'Announcement' : 'Campus news'}</Text>
        </View>
        <Text style={[styles.bold, styles.inverse]}>{item.title}</Text>
      </View>
    </SpringPressable>
  );
}

function Teaser({ item, select }: { item: Publication; select: () => void }) {
  const expired = useExpired(item.endsAt);
  if (expired) return null;
  const { kind } = item.content;
  const action = kind === 'POLL' ? 'Open poll' : kind === 'SURVEY' ? 'Take survey' : 'Read more';
  const icon = kind === 'POLL' ? ChartNoAxesColumn : kind === 'SURVEY' ? ClipboardList :
    kind === 'ANNOUNCEMENT' ? Megaphone : Newspaper;
  return (
    <Entry icon={icon} title={item.title} press={select} label={action + ' · ' + item.title}
      detail={(kind === 'POLL' ? 'Vote by ' : format(kind) + ' · Until ') + when(item.endsAt)} />
  );
}

function Detail({ employee, id, back, retail }: DetailProps & { retail?: boolean }) {
  const read = useCallback(() => employee.community.publications.detail(id), [employee, id]);
  const footer = <Link label={retail ? 'Back to shops and offers' : 'Back to community'} press={back} />;
  return (
    <Read employee={employee} read={read}>
      {(item, refresh) => {
        if (!item) return <Stack><Empty icon={Newspaper} title="Publication unavailable"
          detail="It may have ended or been withdrawn." />{footer}</Stack>;
        const content = item.content;
        if (content.kind === 'POLL' || content.kind === 'SURVEY') {
          return <Ballot item={item} content={content} employee={employee} back={back} />;
        }
        return <Stack><Post employee={employee} item={item} refresh={refresh} back={back} />{footer}</Stack>;
      }}
    </Read>
  );
}

function Post({ employee, item, refresh, back }: { employee: Employee; item: Publication; refresh: () => void; back: () => void }) {
  const expired = useExpired(item.endsAt);
  if (expired) return <Note>This publication has ended.</Note>;
  const content = item.content;
  return (
    <Stack>
      <Step title={item.title} back={back} />
      {'body' in content && <><Hero scene="campus" wide /><Body>{content.body}</Body></>}
      {content.kind === 'LISTING' && (
        <>
          <Info icon={MapPin}>{content.locationLabel}</Info>
          <Hero scene={content.format === 'RETAIL' ? 'coffee' : 'campus'} wide />
          <View>
            <Heading>Opening hours</Heading>
            <Note>All times in IST</Note>
            {content.hours.map(({ startsAt, endsAt }) => (
              <Ledger key={startsAt} title={day.format(new Date(startsAt))}
                value={hours.format(new Date(startsAt)) + ' – ' + hours.format(new Date(endsAt))} />
            ))}
          </View>
        </>
      )}
      {content.kind === 'OFFER' && (
        <>
          <Hero scene="coffee" wide />
          <Info icon={Coffee}>{format(content.sponsor.kind)} offer</Info>
          <Body>{content.terms}</Body>
        </>
      )}
      {content.kind === 'PAID_PLACEMENT' && <Note>Paid placement</Note>}
      {'creative' in content && <Body>{content.creative.alt}</Body>}
      {content.kind === 'GALLERY' && <Gallery employee={employee} content={content} />}
      <Note>Until {when(item.endsAt)}</Note>
      <Refresh onPress={refresh} />
    </Stack>
  );
}

const images = new Map<string, EditorialScene>([
  ['pilot-campus', 'campus'], ['pilot-event', 'event'], ['pilot-coffee', 'coffee'],
]);

// These IDs refer to bundled pilot artwork only. Never treat a publisher's
// asset ID as a URI, or silently substitute unrelated artwork for a missing image.
function Gallery({ employee, content }: {
  employee: Employee; content: Extract<Publication['content'], { kind: 'GALLERY' }>;
}) {
  const [index, select] = useState(0);
  const { photos, eventId } = content;
  const current = photos[index];
  const scene = images.get(current.assetId);
  return (
    <Stack>
      <View style={styles.group} accessibilityLiveRegion="polite">
        <Heading>Event gallery</Heading>
        <Note>Photo {index + 1} of {photos.length}</Note>
        {scene ? <EditorialPhoto scene={scene} style={styles.hero} accessibilityLabel={current.alt} /> :
          <Note>Photo unavailable</Note>}
        <Body>{current.alt}</Body>
      </View>
      {photos.length > 1 && (
        <View style={local.grid}>
          {photos.map(({ assetId, alt }, number) => {
            const thumb = images.get(assetId);
            return (
              <SpringPressable key={assetId + number} accessibilityLabel={'View photo ' + (number + 1) + ', ' + alt}
                accessibilityState={{ selected: number === index }} radius={radii.button} onPress={() => select(number)}
                style={[local.thumb, number === index && local.chosen]}>
                {thumb ? <EditorialPhoto scene={thumb} style={local.tile} /> : <Text style={styles.label}>{number + 1}</Text>}
              </SpringPressable>
            );
          })}
        </View>
      )}
      <Pages employee={employee} read={employee.community.events.history}>
        {items => {
          const ticket = items.find(entry => entry.eventId === eventId && entry.state === 'ADMITTED');
          return ticket ? <Rating employee={employee} kind="EVENT" evidenceId={ticket.id} /> :
            <Note>Event ratings are available to attendees after admission.</Note>;
        }}
      </Pages>
    </Stack>
  );
}

function Progress({ current, count }: { current: number; count: number }) {
  const label = 'Question ' + current + ' of ' + count;
  return (
    <View style={styles.group} accessibilityRole="progressbar" accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: count, now: current }}>
      <Note>{label}</Note>
      <View style={local.progress} aria-hidden>
        {Array.from({ length: count }, (_, index) => (
          <Fragment key={index}>
            {index > 0 && <View style={[local.bar, index < current && local.filled]} />}
            <View style={[local.point, index < current && local.filled]} />
          </Fragment>
        ))}
      </View>
    </View>
  );
}

function Ballot({ item, content, employee, back }: {
  item: Publication; content: Poll; employee: Employee; back: () => void;
}) {
  const [answers, choose] = useState(new Map<string, string>());
  const [index, move] = useState(0);
  const [leaving, leave] = useState(false);
  const [receipt, receive] = useState<Receipt>();
  const action = useAction(employee);
  const expired = useExpired(item.endsAt);
  const poll = content.kind === 'POLL';
  const questions = poll ? [content.question] : content.questions;
  const question = questions[index];
  const final = index === questions.length - 1;
  const heading = useRef<ComponentRef<typeof View>>(null);
  useLayoutEffect(() => {
    if (!poll && typeof HTMLElement !== 'undefined' && heading.current instanceof HTMLElement) heading.current.focus();
  }, [index, poll, leaving]);
  const done = <Link label="Back to community" press={back} />;
  if (action.denied || receipt || expired) return (
    <Stack>
      <Step title={poll ? 'Poll' : item.title} back={back} />
      {receipt ? (
        <>
          <Status positive>{poll ? 'Vote recorded' : 'Response recorded'}</Status>
          <Reference id={receipt.id} />
        </>
      ) : action.notice ?? <Note>This publication has ended.</Note>}
      {done}
    </Stack>
  );
  const exit = () => {
    if (action.sending) return;
    if (!poll && answers.size) leave(true);
    else back();
  };
  const previous = () => {
    if (action.sending) return;
    if (index > 0) move(index - 1);
    else exit();
  };
  if (leaving) return (
    <Stack>
      <Step title="Leave survey?" back={() => leave(false)} />
      <Body>Your answers haven’t been sent. Leaving will discard them.</Body>
      <SpecularButton label="Continue survey" onPress={() => leave(false)} />
      <SpecularButton label="Discard answers" tone="danger" onPress={back} />
    </Stack>
  );
  return (
    <Stack>
      <Step title={poll ? 'Poll' : item.title} back={previous} />
      <View ref={heading} tabIndex={-1} accessibilityLiveRegion="polite" style={local.prompt}>
        {!poll && <Progress current={index + 1} count={questions.length} />}
        <Text accessibilityRole="header" style={styles.title}>{question.prompt}</Text>
      </View>
      <View key={question.questionId} accessibilityRole="radiogroup" accessibilityLabel={question.prompt}>
        {question.choices.map(({ choiceId, label }) => (
          <Choice key={choiceId} label={label} active={answers.get(question.questionId) === choiceId}
            select={() => choose(new Map(answers).set(question.questionId, choiceId))} disabled={action.blocked} />
        ))}
      </View>
      <Note>Closes {when(item.endsAt)}</Note>
      {action.notice}
      {final ? (
        <SpecularButton label={poll ? 'Submit vote' : 'Submit response'} disabled={action.blocked || answers.size !== questions.length}
          onPress={() => action.run(() => employee.community.publications.respond({
            id: item.id, expectedVersion: item.version,
            answers: Array.from(answers, ([questionId, choiceId]) => ({ questionId, choiceId })),
          }), receive)} />
      ) : <SpecularButton label="Next question" disabled={!answers.has(question.questionId) || action.blocked}
        onPress={() => move(index + 1)} />}
      {index > 0 && <Link label="Previous question" disabled={action.sending} press={previous} />}
      <Link label={poll ? 'Back to community' : 'Leave survey'} disabled={action.sending} press={exit} />
    </Stack>
  );
}

const local = StyleSheet.create({
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  thumb: { width: '30%', aspectRatio: 1, padding: spacing.xs, borderRadius: radii.button,
    borderWidth: campusTheme.stroke.focus, borderColor: c.paper, alignItems: 'center', justifyContent: 'center' },
  chosen: { borderColor: c.focus, backgroundColor: c.mint },
  tile: { width: '100%', height: '100%', borderRadius: radii.small },
  prompt: { gap: spacing.xl },
  progress: { flexDirection: 'row', alignItems: 'center', paddingVertical: spacing.sm },
  bar: { flex: 1, height: 3, backgroundColor: c.rule },
  point: { width: 12, height: 12, borderRadius: radii.pill, backgroundColor: c.border },
  filled: { backgroundColor: c.ink },
  feature: { minHeight: 250, justifyContent: 'flex-end', backgroundColor: c.ink, borderRadius: radii.card, overflow: 'hidden' },
  overlay: { padding: spacing.lg, gap: spacing.xs, marginTop: 118, backgroundColor: campusTheme.photoShade[0] },
  dot: { width: 11, height: 11, borderRadius: radii.pill, backgroundColor: c.lime },
});
