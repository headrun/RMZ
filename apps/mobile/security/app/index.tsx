import { CampusBrand } from '@rmz/mobile-design-system';
import { useOperationalAuthority } from '@rmz/mobile-auth-session';
import { id, type Authority } from '@rmz/contracts/core';
import { useListCampusAlerts } from '@rmz/query-hooks';
import { BellRing, LockKeyhole, Route } from 'lucide-react-native';
import { useContext, useEffect, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';

import { ActiveContext, SecurityDeviceContext, useDuty, type SecurityDevice } from '../src/device';
import { ExpectedVehicles, GateExceptions, PassCheck } from '../src/Gate';
import { ControlRoom } from '../src/Locked';
import { Patrol } from '../src/Patrol';
import { Sos } from '../src/Sos';
import { Action, Loading, Notice, Panel, styles, time } from '../src/ui';
import { Reconciliation, usePermission } from '../src/work';

function Bulletin() {
  const query = useListCampusAlerts({ limit: 5 }, { poll: { kind: 'sos', terminal: () => false } });
  const [now, setNow] = useState(Date.now);
  const messages = query.data?.alerts.filter(alert => Date.parse(alert.expiresAt) > now);
  const expiry = messages?.length ? Math.min(...messages.map(item => Date.parse(item.expiresAt))) : undefined;
  useEffect(() => {
    if (!expiry) return;
    const handle = setTimeout(() => setNow(Date.now()), Math.min(2_147_483_647, Math.max(0, expiry - Date.now())));
    return () => clearTimeout(handle);
  }, [expiry]);
  if (messages && !messages.length) return null;
  return <Panel title="Campus alerts" icon={BellRing} urgent>
    {!messages ? <Loading {...query} /> : messages.map(alert =>
      <View key={alert.broadcastId} style={styles.rule}>
        <Text style={styles.eyebrow}>{alert.kind === 'DRILL' ? 'DRILL' : 'EMERGENCY'} · {time(alert.issuedAt)}</Text>
        <Notice>{alert.message}</Notice>
      </View>)}
  </Panel>;
}

function currentPost(device: SecurityDevice | null, authority: Readonly<Authority>) {
  try {
    const post = device?.assignment?.(authority);
    if (!post || (post.roundId !== undefined && !id.safeParse(post.roundId).success)) return;
    return {
      roundId: post.roundId,
      handovers: post.handovers?.filter(item => id.safeParse(item.dutyId).success && item.label.trim()),
    };
  } catch {
    return undefined;
  }
}

function Post() {
  const session = useDuty();
  const { tenant, campus, resource } = session.scope;
  const can = usePermission();
  const authority = useOperationalAuthority();
  const device = useContext(SecurityDeviceContext);
  const assignment = currentPost(device, authority);
  const response = can('listIncidentAlerts');
  const gate = can('listGateExceptions');
  const vehicles = can('listVehiclePreapprovals');
  const pass = can('validateCampusPass');
  const patrol = can('getPatrolRound');
  return (
    <ScrollView contentContainerStyle={styles.page} stickyHeaderIndices={[0]}>
      <View style={[styles.row, styles.bar]}>
        <CampusBrand label="Security" />
        <Action icon={LockKeyhole} tone="quiet" label="Hand over" onPress={() => { void session.lock('handover'); }} />
      </View>
      <View style={styles.row}>
        <View style={styles.grow}>
          <Text accessibilityRole="header" style={styles.title}>{resource}</Text>
          <Text style={styles.muted}>Guard · {tenant} · {campus} · Shift {session.shiftId}</Text>
        </View>
        <ControlRoom />
      </View>
      <Reconciliation>
        {can('listCampusAlerts') && <Bulletin />}
        {!response && !gate && !pass && !patrol && !vehicles && <Notice error>No guard duties available. Contact your shift lead.</Notice>}
        <View style={[styles.row, styles.columns]}>
          {(response || pass || vehicles) && <View style={styles.column}>
            {response && <Sos handovers={assignment?.handovers} />}
            {pass && <PassCheck />}
            {vehicles && <ExpectedVehicles />}
          </View>}
          {(gate || patrol) && <View style={styles.column}>
            {gate && <GateExceptions />}
            {patrol && (assignment?.roundId ? <Patrol roundId={assignment.roundId} />
              : <Panel title="Patrol round" icon={Route}><Notice error={!assignment}>
                {assignment ? 'No round assigned. Check with your shift lead.'
                  : 'Round assignment unavailable. Contact the control room.'}
              </Notice></Panel>)}
          </View>}
        </View>
      </Reconciliation>
    </ScrollView>
  );
}

export default function SecurityHome() {
  const active = useContext(ActiveContext);
  return active?.isCurrent() ? <Post /> : null;
}
