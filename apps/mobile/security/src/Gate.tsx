import type { Output } from '@rmz/contracts';
import { useAdmitPreapprovedVehicle, useCheckInVisitor, useConfirmCampusPassage, useQuerySession, useListGateExceptions, useListVehiclePreapprovals, useResolveVisitorScan,
  useValidateCampusPass } from '@rmz/query-hooks';
import { Car, DoorOpen, RefreshCw, ScanLine, ShieldAlert } from 'lucide-react-native';
import { useContext, useEffect, useState } from 'react';
import { Text, View } from 'react-native';

import { SecurityDeviceContext, useDuty } from './device';
import { Action, Loading, Notice, Panel, styles, time } from './ui';
import { usePermission, useTask } from './work';

type Decision = Output<'validateCampusPass'>;

function Vehicle({ decision, clear }: { decision: Decision; clear(message: string): void }) {
  const session = useDuty();
  const result = useResolveVisitorScan({ id: decision.validationId });
  const mutation = useAdmitPreapprovedVehicle();
  const task = useTask();
  const target = result.data?.target;
  if (!target || !result.isSuccess || !result.isFetchedAfterMount) return <Loading {...result} />;
  if (target.kind !== 'VEHICLE') return <Notice error>Vehicle approval could not be matched.</Notice>;
  async function admit() {
    if (target?.kind !== 'VEHICLE' || Date.parse(decision.expiresAt) <= Date.now()) return;
    const confirmed = await task.run('admitPreapprovedVehicle', target.id, mutation, () => ({
      id: target.id, validationId: decision.validationId, expectedVersion: target.version,
    }), receipt => {
      if (receipt.state !== 'ADMITTED' || receipt.id !== target.id || receipt.kind !== decision.kind
        || receipt.gateId !== session.scope.resource || receipt.version <= target.version) {
        throw new Error('Unconfirmed admission');
      }
      return '';
    });
    if (session.isCurrent() && confirmed !== undefined) {
      clear(confirmed ? 'Vehicle admission confirmed. The reader records the crossing.'
        : 'Admission unconfirmed. Check with the control room before requesting a fresh scan.');
    }
  }
  return <>
    <Text style={styles.body}>Vehicle approval matched for this gate and time.</Text>
    <Action label="Admit vehicle" onPress={admit} disabled={task.blocked('admitPreapprovedVehicle', target.id)} />
    {task.notice}
  </>;
}

