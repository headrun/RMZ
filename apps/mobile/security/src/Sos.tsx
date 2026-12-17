import type { Input, Output } from '@rmz/contracts';
import { useAcceptIncident, useGetIncident, useListIncidentAlerts, useRecordIncidentResponse } from '@rmz/query-hooks';
import { BadgeCheck, MapPin, Siren } from 'lucide-react-native';
import { useContext, useState } from 'react';
import { Text, View } from 'react-native';
import { SecurityDeviceContext } from './device';
import { Action, Loading, Notice, Panel, styles, time } from './ui';
import { usePermission, useTask } from './work';

type Alert = Output<'listIncidentAlerts'>['alerts'][number];
type Response = Input<'recordIncidentResponse'>['response'];
type Targets = { handovers?: readonly { dutyId: string; label: string }[] };
const states = { OPEN: 'Awaiting response', ACKNOWLEDGED: 'Acknowledged', ON_SCENE: 'On scene', CLOSED: 'Closed' };
const outcomes = { RESOLVED: 'Resolved', REFERRED: 'Referred', FALSE_ALARM: 'False alarm' } as const;

function Location({ fix }: { fix: Output<'getIncident'>['location'] }) {
  if (!fix) return <Notice error>Location unavailable. Radio the control room for a landmark or floor.</Notice>;
  const detail = fix.source === 'MANUAL' ? [fix.landmark, fix.floor].filter(Boolean).join(' · ')
    : fix.source === 'INDOOR' ? fix.zoneId + ' · ' + fix.floor
      : fix.latitude + ', ' + fix.longitude + ' · ±' + Math.round(fix.accuracyMetres) + ' m';
  return <View style={styles.rule}>
    <Text style={styles.body}>{detail}</Text>
    <Text style={styles.muted}>{{ MANUAL: 'Reported landmark', INDOOR: 'Indoor location', DEVICE: 'Device location' }[fix.source]}
      {' · '}{time(fix.observedAt)}</Text>
  </View>;
}

function Assignment({ incident, handovers, finish }: Targets & { incident: Alert; finish(message: string): void }) {
  const can = usePermission();
  const query = useGetIncident({ id: incident.incidentId }, { poll: { kind: 'sos', terminal: v => v.state === 'CLOSED' } });
  const mutation = useRecordIncidentResponse();
  const task = useTask();
  const [closing, setClosing] = useState(false);
  const [minimum, setMinimum] = useState(incident.version);
  const { data } = query;
  // A cached assignment from a prior selection must not reveal a location before revalidation.
  if (!data || !query.isSuccess || !query.isFetchedAfterMount) return <Loading {...query} />;
  if (data.incidentId !== incident.incidentId || data.version < Math.max(minimum, incident.version)) {
    return <Notice>Checking the current response…</Notice>;
  }
  const disabled = task.blocked('recordIncidentResponse', data.incidentId);
  function respond(response: Response) {
    if (!data) return;
    void task.run('recordIncidentResponse', data.incidentId, mutation, () => ({
      id: data.incidentId, expectedVersion: data.version, response,
    }), result => {
      if (result.incidentId !== data.incidentId || result.version <= data.version) throw new Error('Response mismatch');
      setMinimum(result.version);
      if (result.state === 'CLOSED') finish('SOS closed · Version ' + result.version);
      return {
        ARRIVE: 'Arrival recorded.', ESCALATE: 'Escalation recorded.',
        OFFER: 'Handover offered. Stay responsible until the next guard accepts.', CLOSE: 'SOS closed.',
      }[response.action];
    });
  }
  return <>
    <Text style={styles.muted}>{states[data.state]} · Level {data.escalationLevel} · Version {data.version}</Text>
    {data.state !== 'CLOSED' && <>
      <Location fix={data.location} />
      {can('recordIncidentResponse') && <>
        <View style={styles.row}>
          {data.state === 'ACKNOWLEDGED' && <Action label="Mark arrival" icon={MapPin} disabled={disabled}
            onPress={() => respond({ action: 'ARRIVE' })} />}
          <Action label="Escalate SOS" tone="urgent" disabled={disabled}
            onPress={() => respond({ action: 'ESCALATE' })} />
        </View>
        {handovers?.map(target => <Action key={target.dutyId} tone="quiet" disabled={disabled}
          label={'Offer handover to ' + target.label}
          onPress={() => respond({ action: 'OFFER', targetDutyId: target.dutyId })} />)}
        {!closing ? <Action label="Close incident" tone="quiet" disabled={disabled} onPress={() => setClosing(true)} />
          : <View style={styles.rule}>
            <Text style={styles.body}>Choose the outcome to close this incident.</Text>
            {(Object.keys(outcomes) as (keyof typeof outcomes)[]).map(outcome =>
              <Action key={outcome} label={outcomes[outcome]} disabled={disabled}
                onPress={() => respond({ action: 'CLOSE', outcome })} />)}
            <Action label="Keep open" tone="quiet" onPress={() => setClosing(false)} />
          </View>}
      </>}
    </>}
    {task.notice}
  </>;
}

