import { useOperationalAuthority } from '@rmz/mobile-auth-session';
import { useGetPatrolRound, useRecordPatrolCheckpoint } from '@rmz/query-hooks';
import { MapPinCheck, Route } from 'lucide-react-native';
import { useContext } from 'react';
import { Text, View } from 'react-native';
import { SecurityDeviceContext, useDuty } from './device';
import { Action, Loading, Notice, Panel, styles, time } from './ui';
import { usePermission, useTask } from './work';

export function Patrol({ roundId }: { roundId: string }) {
  const session = useDuty();
  const authority = useOperationalAuthority();
  const can = usePermission();
  const query = useGetPatrolRound({ id: roundId });
  const { data } = query;
  const device = useContext(SecurityDeviceContext);
  const mutation = useRecordPatrolCheckpoint();
  const task = useTask();

  function record(checkpointId: string) {
    if (!session.isCurrent() || !data || data.roundId !== roundId || !device?.checkpointProof) return;
    const capture = device.checkpointProof.bind(device);
    void task.run('recordPatrolCheckpoint', roundId, mutation, async () => {
      const proofId = await capture(roundId, checkpointId, session.signal, authority);
      return { proofId, roundId, checkpointId, expectedVersion: data.version };
    }, result => {
      if (result.roundId !== roundId || result.remainingCheckpointIds.includes(checkpointId)) {
        throw new Error('Proof not confirmed');
      }
      return 'Checkpoint recorded · Version ' + result.version;
    });
  }

  return <Panel title="Patrol round" icon={Route}>
    {device?.simulatedOperations && <Notice>Checkpoint verification is simulated. No physical visit is verified.</Notice>}
    {task.notice}
    {!data ? <Loading {...query} /> : data.roundId !== roundId ? <Notice error>Round assignment changed.</Notice>
      : <>
        <Text style={styles.muted}>{roundId} · Due {time(data.dueAt)} · Version {data.version}</Text>
        {data.completedAt ? <Notice>Patrol completed at {time(data.completedAt)}</Notice> : <>
          <Text style={styles.heading}>
            {data.remainingCheckpointIds.length} {data.remainingCheckpointIds.length === 1 ? 'stop' : 'stops'} remaining
          </Text>
          {(!device?.checkpointProof || !can('recordPatrolCheckpoint')) &&
            <Notice error>Checkpoint verification unavailable. Contact the control room.</Notice>}
          {data.remainingCheckpointIds.map(point => <View style={[styles.row, styles.rule]} key={point}>
            <Text style={[styles.body, styles.grow]}>{point}</Text>
            {device?.checkpointProof && can('recordPatrolCheckpoint') &&
              <Action icon={MapPinCheck} label="Verify stop" name={'Verify stop ' + point}
                disabled={task.blocked('recordPatrolCheckpoint', roundId) || query.isFetching}
                onPress={() => record(point)} />}
          </View>)}
        </>}
        <Action label="Refresh round" tone="quiet" disabled={query.isFetching}
          onPress={() => { void query.refetch().catch(() => {}); }} />
      </>}
  </Panel>;
}