export function PassCheck() {
  const session = useDuty();
  const can = usePermission();
  const device = useContext(SecurityDeviceContext);
  const mutation = useValidateCampusPass();
  const confirm = useConfirmCampusPassage();
  const task = useTask();
  const arrivalTask = useTask();
  const query = useQuerySession();
  const checkIn = useCheckInVisitor();
  const [arriving, setArriving] = useState(false);
  const directEntry = can('checkInVisitor') && can('resolveVisitorScan');
  const [decision, setDecision] = useState<Decision>();
  const [status, setStatus] = useState('');
  const reader = session.scope.resource;
  useEffect(() => {
    if (!decision) return;
    const handle = setTimeout(() => {
      if (session.isCurrent()) {
        setDecision(undefined);
        setStatus('Verification expired. Scan the pass again.');
      }
    }, Math.min(2_147_483_647, Math.max(0, Date.parse(decision.expiresAt) - Date.now())));
    return () => clearTimeout(handle);
  }, [decision, session]);
  async function scan() {
    if (!session.isCurrent() || arriving) return;
    let entry: Decision | undefined;
    setDecision(undefined);
    setStatus('');
    await task.run('validateCampusPass', reader, mutation, async () => {
      const observation = await device?.scanPass?.(reader, session.signal);
      if (observation?.readerId !== reader) throw new Error('Unverified reader');
      return observation;
    }, value => {
      if (Date.parse(value.expiresAt) <= Date.now() || !['GATE', 'TURNSTILE', 'VERIFY_ONLY'].includes(value.purpose)) {
        throw new Error('Invalid validation');
      }
      if (value.kind === 'VISITOR' && value.purpose === 'GATE' && directEntry) entry = value;
      else setDecision(value);
      return '';
    });
    if (!entry || !session.isCurrent()) return;
    const { validationId, expiresAt } = entry;
    setArriving(true);
    try {
      // S05 checks the invitation's policy snapshot and designated gate.
      // A valid QR alone never confirms arrival or releases an alert.
      const { target } = await query.read('resolveVisitorScan', { id: validationId });
      if (!session.isCurrent()) return;
      if (target.kind !== 'VISITOR' || Date.parse(expiresAt) <= Date.now()) throw new Error('Unverified visit');
      const submitted = await arrivalTask.run('checkInVisitor', target.memberId, checkIn, () => ({
        id: target.id, memberId: target.memberId, expectedVersion: target.version, validationId,
      }), receipt => {
        if (receipt.id !== target.id || receipt.memberId !== target.memberId || receipt.state !== 'ARRIVED' ||
          receipt.version < target.version) throw new Error('Unverified arrival');
        return '';
      });
      if (submitted && session.isCurrent()) setStatus('Arrival confirmed at this gate.');
    } catch {
      if (session.isCurrent()) setStatus('Gate arrival unconfirmed. Direct the visitor to reception.');
    } finally {
      if (session.isCurrent()) setArriving(false);
    }
  }
  const vehicle = decision?.kind === 'CAB' || decision?.kind === 'COURIER';
  const simulator = device?.simulatePassage;
  const simulated = simulator && decision?.kind === 'EMPLOYEE' && decision.purpose === 'GATE' && can('confirmCampusPassage');
  function crossing(direction: 'IN' | 'OUT') {
    if (!decision || !simulated || !simulator || !session.isCurrent()) return;
    const id = decision.validationId;
    const passageId = simulator(id, direction, session.signal);
    void task.run('confirmCampusPassage', id, confirm, () => {
      if (Date.parse(decision.expiresAt) <= Date.now()) throw new Error('Scan expired');
      return { id, expectedVersion: decision.version, passageId };
    }, result => {
      if (result.passageId !== passageId || result.readerId !== reader || result.direction !== direction ||
        result.purpose !== decision.purpose) throw new Error('Crossing not confirmed');
      setDecision(undefined);
      return 'Simulated ' + (direction === 'IN' ? 'entry' : 'exit') + ' recorded · ' + time(result.occurredAt);
    });
  }
  return <Panel title="Campus pass" icon={ScanLine}>
    {device?.scanPass
      ? <Action label="Scan campus pass" icon={ScanLine} onPress={() => { void scan(); }}
        disabled={task.blocked('validateCampusPass') || arriving || (vehicle && !!decision)} />
      : <Notice error>Reader unavailable. Use the staffed desk for verification.</Notice>}
    {task.notice}
    {directEntry && arrivalTask.notice}
    {status && <Notice>{status}</Notice>}
    {decision && <View style={styles.rule}>
      <Text style={[styles.heading, styles.success]}>{{
        EMPLOYEE: 'Employee', VISITOR: 'Visitor', CAB: 'Cab', COURIER: 'Courier',
      }[decision.kind]} pass verified</Text>
      <Text style={styles.muted}>Valid until {time(decision.expiresAt)} · Version {decision.version}</Text>
      {vehicle && (decision.purpose === 'GATE' && can('resolveVisitorScan') && can('admitPreapprovedVehicle')
        ? <Vehicle decision={decision} clear={message => {
          setDecision(undefined);
          setStatus(message);
        }} />
        : <Notice error>Vehicle admission needs an authorised gate officer.</Notice>)}
      {simulated ? <>
        <Text style={styles.body}>The test pass is valid. Choose one simulated crossing to add it to the employee’s history.</Text>
        <View style={styles.row}>
          <Action label="Simulate entry" disabled={task.blocked('confirmCampusPassage')} onPress={() => crossing('IN')} />
          <Action label="Simulate exit" tone="quiet" disabled={task.blocked('confirmCampusPassage')} onPress={() => crossing('OUT')} />
        </View>
      </> : <Text style={styles.body}>{decision.purpose === 'VERIFY_ONLY' ? 'Verification only. No entry recorded.'
        : 'Only the reader can confirm a crossing.'}</Text>}
      {decision.kind === 'VISITOR' && <Text style={styles.muted}>Direct the visitor to reception for check-in.</Text>}
    </View>}
  </Panel>;
}

