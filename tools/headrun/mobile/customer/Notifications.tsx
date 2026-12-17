import type { Output } from '@rmz/contracts';
import type { Employee } from '@rmz/employee-journeys';
import { campusTheme, SpecularButton } from '@rmz/mobile-design-system';
import { useListCampusAlerts } from '@rmz/query-hooks';
import { Bell, Mail, Settings2, ShieldAlert } from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Segments } from './commerce/presentation';
import { format, Read, useAction, when } from './commerce/shared';
import { Body, ErrorNote, Heading, Link, Note, Stack } from './ui';
import { Row, type Open, type Panel } from './widgets';

type Alert = Output<'listCampusAlerts'>['alerts'][number];
type Notification = Output<'listActivityNotifications'>['items'][number];
type Inbox = { employee: Employee; open: Open };
const destinations = {
  ORDER: 'order', VISIT: 'invite', PARCEL: 'parcels', BOOKING: 'room',
  REPAIR: 'repairs', NOTICE: 'community', INCIDENT: 'incidents', EVENT: 'events',
} as const satisfies Record<Notification['target'], Panel>;

function Broadcast({ employee, item, refresh }: { employee: Employee; item: Alert; refresh: () => void }) {
  const action = useAction(employee);
  const drill = item.kind === 'DRILL';
  const [receipt, setReceipt] = useState<string>();
  const acknowledged = item.acknowledgedAt ?? receipt;
  return (
    <View style={styles.alert}>
      <Bell aria-hidden color={campusTheme.colors.warning} size={26} />
      <Heading>{drill ? 'Practice drill' : 'Pilot security alert'}</Heading>
      {drill && <Note>Exercise only</Note>}
      <Body>{item.message}</Body>
      <Note>{when(item.issuedAt, item.expiresAt)}</Note>
      {drill && (acknowledged ? (
        <View accessibilityLiveRegion="polite"><Body>Drill acknowledged · {when(acknowledged)}</Body></View>
      ) : (
        <>
          <SpecularButton label="Acknowledge drill" disabled={action.blocked} onPress={() => action.run(
            () => employee.access.acknowledge({ id: item.broadcastId, expectedVersion: item.version }),
            result => { setReceipt(result.acknowledgedAt); refresh(); },
          )} />
          {action.notice}
        </>
      ))}
    </View>
  );
}

function Safety({ employee, open }: Inbox) {
  const [pages, turn] = useState<string[]>([]);
  const current = useListCampusAlerts({ cursor: pages.at(-1) });
  const [now, tick] = useState(Date.now);
  const { data } = current;
  useEffect(() => {
    // Re-evaluate visibility only at a start or end boundary.
    const future = data?.alerts.flatMap(item => [Date.parse(item.issuedAt), Date.parse(item.expiresAt)])
      .filter(at => at > now);
    if (!future?.length) return;
    const timer = setTimeout(() => tick(Date.now()), Math.min(86_400_000, Math.max(1, Math.min(...future) - Date.now())));
    return () => clearTimeout(timer);
  }, [data, now]);
  const alerts = data?.alerts.filter(item => Date.parse(item.issuedAt) <= now && Date.parse(item.expiresAt) > now);
  const next = data?.nextCursor;
  const refresh = () => { void current.refetch().catch(() => {}); };
  return (
    <Stack>
      <Heading>Campus alerts</Heading>
      {current.isError ? <ErrorNote error={current.error} /> : !current.isFetchedAfterMount ? <Body>Checking alerts…</Body> :
        !alerts?.length ? <Body>No active alerts.</Body> : alerts.map(item => (
          <Broadcast employee={employee} item={item} refresh={refresh}
            key={[item.broadcastId, item.version].join('/')} />
        ))}
      {next && !pages.includes(next) && <Link label="Next alerts" go={() => turn([...pages, next])} />}
      {!!pages.length && <Link label="Previous alerts" go={() => turn(pages.slice(0, -1))} />}
      <Row icon={ShieldAlert} title="Check test SOS status" detail="View existing alerts without sending another"
        go={() => open('incidents')} />
    </Stack>
  );
}

// A read receipt never acknowledges a drill. The selected destination always
// re-reads its own record under its own resource grant.
function ActivityFeed({ employee, open, items, refresh, unread }: Inbox & {
  items: Notification[]; refresh: () => void; unread: boolean;
}) {
  const action = useAction(employee);
  const unreads = items.filter(item => !item.read);
  const rows = (unread ? unreads : [...items]).sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt));
  function mark(ids: string[]) {
    if (!ids.length || action.blocked) return;
    action.run(() => employee.notifications.markRead({ ids }), refresh);
  }
  return (
    <View>
      {!rows.length && <Body>{unread ? 'You’re all caught up.' : 'No new activity.'}</Body>}
      {rows.map(item => (
        <Row key={item.id} title={item.title} icon={item.read ? Mail : Bell}
          detail={[format(item.topic), 'First seen ' + when(item.recordedAt), item.read ? 'Read' : 'Unread'].join(' · ')}
          go={() => {
            if (!item.read) mark([item.id]);
            open(destinations[item.target], item.targetId);
          }} />
      ))}
      {!!unreads.length && (
        <SpecularButton compact tone="secondary" label="Mark all as read" disabled={action.blocked}
          onPress={() => mark(unreads.map(item => item.id))} />
      )}
      {action.notice}
    </View>
  );
}

export function Alerts({ employee, open }: Inbox) {
  const [unread, filter] = useState(false);
  const [revision, reload] = useState(0);
  return (
    <Stack>
      <Row title="Alert settings" icon={Settings2} go={() => open('privacy', 'notifications')} />
      <Segments items={[{ label: 'All', value: 'all' }, { label: 'Unread', value: 'unread' }]}
        value={unread ? 'unread' : 'all'} change={value => filter(value === 'unread')} />
      <Safety key={'safety/' + revision} employee={employee} open={open} />
      <Heading>Activity updates</Heading>
      <Read employee={employee} key={'inbox/' + revision} read={employee.notifications.activity}>
        {({ items }, refresh) => <ActivityFeed items={items} unread={unread} open={open} employee={employee} refresh={refresh} />}
      </Read>
      <Note>Active campus alerts stay visible even after you mark activity as read.</Note>
      <SpecularButton tone="secondary" label="Refresh alerts" onPress={() => reload(previous => previous + 1)} />
    </Stack>
  );
}

const styles = StyleSheet.create({
  alert: {
    backgroundColor: campusTheme.colors.warningSoft, gap: campusTheme.spacing.sm,
    padding: campusTheme.spacing.lg, borderRadius: campusTheme.radii.card,
  },
});
