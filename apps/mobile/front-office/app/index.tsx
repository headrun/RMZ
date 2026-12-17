import { CampusBrand, SpecularButton } from '@rmz/mobile-design-system';
import { LockKeyhole } from 'lucide-react-native';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollView, Text, useWindowDimensions, View } from 'react-native';
import { createStore, useStore } from 'zustand';
import { operations } from '@rmz/contracts';
import { useOperationalAuthority, type Recovery } from '@rmz/mobile-auth-session';
import { DeskActions, DeskMessage, useActions } from '../src/actions';
import { Lobby, HelpDesk } from '../src/Lobby';
import { Arrivals } from '../src/Arrivals';
import { Parcels } from '../src/Parcels';
import { Claims } from '../src/Claims';
import { useDesk } from '../src/runtime';
import { Choice, colors, stroke, styles, target } from '../src/ui';

const status = {
  acceptanceRequired: 'Accept the custody offer in the assigned queue before continuing.',
  committed: 'Confirmed by the service. Check the current record.',
  rejected: 'The service rejected this request.',
  revalidate: 'No receipt found. Refer for fresh validation before a new attempt.',
  pending: 'Still checking. Do not repeat this action.',
  ambiguous: 'Outcome unclear. Refer to the shift lead.',
  expired: 'The reference expired. Refer to the shift lead.',
  unavailable: 'Recovery is unavailable. Ask the shift lead to check open work.',
};

function Pending({ records, refresh }: { records: Recovery[] | null; refresh(): Promise<void> }) {
  const { busy, run } = useActions();
  function resolve(action: () => Promise<boolean>) {
    run(async () => {
      if (!await action()) throw new DeskMessage('Could not confirm the update. Please check pending work again.');
      await refresh();
      return 'Pending work updated.';
    });
  }
  return (
    <ScrollView nestedScrollEnabled>
      <View style={styles.card}>
        <Text accessibilityRole="header" style={styles.heading}>Pending work</Text>
        <Text style={styles.muted}>Check interrupted submissions before repeating any action.</Text>
        <Choice label="Check status" disabled={busy} onPress={() => run(async () => { await refresh(); return ''; })} />
        {records === null && <Text style={styles.muted}>Checking work…</Text>}
        {records?.length === 0 && <Text style={styles.text}>No pending work for this duty.</Text>}
      </View>
      {records?.map((entry, i) => <View style={styles.card} key={i}>
        {entry.state !== 'unavailable' && <Text style={styles.heading}>{entry.businessRef}</Text>}
        <Text style={styles.text}>{status[entry.state]}</Text>
        {entry.state === 'committed' && <Text style={styles.muted}>Receipt {entry.resultRef}</Text>}
        {'acknowledge' in entry && <Choice label="Acknowledge" disabled={busy} onPress={() => resolve(entry.acknowledge)} />}
        {'transferToCase' in entry && <Choice label="Refer for review" disabled={busy} onPress={() => resolve(entry.transferToCase)} />}
      </View>)}
    </ScrollView>
  );
}

function Workspace() {
  const shift = useDesk();
  const { busy, dismiss } = useActions();
  const { fontScale } = useWindowDimensions();
  // Keep an independently scrollable viewport for each queue when the masthead,
  // navigation or a live status message wraps on short screens.
  const queueHeight = 8 * target.standard * Math.max(1, fontScale);
  const reception = shift.scope.role === 'reception';
  const { permissions } = useOperationalAuthority();
  const claims = reception && [operations.listItemClaims, operations.getItemClaim,
    operations.listWorkplaceItems, operations.getWorkplaceItem].every(action => permissions.includes(action.permission));
  const tabs = reception ? ['Arrivals', 'Parcels'] : ['Overview', 'Help desk'];
  if (claims) tabs.push('Lost & found');
  const pendingTab = tabs.length;
  const [navigation] = useState(() => createStore<{ tab: number }>(() => ({ tab: 0 })));
  const tab = useStore(navigation, state => state.tab);
  const [records, setRecords] = useState<Recovery[] | null>(null);
  const attempt = useRef(0);

  const refresh = useCallback(async () => {
    const id = ++attempt.current;
    const next = await shift.recover().catch((): Recovery[] => [{ state: 'unavailable' }]);
    if (shift.isCurrent() && attempt.current === id) setRecords(next);
  }, [shift]);

  useEffect(() => { void refresh(); }, [refresh]);

  return (
    <>
      <View style={[styles.row, styles.tabs]}>
        {[...tabs, 'Pending work'].map((item, index) =>
          <Choice key={item} label={item} selected={tab === index} disabled={busy} onPress={() => {
            dismiss();
            navigation.setState({ tab: index });
            if (index === pendingTab) void refresh();
          }} />)}
      </View>
      {!!records?.length && tab !== pendingTab &&
        <Text style={[styles.warn, { marginBottom: 12 }]}>Review interrupted submissions in Pending work.</Text>}
      <View style={[styles.workspace, { minHeight: queueHeight }]}>
        {tab === pendingTab ? <Pending records={records} refresh={refresh} />
          : claims && tab === 2 ? <Claims />
          : reception ? (tab === 0 ? <Arrivals /> : <Parcels />)
            : (tab === 0 ? <Lobby /> : <HelpDesk />)}
      </View>
    </>
  );
}

export default function DeskHome() {
  const shift = useDesk();
  const { scope } = shift;
  return (
    <ScrollView style={styles.page} contentContainerStyle={styles.wrap} keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets>
      <View style={[styles.row, styles.bar]}>
        <CampusBrand label="Front office" />
        <SpecularButton label="End shift" tone="secondary" compact
          icon={<LockKeyhole color={colors.ink} size={20} strokeWidth={stroke.icon} />}
          onPress={() => void shift.lock('handover')} />
      </View>
      <Text accessibilityRole="header" style={styles.title}>{scope.role === 'reception' ? 'Reception' : 'Lobby'}</Text>
      <Text style={styles.muted}>{scope.campus} · {scope.tenant} · {scope.resource}</Text>
      <DeskActions><Workspace /></DeskActions>
    </ScrollView>
  );
}