const reasons = { DENIED: 'Access denied', EXPIRED: 'Pass expired', UNVERIFIED: 'Verification incomplete' };

export function ExpectedVehicles() {
  const { scope } = useDuty();
  const [cursor, page] = useState<string>();
  const [now, setTime] = useState(Date.now);
  const query = useListVehiclePreapprovals({ cursor }, { poll: { kind: 'arrival', terminal: () => false } });
  const permits = query.data?.permits.filter(permit => permit.gateId === scope.resource &&
    permit.state === 'APPROVED' && Date.parse(permit.endsAt) > now);
  const expiry = permits?.length ? Math.min(...permits.map(item => Date.parse(item.endsAt))) : undefined;
  useEffect(() => {
    if (!expiry) return;
    const timer = setTimeout(() => setTime(Date.now()), Math.min(2_147_483_647, Math.max(0, expiry - Date.now())));
    return () => clearTimeout(timer);
  }, [expiry, now]);
  const when = (instant: string) => new Date(instant).toLocaleString('en-IN',
    { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
  return <Panel title="Expected vehicles" icon={Car}>
    {!permits ? <Loading {...query} /> : <>
      {permits.length ? <Notice>Pre-approval alone cannot admit a vehicle. Check a valid vehicle pass at this gate.</Notice>
        : <Notice>No active cab or courier approvals on this page.</Notice>}
      {permits.map(permit => <View key={permit.id} style={styles.rule}>
        <Text style={styles.heading}>{permit.kind === 'CAB' ? 'Cab' : 'Courier'} · {permit.gateId}</Text>
        <Text style={styles.body}>{when(permit.startsAt)} – {when(permit.endsAt)} IST</Text>
        <Text style={styles.muted}>Permit {permit.id}</Text>
      </View>)}
      <View style={styles.row}>
        <Action label="Refresh approvals" tone="quiet" disabled={query.isFetching}
          onPress={() => { if (cursor) page(undefined); else void query.refetch().catch(() => {}); }} />
        {query.data?.nextCursor && <Action label="More approvals" tone="quiet" onPress={() => page(query.data?.nextCursor)} />}
      </View>
    </>}
  </Panel>;
}

export function GateExceptions() {
  const { scope } = useDuty();
  const [cursor, setCursor] = useState<string>();
  const query = useListGateExceptions({ id: scope.resource, limit: 6, cursor },
    { poll: { kind: 'arrival', terminal: () => false } });
  const { data } = query;
  return <Panel title="Gate exceptions" icon={ShieldAlert}>
    {!data ? <Loading {...query} /> : <>
      <View style={styles.row}>
        <DoorOpen aria-hidden color={styles.success.color} size={22} />
        <Text style={styles.body}>{data.entryCount} {data.entryCount === 1 ? 'entry' : 'entries'} today</Text>
      </View>
      {data.exceptions.length === 0 && <Notice>No exceptions at this post.</Notice>}
      {data.exceptions.map(item => <View key={item.scanId} style={styles.rule}>
        <View style={styles.row}>
          <Text style={[styles.body, styles.grow]}>{reasons[item.reason]}</Text>
          <Text style={styles.muted}>{time(item.at)}</Text>
        </View>
      </View>)}
      <View style={styles.row}>
        <Action label="Refresh gate" tone="quiet" icon={RefreshCw} disabled={query.isFetching}
          onPress={() => { if (cursor) setCursor(undefined); else void query.refetch().catch(() => {}); }} />
        {data.nextCursor && <Action label="More exceptions" tone="quiet" onPress={() => setCursor(data.nextCursor)} />}
      </View>
    </>}
  </Panel>;
}
