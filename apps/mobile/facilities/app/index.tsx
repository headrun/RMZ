import { CampusBrand } from '@rmz/mobile-design-system';
import { useCallback, useEffect, useRef, useState } from 'react';
import { BackHandler, ScrollView, Text, useWindowDimensions, View } from 'react-native';
import { ArrowRightLeft, Wrench } from 'lucide-react-native';
import { createStore, useStore } from 'zustand';
import { operations } from '@rmz/contracts';
import { useOperationalAuthority, useShiftSession, type Recovery } from '@rmz/mobile-auth-session';
import { useQuerySession } from '@rmz/query-hooks';
import { Queue } from '../src/Queue';
import { Repair } from '../src/Repair';
import type { ActiveShift } from '../src/device';
import { Action, colors, spacing, Status, stroke, styles } from '../src/ui';

function workState() {
  return createStore<{ selected?: string; openOnly: boolean; pages: string[] }>(() => ({
    openOnly: true, pages: [],
  }));
}

function PendingWork({ entries, refresh, open, session }: {
  entries: Recovery[]; refresh(): void; open(id: string): void; session: ActiveShift;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const running = useRef(false);
  const queries = useQuerySession();
  async function reconcile(item: Recovery) {
    if (!session.isCurrent() || running.current) return;
    running.current = true;
    setBusy(true);
    setNotice('');
    try {
      if (item.state === 'committed') {
        const job = await queries.read('getServiceRequest', { id: item.resultRef });
        if (!session.isCurrent()) return;
        if (job.assigneeId !== session.scope.principal || job.towerId !== session.scope.resource ||
            job.id !== item.businessRef || !await item.acknowledge()) throw new Error();
        if (session.isCurrent()) open(job.id);
      } else if (item.state === 'rejected') {
        if (!await item.acknowledge()) throw new Error();
      } else if ('transferToCase' in item && !await item.transferToCase()) throw new Error();
      if (session.isCurrent()) refresh();
    } catch {
      if (session.isCurrent()) setNotice('Unable to resolve this item. Ask your shift lead for help.');
    } finally {
      running.current = false;
      if (session.isCurrent()) setBusy(false);
    }
  }
  if (!entries.length) return null;
  return (
    <ScrollView style={{ maxHeight: '36%' }} contentContainerStyle={styles.section}>
      <Text style={styles.heading}>Saved work</Text>
      {entries.map((item, i) => (
        <View style={styles.inside} key={i}>
          <Status alert>{item.state === 'unavailable' ? 'Unable to verify saved work. Contact your shift lead.' :
            item.state === 'committed' ? 'Your saved update was confirmed.' :
            item.state === 'rejected' ? 'This update was rejected.' :
            item.state === 'revalidate' ? 'We couldn’t verify this update. Request review and check the job again.' :
            item.state === 'pending' ? 'Still checking the submission. Do not repeat it.' :
            'This update needs review by your shift lead.'}</Status>
          {'businessRef' in item && <Text style={styles.meta}>Job {item.businessRef}</Text>}
          {('acknowledge' in item || 'transferToCase' in item) &&
            <Action label={item.state === 'committed' ? 'View confirmed job' :
              item.state === 'rejected' ? 'Acknowledge rejection' : 'Send for staffed review'}
              disabled={busy} onPress={() => void reconcile(item)} />}
        </View>
      ))}
      {!!notice && <Status alert>{notice}</Status>}
      <Action label="Check saved work" onPress={refresh} disabled={busy} />
    </ScrollView>
  );
}

function Work({ session }: { session: ActiveShift }) {
  const authority = useOperationalAuthority();
  const [store] = useState(workState);
  const { selected, pages, openOnly } = useStore(store);
  const [pending, setPending] = useState<Recovery[]>();
  const [revision, revise] = useState(0);
  const { width, fontScale } = useWindowDimensions();
  const wide = width / Math.max(1, fontScale) >= 880;
  const back = useCallback(() => store.setState({ selected: undefined }), [store]);
  const open = (id: string) => { if (session.isCurrent()) store.setState({ selected: id }); };
  const refresh = () => {
    if (session.isCurrent()) {
      setPending(undefined);
      revise(value => value + 1);
    }
  };
  useEffect(() => {
    let interested = true;
    void session.recover().then(result => {
      if (interested && session.isCurrent()) setPending(result);
    }, () => {
      if (interested && session.isCurrent()) setPending([{ state: 'unavailable' }]);
    });
    return () => { interested = false; };
  }, [session, revision]);
  useEffect(() => {
    if (!selected) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      back();
      return true;
    });
    return () => subscription.remove();
  }, [back, selected]);
  const canRead = authority.permissions.includes(operations.listServiceRequests.permission) &&
    authority.permissions.includes(operations.getServiceRequest.permission);
  const blocked = !pending || pending.some(item => item.state === 'unavailable' || item.businessRef === selected);
  return (
    <View style={styles.desk}>
      <View style={styles.header}>
        <View style={styles.stretch}>
          <CampusBrand label="Facilities" />
          <Text style={styles.meta}>{session.scope.campus} · {session.scope.tenant} · {session.scope.resource}</Text>
        </View>
        <Action label="Hand over" icon={<ArrowRightLeft size={20} color={colors.ink} strokeWidth={stroke.icon} />}
          onPress={() => void session.lock('handover')} />
      </View>
      {!canRead ? <Status alert>Your shift does not include repair access. Contact the shift lead.</Status> :
        <>
          {pending ? <PendingWork entries={pending} refresh={refresh} open={open} session={session} /> :
            <Status>Checking for saved work…</Status>}
          <View style={{ flex: 1, flexDirection: wide ? 'row' : 'column', gap: spacing.xxl }}>
            {(wide || !selected) &&
              <Queue tower={session.scope.resource} selected={selected} select={open} openOnly={openOnly}
                setFilter={value => store.setState({ openOnly: value, pages: [], selected: undefined })}
                pages={pages} setPages={next => store.setState({ pages: next, selected: undefined })} />}
            {selected ? <Repair key={selected} requestId={selected} session={session} back={back}
              blocked={blocked} onUnknown={refresh} /> :
              wide && <View style={[styles.stretch, { justifyContent: 'center', alignItems: 'center' }]}>
                <Wrench aria-hidden size={38} color={colors.ink} strokeWidth={stroke.icon} />
                <Text style={styles.heading}>Choose a repair</Text>
                <Text style={styles.meta}>View its location, record progress and attach proof.</Text>
              </View>}
          </View>
        </>}
    </View>
  );
}

export default function Facilities() {
  const session = useShiftSession();
  return session.phase === 'active' && session.isCurrent() && session.scope.role === 'facilities'
    ? <Work key={session.generation} session={session} /> : null;
}
