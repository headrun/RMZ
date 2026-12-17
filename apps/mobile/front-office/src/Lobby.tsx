import { FlashList } from '@shopify/flash-list';
import { useContext, useState } from 'react';
import { ScrollView, Text, View, useWindowDimensions } from 'react-native';
import { operations, type Output } from '@rmz/contracts';
import { SpecularButton } from '@rmz/mobile-design-system';
import { useOperationalAuthority } from '@rmz/mobile-auth-session';
import { useAssignServiceRequest, useGetHelpHistory, useGetRatingSummary, useGetServiceRequest,
  useListHelpCases, useListServiceRequests, useListTowerBookings, useReplyToHelpCase,
  useResolveHelpCase } from '@rmz/query-hooks';

import { DeskMessage, submit, useActions } from './actions';
import { DeviceContext, useDesk } from './runtime';
import { Choice, Field, ReadState, styles, time, usePages } from './ui';

type Job = Output<'listServiceRequests'>['requests'][number];
type Booking = Output<'listTowerBookings'>['items'][number];
const state = { OPEN: 'Open', ASSIGNED: 'Assigned', IN_PROGRESS: 'In progress', CLOSED: 'Closed' };
const priorities = { LOW: 'Low', NORMAL: 'Normal', HIGH: 'High', URGENT: 'Urgent' } as const;

function Feedback({ id }: { id: string }) {
  const summary = useGetRatingSummary({ id, kind: 'SERVICE' });
  return <ReadState query={summary} empty={summary.data?.count ? undefined : 'No feedback yet.'}>
    {!!summary.data?.count && summary.data.id === id && summary.data.kind === 'SERVICE' &&
      <Text style={styles.ok}>Feedback · {(summary.data.scoreSum / summary.data.count).toFixed(1)} / 5</Text>}
  </ReadState>;
}

function Assignment({ job, close }: { job: Job; close(): void }) {
  const shift = useDesk();
  const staff = useContext(DeviceContext)?.facilitiesStaff;
  const team = typeof staff === 'function' ? staff() : staff;
  const { busy, run } = useActions();
  const [priority, setPriority] = useState(job.priority);
  const [assigneeId, setAssignee] = useState('');
  const assign = useAssignServiceRequest();
  const eligible = !!assigneeId && (!team || team.some(person => person.id === assigneeId));
  return (
    <View style={styles.stack}>
      {team ? <>
        <Text style={styles.muted}>Select an assigned technician</Text>
        {team.map(staff => <Choice key={staff.id} label={staff.label} selected={staff.id === assigneeId}
          disabled={busy} onPress={() => setAssignee(staff.id)} />)}
        {!team.length && <Text style={styles.warn}>No technician assigned to this tower.</Text>}
      </> : <Field label="Facilities staff ID" value={assigneeId} editable={!busy} onChangeText={setAssignee} />}
      <Text style={styles.muted}>Priority</Text>
      <View style={styles.row}>
        {(['LOW', 'NORMAL', 'HIGH', 'URGENT'] as const).map(value => <Choice key={value} label={priorities[value]}
          selected={value === priority} disabled={busy} onPress={() => setPriority(value)} />)}
      </View>
      <SpecularButton label="Assign repair" disabled={busy || !eligible} onPress={() => run(async () => {
        if (typeof staff === 'function' && !staff().some(person => person.id === assigneeId)) {
          throw new DeskMessage('This technician is no longer assigned to the tower. Check the current duty.');
        }
        await submit(shift, 'assignServiceRequest', job.id,
          { id: job.id, expectedVersion: job.version, priority, assigneeId }, assign);
        close();
        return 'Repair assigned to Facilities.';
      })} />
    </View>
  );
}

