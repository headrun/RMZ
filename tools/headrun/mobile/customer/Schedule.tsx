import type { Output } from '@rmz/contracts';
import type { Employee } from '@rmz/employee-journeys';
import { campusTheme, EditorialPhoto, SpecularButton, SpringPressable } from '@rmz/mobile-design-system';
import { QuerySessionProvider, useGetHome, useListCampusAlerts, useListParkingSessions } from '@rmz/query-hooks';
import {
  ArrowRight, Bell, CalendarDays, CarFront, ChevronRight, Clock3, History, MapPin, MessagesSquare,
  RefreshCw, ShoppingBag, UserRoundPlus, Utensils,
} from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import { campusGreeting } from '../../../../apps/mobile/employee/src/domain/time';
import { useDisplay } from './Display';
import { agenda, campusDate, hourMinute, type Agenda, type Moment } from './agenda';
import { price, Read, useExpired } from './commerce/shared';
import { PrivacyWelcome } from './privacy';
import { valetEstimate } from './services/parking';
import type { Customer } from './session';
import { Body, Card, Heading, Link, Note, Stack, Title } from './ui';
import { PassLink, Row, titles, type Open } from './widgets';

const { colors, type, spacing, radii, stroke } = campusTheme;

function CampusNews({ employee, open, active }: { employee: Employee; open: Open; active: boolean }) {
  const current = useGetHome({}, { enabled: active, poll: { kind: 'arrival', terminal: () => false } });
  if (current.isError) return <SpecularButton label="Refresh campus news" onPress={() => { void current.refetch(); }} />;
  if (!current.isFetchedAfterMount || !current.isSuccess || !current.data) return <Note>Loading campus news…</Note>;
  return (
    <Read key={current.data.snapshot + '/' + current.data.refreshAt} employee={employee} read={employee.home}>
      {({ items, refreshAt }, refresh) => (
        <NewsList items={items} refreshAt={refreshAt} refresh={refresh} open={open} />
      )}
    </Read>
  );
}

function NewsList({ items, refreshAt, refresh, open }: Pick<Awaited<ReturnType<Employee['home']>>, 'items' | 'refreshAt'>
  & { refresh: () => void; open: Open }) {
  const expired = useExpired(refreshAt);
  if (expired) return <SpecularButton label="Refresh campus news" tone="secondary" onPress={refresh} />;
  return (
    <View>
      {items.length ? items.slice(0, 3).map(item => {
        const { content } = item;
        const shop = content.kind === 'OFFER' || content.kind === 'LISTING';
        const poll = content.kind === 'POLL' || content.kind === 'SURVEY';
        return (
          <Row key={item.id} title={item.title} icon={shop ? ShoppingBag : poll ? MessagesSquare : Bell}
            detail={item.placementLabel ?? (shop ? 'Shops & offers' : poll ? 'Have your say' : 'Campus update')}
            go={() => open(shop ? 'retail' : 'community', item.id)} />
        );
      }) : <View><Note>You’re up to date. There are no new posts.</Note></View>}
    </View>
  );
}

function AlertNotice({ open, active }: { open: Open; active: boolean }) {
  const current = useListCampusAlerts({}, { enabled: active, poll: { kind: 'arrival', terminal: () => false } });
  if (!current.isFetchedAfterMount || !current.isSuccess) return null;
  return current.data?.alerts.slice(0, 2).map(alert =>
    <AlertRow key={alert.broadcastId} alert={alert} open={open} />);
}

function AlertRow({ alert, open }: { alert: Output<'listCampusAlerts'>['alerts'][number]; open: Open }) {
  const issued = useExpired(alert.issuedAt);
  const expired = useExpired(alert.expiresAt);
  if (expired || !issued) return null;
  return (
    <View>
      <Row icon={Bell} title={alert.kind === 'DRILL' ? 'Practice drill' : 'Pilot security alert'}
        detail={alert.message} go={() => open('alerts')} />
    </View>
  );
}

function Reconcile({ customer }: { customer: Customer }) {
  const [result, set] = useState<string>();
  const [busy, setBusy] = useState(false);
  async function check() {
    setBusy(true);
    try {
      const checked = await customer.review();
      const pending = checked.filter(row => row.status === 'PENDING');
      customer.employee.guard(() => set(pending.length
        ? 'Still waiting for confirmation. Ask the pilot administrator for help before submitting again.'
        : checked.length ? 'The server has recorded an outcome. Refresh Activity for the latest status.'
        : 'No unconfirmed submissions on this device.'))();
    } catch {
      customer.employee.guard(() => set('Couldn’t check all submissions. Ask the pilot administrator before retrying.'))();
    } finally { customer.employee.guard(() => setBusy(false))(); }
  }

  return (
    <Card>
      <Heading>Missing a confirmation?</Heading>
      <Note>Look up pending requests on this device without sending them again.</Note>
      <SpecularButton compact tone="secondary" label={busy ? 'Checking…' : 'Check pending requests'}
        disabled={busy} onPress={() => { void check(); }} />
      {result && <View accessibilityLiveRegion="polite"><Body>{result}</Body></View>}
    </Card>
  );
}

