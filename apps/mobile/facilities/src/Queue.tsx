import { Text, View } from 'react-native';
import { FlashList } from '@shopify/flash-list';
import { ChevronRight, RefreshCw } from 'lucide-react-native';
import { SpringPressable } from '@rmz/mobile-design-system';
import { useListServiceRequests } from '@rmz/query-hooks';
import type { Output } from '@rmz/contracts';
import { Action, colors, Heading, ReadError, spacing, Status, stroke, styles, success, warning } from './ui';

type Job = Output<'listServiceRequests'>['requests'][number];
const labels = { ASSIGNED: 'Assigned', IN_PROGRESS: 'In progress', CLOSED: 'Closed', OPEN: 'Unassigned' };
const priority = { URGENT: 'Urgent', HIGH: 'High', NORMAL: 'Normal', LOW: 'Low' };

export function Timing({ job }: { job: Job }) {
  const due = new Date(job.dueAt).toLocaleString('en-IN', {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata',
  });
  return (
    <View style={styles.row}>
      <Text style={[styles.badge, { color: job.state === 'CLOSED' ? success :
        job.overdue || job.priority === 'URGENT' ? warning : colors.ink }]}>{labels[job.state]}</Text>
      <Text style={styles.meta}>Job {job.id.slice(-8)}</Text>
      {job.state !== 'CLOSED' && <Text style={styles.meta}>
        {priority[job.priority]} · {job.overdue ? 'Overdue' : 'Due'} {due} IST
      </Text>}
    </View>
  );
}

export function Queue({ tower, selected, select, openOnly, setFilter, pages, setPages }: {
  tower: string; selected?: string; select(id: string): void; openOnly: boolean;
  setFilter(value: boolean): void; pages: string[]; setPages(pages: string[]): void;
}) {
  const queue = useListServiceRequests({ openOnly, cursor: pages.at(-1) }, {
    poll: { kind: 'repair', terminal: () => false },
  });
  const next = queue.data?.nextCursor;
  const denied = queue.data?.requests.some(job => job.towerId !== tower || job.state === 'OPEN');
  const refresh = () => { void queue.refetch().catch(() => {}); };
  return (
    <View style={{ flex: 1, gap: spacing.lg, paddingTop: spacing.lg }}>
      <View style={styles.row}>
        <View style={styles.stretch}><Heading focus={!selected}>My repairs</Heading></View>
        <Action label="Refresh" icon={<RefreshCw size={20} color={colors.ink} strokeWidth={stroke.icon} />}
          disabled={queue.isFetching} onPress={refresh} />
      </View>
      <View style={styles.row}>
        <Action label="Open jobs" selected={openOnly} onPress={() => setFilter(true)} />
        <Action label="All jobs" selected={!openOnly} onPress={() => setFilter(false)} />
      </View>
      {queue.isError ? <ReadError error={queue.error} retry={queue.refetch} /> :
        queue.isPending ? <Status>Checking assignments…</Status> :
        denied ? <Status alert>These jobs do not match your work area. Contact your shift lead.</Status> :
        <FlashList
          key={JSON.stringify([openOnly, pages])}
          data={queue.data?.requests ?? []} keyExtractor={item => item.id} extraData={selected}
          contentContainerStyle={{ paddingBottom: spacing.xxxl }}
          ListEmptyComponent={<View style={styles.panel}>
            <Text style={styles.heading}>{openOnly ? 'No open repairs' : 'No assigned repairs'}</Text>
            <Text style={styles.meta}>Refresh to check for new work in this tower.</Text>
          </View>}
          ListFooterComponent={
            <View style={styles.row}>
              {!!pages.length && <Action label="Previous page" onPress={() => setPages(pages.slice(0, -1))} />}
              {!!next && <Action label="Next page" onPress={() => setPages([...pages, next])} />}
            </View>
          }
          renderItem={({ item }) => (
            <SpringPressable radius={0} onPress={() => select(item.id)}
              accessibilityState={{ selected: selected === item.id }}
              accessibilityHint={'Job ' + item.id.slice(-8)}
              accessibilityLabel={`Open ${item.title}, ${item.locationId}, ${priority[item.priority]} priority, ${labels[item.state]}${item.overdue ? ', overdue' : ''}`}
              style={[styles.panel, styles.item, selected === item.id && styles.selected]}>
              <View style={styles.row}>
                <View style={styles.stretch}>
                  <Text style={styles.heading}>{item.title}</Text>
                  <Text style={styles.meta}>{item.locationId}</Text>
                  <Timing job={item} />
                </View>
                <ChevronRight aria-hidden color={colors.ink} size={22} strokeWidth={stroke.icon} />
              </View>
            </SpringPressable>
          )}
        />}
    </View>
  );
}