function RequestDetail({ id, close }: { id: string; close(): void }) {
  const shift = useDesk();
  const preview = useContext(DeviceContext)?.previewPhoto;
  const feedback = useOperationalAuthority().permissions.includes(operations.getRatingSummary.permission);
  const { busy } = useActions();
  const query = useGetServiceRequest({ id });
  const job = query.data;
  return (
    <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="handled">
      <View style={styles.card}>
        <Choice label="Back to overview" disabled={busy} onPress={close} />
        <ReadState query={query}>
          {job && (job.id !== id || job.towerId !== shift.scope.resource
            ? <Text style={styles.warn}>Request unavailable for this tower.</Text>
            : <>
              <Text style={styles.heading}>{job.title}</Text>
              <Text style={styles.muted}>{job.locationId} · {state[job.state]} · Due {time(job.dueAt)}</Text>
              <Text style={styles.text}>{job.details}</Text>
              {!!job.photoRef && (preview?.(job.photoRef) ??
                <Text style={styles.muted}>Request photo unavailable on this duty.</Text>)}
              {!!job.assigneeId && <Text style={styles.muted}>Assigned to {job.assigneeId}</Text>}
              {!!job.progress && <Text style={styles.text}>{job.progress}</Text>}
              {job.state === 'CLOSED'
                ? <><Text style={styles.ok}>{job.resolution}</Text>
                  {!!job.repairPhotoRef && (preview?.(job.repairPhotoRef) ??
                    <Text style={styles.muted}>Repair photo unavailable on this duty.</Text>)}
                  {feedback && <Feedback id={id} />}</>
                : <Assignment key={job.version} job={job} close={close} />}
            </>)}
        </ReadState>
      </View>
    </ScrollView>
  );
}

function Reservation({ booking }: { booking: Booking }) {
  return (
    <View style={styles.card}>
      <Text style={styles.heading}>{booking.label}</Text>
      <Text style={styles.muted}>{time(booking.startsAt)} – {time(booking.endsAt)}</Text>
      <Text style={booking.overdue ? styles.warn : styles.ok}>
        {booking.overdue ? 'Overdue' : 'Confirmed'} · {booking.owner === 'LEGACY' ? 'Legacy booking' : 'Campus booking'}
      </Text>
    </View>
  );
}

export function Lobby() {
  const shift = useDesk();
  const { busy, run } = useActions();
  const { width, fontScale } = useWindowDimensions();
  const [id, open] = useState<string>();
  const [overdueOnly, filter] = useState(false);
  const jobsPage = usePages();
  const bookingsPage = usePages();
  const jobs = useListServiceRequests({ openOnly: false, cursor: jobsPage.cursor });
  const bookings = useListTowerBookings({ id: shift.scope.resource, cursor: bookingsPage.cursor });
  const split = width / Math.max(1, fontScale) >= 740;
  const visible = jobs.data?.requests.filter(job => job.towerId === shift.scope.resource && (!overdueOnly || job.overdue)) ?? [];
  const pageControls = jobsPage.controls(jobs.data?.nextCursor);
  if (id) return <RequestDetail id={id} close={() => open(undefined)} />;
  return (
    <>
      <View style={[styles.row, { marginBottom: 14 }]}>
        <Text accessibilityRole="header" style={[styles.heading, styles.grow]}>Tower overview</Text>
        <Choice label="Refresh" disabled={busy} onPress={() => run(async () => {
          await Promise.all([jobs.refetch(), bookings.refetch()]);
          return 'Tower overview refreshed.';
        })} />
      </View>
      <View style={{ flex: 1, flexDirection: split ? 'row' : 'column', gap: 24 }}>
        <View style={[styles.stack, (split || visible.length > 0) && { flex: 1.3 }]}>
          <View style={styles.row}>
            <Text style={[styles.kicker, styles.grow]}>Service requests</Text>
            <Choice label="Overdue only" selected={overdueOnly} disabled={busy} onPress={() => filter(!overdueOnly)} />
          </View>
          <ReadState query={jobs}>
            {!visible.length ? <>
              <Text accessibilityLiveRegion="polite" style={styles.muted}>
                {overdueOnly ? 'No overdue requests on this page.' : 'No requests in this tower.'}
              </Text>
              {pageControls}
            </> : <FlashList nestedScrollEnabled data={visible} keyExtractor={job => job.id} ListFooterComponent={pageControls}
              renderItem={({ item }) => <View style={styles.card}>
                <Text style={styles.heading}>{item.title}</Text>
                <Text style={styles.muted}>{item.locationId} · {priorities[item.priority]} · {state[item.state]}</Text>
                {item.overdue && <Text style={styles.warn}>Overdue · Due {time(item.dueAt)}</Text>}
                <Choice label="View request" name={'View request ' + item.title} disabled={busy} onPress={() => open(item.id)} />
              </View>} />}
          </ReadState>
        </View>
        <View style={[styles.stack, (split || !!bookings.data?.items.length) && { flex: 1 }]}>
          <Text style={styles.kicker}>Bookings</Text>
          <ReadState query={bookings} empty={bookings.data?.items.length ? undefined : 'No confirmed bookings.'}>
            <FlashList nestedScrollEnabled data={bookings.data?.items ?? []} keyExtractor={booking => booking.bookingId}
              renderItem={({ item }) => <Reservation booking={item} />}
              ListFooterComponent={bookingsPage.controls(bookings.data?.nextCursor)} />
          </ReadState>
        </View>
      </View>
    </>
  );
}