const shortcuts = [
  ['order', 'Food', Utensils], ['room', 'Book', CalendarDays], ['invite', 'Invite', UserRoundPlus], ['directions', 'Map', MapPin],
] as const;

function Shortcuts({ open }: { open: Open }) {
  const { fontScale } = useWindowDimensions();
  return (
    <View style={styles.actions}>
      {shortcuts.map(([panel, label, Icon]) => (
        <SpringPressable key={panel} accessibilityLabel={label} onPress={() => open(panel)}
          style={[styles.shortcut, fontScale > 1.3 && styles.wide]}>
          <Icon color={colors.ink} aria-hidden size={28} strokeWidth={stroke.icon} />
          <Text style={styles.actionLabel}>{label}</Text>
        </SpringPressable>
      ))}
    </View>
  );
}

function useAgenda(employee: Employee, revision: number, suggest: boolean) {
  const [schedule, set] = useState<Agenda>();
  const [version, request] = useState(0);
  useEffect(() => {
    let active = true;
    void agenda(employee, suggest).then(employee.guard(result => {
      if (active) set(result);
    }));
    return () => { active = false; };
  }, [employee, revision, version, suggest]);
  return { schedule, reload: () => { set(undefined); request(n => n + 1); } };
}

function TimeRow({ item, open, timeline = false, last = false, first = false }: {
  item: Moment; open: Open; timeline?: boolean; last?: boolean; first?: boolean;
}) {
  const { scale } = useDisplay();
  const date = campusDate(item.time);
  const time = item.time ? hourMinute(item.time) : '';
  const detail = [!timeline && date !== 'Today' ? date : '', item.detail,
    item.order && price(item.order.grossPaise)].filter(Boolean).join(' · ');
  return (
    <SpringPressable radius={0} accessibilityLabel={[time, item.title, detail].filter(Boolean).join(', ')}
      onPress={() => open(item.panel, item.recordId)} style={styles.moment}>
      {timeline && (
        <View aria-hidden style={styles.track}>
          {!first && <View style={styles.topLine} />}
          <View style={styles.node} />
          {!last && <View style={styles.bottomLine} />}
        </View>
      )}
      <View style={[styles.row, !last && styles.rule]}>
        {!!time && scale === 1 && <Text style={styles.clock}>{time}</Text>}
        <View style={[styles.copy, !!time && scale === 1 && styles.spine]}>
          <Text style={styles.name}>{scale > 1 && time ? time + ' · ' : ''}{item.title}</Text>
          <Note>{detail}</Note>
        </View>
        <ChevronRight aria-hidden size={22} color={colors.ink} />
      </View>
    </SpringPressable>
  );
}

function CurrentOrder({ item, open }: { item: Moment; open: Open }) {
  const order = item.order;
  if (!order) return null;
  const step = order.status === 'READY' ? 3 : order.status === 'PREPARING' ? 2 : order.status === 'ACCEPTED' ? 1 : 0;
  return (
    <View style={styles.order}>
      <EditorialPhoto scene="thali" style={styles.meal} />
      <View accessibilityLiveRegion="polite">
        <Text style={styles.status}>{item.detail}</Text>
        <Body>{item.title} · {price(order.grossPaise)}</Body>
      </View>
      {!order.reviewOpen && (
        <View aria-hidden style={styles.progress}>
          {[0, 1, 2, 3, 4].map(i => (
            <View key={i} style={styles.step}>
              <View style={[styles.pin, i <= step && styles.reached]} />
              {i < 4 && <View style={[styles.segment, i < step && styles.reached]} />}
            </View>
          ))}
        </View>
      )}
      <SpecularButton label="Track order" icon={<ArrowRight color={colors.onInk} size={21} />}
        onPress={() => open('order', item.recordId)} />
    </View>
  );
}

function Missing({ schedule, reload }: { schedule: Agenda; reload: () => void }) {
  return schedule.missing.length ? (
    <View accessibilityLiveRegion="polite">
      <Note>Couldn’t check {schedule.missing.join(', ')}.</Note>
      <Link label="Check again" go={reload} />
    </View>
  ) : null;
}