export function Sos({ handovers }: Targets) {
  const can = usePermission();
  const device = useContext(SecurityDeviceContext);
  const [cursor, setCursor] = useState<string>();
  const query = useListIncidentAlerts({ limit: 5, cursor }, { poll: { kind: 'sos', terminal: () => false } });
  const mutation = useAcceptIncident();
  const task = useTask();
  const [selected, setSelected] = useState<string>();
  const [closed, setClosed] = useState('');
  const { data } = query;
  function accept(alert: Alert) {
    setClosed('');
    void task.run('acceptIncident', alert.incidentId, mutation, () => ({
      id: alert.incidentId, expectedVersion: alert.version,
    }), result => {
      if (result.incidentId !== alert.incidentId || result.state === 'OPEN') throw new Error('Missing assignment');
      setSelected(result.incidentId);
      return 'SOS accepted · Version ' + result.version;
    });
  }
  return <Panel title="SOS response" icon={Siren} urgent={!!data?.alerts.length}>
    {device?.simulatedOperations && <Notice>Test SOS only. No emergency responders will be dispatched.</Notice>}
    {closed ? <Notice>{closed}</Notice> : task.notice}
    {!data ? <Loading {...query} /> : <>
      {data.alerts.length === 0 && <Notice>No active calls for this shift.</Notice>}
      {data.alerts.map(alert => <View key={alert.incidentId} style={styles.rule}>
        <Text style={styles.heading}>{states[alert.state]} · {time(alert.openedAt)}</Text>
        <Text style={styles.muted}>Incident {alert.incidentId}</Text>
        {selected === alert.incidentId && can('getIncident') ? <>
          <Assignment incident={alert} handovers={handovers} finish={message => { setSelected(undefined); setClosed(message); }} />
          <Action tone="quiet" label="Hide details" onPress={() => setSelected(undefined)} />
        </> : <View style={styles.row}>
          {can('acceptIncident') && can('getIncident') && <Action icon={BadgeCheck}
            label={alert.state === 'OPEN' ? 'Accept SOS' : 'Accept handover'} tone="urgent"
            disabled={task.blocked('acceptIncident', alert.incidentId)} onPress={() => accept(alert)} />}
          {alert.state !== 'OPEN' && can('getIncident') &&
            <Action label="View assignment" tone="quiet" onPress={() => setSelected(alert.incidentId)} />}
        </View>}
      </View>)}
      <View style={styles.row}>
        <Action label="Refresh SOS" tone="quiet" disabled={query.isFetching}
          onPress={() => { if (cursor) setCursor(undefined); else void query.refetch().catch(() => {}); }} />
        {data.nextCursor && <Action label="More calls" tone="quiet" onPress={() => setCursor(data.nextCursor)} />}
      </View>
    </>}
  </Panel>;
}