function Conversation({ id, close }: { id: string; close(): void }) {
  const shift = useDesk();
  const device = useContext(DeviceContext);
  const { busy, run } = useActions();
  const pages = usePages();
  const history = useGetHelpHistory({ id, cursor: pages.cursor });
  const [body, change] = useState('');
  const reply = useReplyToHelpCase();
  const resolve = useResolveHelpCase();
  const thread = history.data?.helpCase;

  function send(final: boolean) {
    if (!thread || thread.id !== id || thread.state !== 'OPEN') return;
    run(async () => {
      if (!device) throw new DeskMessage('Secure messaging is unavailable. Contact the shift lead.');
      const input = { id, expectedVersion: thread.version, messageRef: device.newMessageRef() };
      if (final) await submit(shift, 'resolveHelpCase', id, { ...input, resolution: body }, resolve);
      else await submit(shift, 'replyToHelpCase', id, { ...input, body }, reply);
      change('');
      return final ? 'Help case resolved.' : 'Reply sent.';
    });
  }

  return (
    <>
      <Choice label="Back to help desk" onPress={close} disabled={busy} />
      <ReadState query={history}>
        {thread?.id === id && <>
          <Text style={[styles.heading, { paddingVertical: 12 }]}>{thread.subject}</Text>
          <FlashList nestedScrollEnabled data={history.data?.messages ?? []} keyExtractor={m => m.id} renderItem={({ item }) =>
            <View style={styles.card}>
              <Text style={styles.kicker}>{item.sender === 'LOBBY' ? 'Lobby' : 'Requester'} · {time(item.sentAt)}</Text>
              <Text style={styles.text}>{item.body}</Text>
            </View>} ListFooterComponent={pages.controls(history.data?.nextCursor)} />
          {thread.state === 'OPEN' ? <View style={styles.card}>
            <Field label="Reply or resolution" value={body} onChangeText={change} multiline editable={!busy} />
            <View style={styles.row}>
              <Choice label="Reply" disabled={busy || !body.trim()} onPress={() => send(false)} />
              <Choice label="Resolve case" disabled={busy || !body.trim()} onPress={() => send(true)} />
            </View>
          </View> : <Text style={styles.ok}>Resolved</Text>}
        </>}
      </ReadState>
    </>
  );
}

export function HelpDesk() {
  const pages = usePages();
  const [selected, open] = useState<string>();
  const cases = useListHelpCases({ cursor: pages.cursor });
  if (selected) return <Conversation id={selected} close={() => open(undefined)} />;
  return (
    <ReadState query={cases} empty={cases.data?.cases.length ? undefined : 'No help cases in this tower.'}>
      <FlashList nestedScrollEnabled data={cases.data?.cases ?? []} keyExtractor={c => c.id} ListFooterComponent={pages.controls(cases.data?.nextCursor)}
        renderItem={({ item }) => <View style={styles.card}>
          <Text style={styles.kicker}>{item.channel} · {item.state}</Text>
          <Text style={styles.heading}>{item.subject}</Text>
          <Choice label="Open conversation" name={'Open conversation ' + item.subject} onPress={() => open(item.id)} />
        </View>} />
    </ReadState>
  );
}