function ValetStatus({ active, open }: { active: boolean; open: Open }) {
  const current = useListParkingSessions({}, {
    enabled: active,
    poll: {
      kind: 'handover',
      terminal: page => !page.sessions.some(item => item.payer === 'EMPLOYEE' && item.state === 'PARKED' &&
        item.service.mode === 'VALET' && item.service.custody.state === 'REQUESTED' && !item.service.custody.readyAt),
    },
  });
  if (current.isError) return <Link label="Check valet status" go={() => open('parking')} />;
  if (!current.isFetchedAfterMount || !current.data) return null;
  return current.data.sessions.map(item => {
    const { service } = item;
    if (service.mode !== 'VALET' || service.custody.state === 'RETURNED' ||
      item.payer !== 'EMPLOYEE' || item.state !== 'PARKED') return null;
    const title = service.custody.state === 'PARKED' ? 'Request valet return' :
      service.custody.readyAt ? 'Car is ready' : 'Valet return requested';
    return (
      <View key={item.id} accessibilityLiveRegion="polite">
        <Row icon={CarFront} title={title} detail={item.level + ' · ' + valetEstimate(service.custody)}
          go={() => open('parking', item.id)} />
      </View>
    );
  });
}

export function Today({ customer, active, open, activity, revision }: {
  customer: Customer; active: boolean; open: Open; activity: () => void; revision: number;
}) {
  const { employee, mobilityObserver } = customer;
  const { scale } = useDisplay();
  const { schedule, reload } = useAgenda(employee, revision, true);
  const [refresh, update] = useState(0);
  const version = revision + '/' + refresh;
  const meal = schedule?.upcoming.findLast(item => item.order);
  const next = schedule?.upcoming.filter(item => item !== meal) ?? [];
  const items = next.length ? next : schedule?.suggestions ?? [];
  return (
    <View>
      <View style={styles.intro}><Title>{campusGreeting()}</Title></View>
      <PassLink open={open} compact={!!meal} />
      <AlertNotice active={active} key={'alerts/' + version} open={open} />
      {meal && <CurrentOrder item={meal} open={open} />}
      {!meal && scale === 1 && <Shortcuts open={open} />}
      <QuerySessionProvider session={mobilityObserver}>
        <ValetStatus key={'parking/' + version} active={active} open={open} />
      </QuerySessionProvider>
      <PrivacyWelcome key={'privacy/' + version} employee={employee} open={open} />
      <View style={styles.section}>
        <View style={styles.line}>
          <Heading>Up next</Heading>
          {items.length > 2 && <Link label="See activity" go={activity} />}
        </View>
        {!schedule ? <Note>Checking your schedule…</Note> : (
          <>
            {items.slice(0, 2).map((item, index) => (
              <TimeRow key={item.key} item={item} open={open} last={index === Math.min(items.length, 2) - 1} />
            ))}
            {!items.length && !schedule.missing.length && <Row title="Find a campus event" icon={CalendarDays}
              detail={meal ? 'Browse events' : 'No other plans yet'} go={() => open('events')} />}
            <Missing schedule={schedule} reload={reload} />
          </>
        )}
      </View>
      {(meal || scale > 1) && <Shortcuts open={open} />}
      <View style={styles.section}>
        <Heading>On campus</Heading>
        <CampusNews active={active} employee={employee} open={open} key={version} />
      </View>
      <Link label="Refresh today" go={() => { reload(); update(previous => previous + 1); }} />
    </View>
  );
}

function Timeline({ items, open, past }: { items: Moment[]; open: Open; past: boolean }) {
  if (!items.length) return (
    <View>
      <Heading>{past ? 'No past activity' : 'Your schedule is open'}</Heading>
      <Note>{past ? 'Your completed orders and bookings will appear here.' : 'Your visits, bookings and orders will appear here.'}</Note>
      {!past && <Link label="Find a space" go={() => open('room')} />}
    </View>
  );
  const byDay = new Map<string, Moment[]>();
  for (const item of items) {
    const day = campusDate(item.time);
    const group = byDay.get(day) ?? [];
    group.push(item);
    byDay.set(day, group);
  }
  return (
    <View>
      {[...byDay].map(([day, rows]) => (
        <View key={day} style={styles.day}>
          <Heading>{day}</Heading>
          {rows.map((item, index) => (
            <TimeRow key={item.key} timeline item={item} first={!index} last={index === rows.length - 1} open={open} />
          ))}
        </View>
      ))}
    </View>
  );
}

export function Activity({ customer, open, revision }: { customer: Customer; open: Open; revision: number }) {
  const [past, select] = useState(false);
  const { schedule, reload } = useAgenda(customer.employee, revision, false);
  return (
    <Stack>
      <View style={styles.line}>
        <Title>Activity</Title>
        <SpringPressable style={styles.refresh} accessibilityLabel="Refresh" onPress={reload}>
          <RefreshCw aria-hidden color={colors.ink} strokeWidth={stroke.icon} size={23} />
        </SpringPressable>
      </View>
      <View accessibilityRole="tablist" style={styles.filters}>
        {['Upcoming', 'Past'].map((label, index) => (
          <SpringPressable key={label} radius={0} accessibilityRole="tab" accessibilityLabel={label}
            onPress={() => select(!!index)} accessibilityState={{ selected: !!index === past }}
            style={[styles.filter, !!index === past && styles.selected]}>
            <Text style={[styles.filterText, !!index === past && styles.name]}>{label}</Text>
          </SpringPressable>
        ))}
      </View>
      {schedule ? (
        <>
          <Timeline items={past ? schedule.past : schedule.upcoming} open={open} past={past} />
          <Missing schedule={schedule} reload={reload} />
        </>
      ) : <Note>Checking your activity…</Note>}
      <Reconcile customer={customer} />
      <View>
        <Heading>More activity</Heading>
        <Row title="Access history" icon={History} go={() => open('history')} />
        {(['payments', 'benefits', 'incidents', 'order', 'room', 'events', 'invite', 'parking', 'parcels', 'repairs', 'help', 'lost'] as const).map(key => (
          <Row key={key} title={titles[key]} icon={Clock3} go={() => open(key)} />
        ))}
      </View>
    </Stack>
  );
}

const styles = StyleSheet.create({
  intro: { marginBottom: spacing.xl },
  actions: {
    paddingVertical: spacing.xl, flexDirection: 'row', alignItems: 'flex-start',
    justifyContent: 'space-between', flexWrap: 'wrap', rowGap: spacing.lg,
  },
  shortcut: { width: '22%', alignItems: 'center', gap: spacing.sm },
  wide: { width: '48%' },
  actionLabel: { ...type.body, fontSize: 16, fontWeight: '500', color: colors.ink, textAlign: 'center' },
  section: { borderTopWidth: stroke.rule, borderTopColor: colors.rule, paddingTop: spacing.md, paddingBottom: spacing.sm },
  line: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
  moment: { flexDirection: 'row', gap: spacing.lg },
  row: { flex: 1, minHeight: 68, paddingVertical: 10, flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  rule: { borderBottomColor: colors.rule, borderBottomWidth: stroke.rule },
  clock: { ...type.heading, fontSize: 20, color: colors.ink, fontVariant: ['tabular-nums'], minWidth: 71 },
  copy: { flex: 1 },
  spine: { borderLeftColor: colors.border, borderLeftWidth: stroke.rule, paddingLeft: spacing.lg },
  name: { ...type.label, color: colors.ink, fontWeight: '700', fontSize: 18, letterSpacing: -0.4 },
  order: { gap: spacing.md, paddingVertical: spacing.md },
  meal: { width: '100%', aspectRatio: 1.91, borderRadius: radii.card },
  status: { ...type.display, color: colors.ink },
  progress: { flexDirection: 'row', alignItems: 'center', paddingVertical: spacing.xs, paddingRight: 13 },
  step: { width: '25%', flexDirection: 'row', alignItems: 'center' },
  pin: { backgroundColor: colors.rule, width: 13, height: 13, borderRadius: radii.pill },
  segment: { flex: 1, height: 3, backgroundColor: colors.rule },
  reached: { backgroundColor: colors.success },
  filters: { flexDirection: 'row' },
  filter: {
    flex: 1, minHeight: 46, alignItems: 'center', justifyContent: 'center',
    borderBottomWidth: 2, borderBottomColor: colors.rule,
  },
  filterText: { ...type.label, color: colors.muted },
  selected: { borderBottomWidth: 4, borderBottomColor: colors.ink },
  day: { paddingVertical: spacing.md, borderBottomColor: colors.rule, borderBottomWidth: stroke.rule },
  track: { alignSelf: 'stretch', alignItems: 'center', justifyContent: 'center', width: 16 },
  topLine: { position: 'absolute', backgroundColor: colors.rule, top: 0, bottom: '50%', width: 2 },
  bottomLine: { position: 'absolute', backgroundColor: colors.rule, top: '50%', bottom: 0, width: 2, zIndex: -1 },
  node: { width: 14, height: 14, borderRadius: radii.pill, backgroundColor: colors.lime, borderWidth: 1, borderColor: colors.success },
  refresh: { minHeight: 44, minWidth: 44, justifyContent: 'center', alignItems: 'center' },
});
