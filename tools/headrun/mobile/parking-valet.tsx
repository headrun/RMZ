import { useState } from 'react';
import { Modal, ScrollView, StyleSheet, Text, View } from 'react-native';
import { operations } from '@rmz/contracts';
import { CampusField, campusTheme, SpecularButton } from '../../../packages/mobile-design-system/src/index';
import { ParkingInstallation, type LaneEquipment, type Observations, type VehicleReading } from '../../../apps/mobile/parking-valet/src/device';
import { Desk, type Content } from './duty/Desk';

const commands = {
  [operations.validateCampusPass.permission]: 'sensitive',
  [operations.identifyParkingVehicle.permission]: 'sensitive',
  [operations.openParkingSession.permission]: 'physical',
  [operations.requestParkingExit.permission]: 'physical',
  [operations.releaseParking.permission]: 'physical',
  [operations.offerValetCustody.permission]: 'physical',
  [operations.acceptValetCustody.permission]: 'physical',
  [operations.returnValetVehicle.permission]: 'physical',
  [operations.markValetReady.permission]: 'physical',
  [operations.reconcileEvSession.permission]: 'sensitive',
} as const;

type Reading = Observations & {
  method: 'FASTAG' | 'PLATE';
  valet: boolean;
  hostExample: boolean;
  finish(observationId?: string, vehicleId?: string): void;
};

const member = /^vehicle-m[0-9a-f]{32}$/;
const visitor = /^vehicle-guest-m[0-9a-f]{32}$/;
const assignedVehicle = (id: string) => member.test(id) || visitor.test(id);
const samples = [...'abcdefgh', 'guest', 'guest-late'].map(key => 'vehicle-' + key);
type Direction = 'entry' | 'exit';

// References are scoped by the duty's own reads. The server still verifies
// the observation, vehicle ownership, passage and custody on every command.
function observation(reading: Reading, vehicle: string, direction: Direction) {
  if (reading.vehicleId && reading.vehicleId !== vehicle) return;
  const active = reading.sessions.find(row => row.vehicleId === vehicle && row.state !== 'EXITED');
  const key = vehicle.slice('vehicle-'.length);
  if (direction === 'exit') {
    if (reading.valet || active?.state !== 'PARKED') return;
    return 'exit-' + key + '-' + active.id;
  }
  const requested = reading.dropoffs.find(row => row.vehicleId === vehicle && row.state === 'REQUESTED');
  if (active || (!requested && (reading.vehicleId || (reading.valet && member.test(vehicle))))) return;
  const prior = reading.sessions.find(row => row.vehicleId === vehicle && row.state === 'EXITED');
  const linked = requested ?? prior;
  return 'entry-' + key + (linked ? '-' + linked.id : '');
}

function EmployeeEntry({ reading }: { reading: Reading }) {
  const [input, change] = useState('');
  const id = input.trim();
  const valid = member.test(id) || /^vehicle-[a-h]$/.test(id);
  const proof = valid && observation(reading, id, 'entry');
  return <>
    <CampusField label="Employee vehicle ID" autoComplete="off" autoCapitalize="none" autoCorrect={false}
      value={input} onChangeText={change} placeholder="From Self-parking in the Employee app"
      error={!id ? undefined : !valid ? 'Enter the complete pilot vehicle ID.' : !proof ? 'This vehicle is already parked.' : undefined} />
    <SpecularButton label="Read employee vehicle" disabled={!proof} onPress={() => {
      if (proof) reading.finish(proof, id);
    }} />
  </>;
}

function GuestEntry({ reading }: { reading: Reading }) {
  const [input, change] = useState('');
  const id = input.trim();
  const valid = visitor.test(id);
  const proof = valid && observation(reading, id, 'entry');
  return <>
    <Text style={styles.copy}>{reading.method === 'FASTAG'
      ? 'Guest FASTag simulates a timeout. At exit, release the vehicle to request payment later.'
      : 'For a guest plate reading, ask the guest to pay at exit before checking out.'}</Text>
    <CampusField label="Guest parking reference" autoComplete="off" autoCapitalize="none" autoCorrect={false}
      value={input} onChangeText={change} placeholder="From Parking in the guest visit"
      error={!id ? undefined : !valid ? 'Enter the complete guest parking reference.' : !proof ? 'This vehicle is already parked.' : undefined} />
    <SpecularButton label="Read guest vehicle" disabled={!proof} onPress={() => {
      if (proof) reading.finish(proof, id);
    }} />
  </>;
}

function LanePicker({ reading }: { reading: Reading }) {
  const [direction, choose] = useState<Direction>('entry');
  const close = () => reading.finish();
  const lanes: Direction[] = reading.valet ? ['entry'] : ['entry', 'exit'];
  // Offer only pending handovers or current exits. A first self-entry comes
  // from the employee, without exposing a tenant-wide vehicle directory.
  const observed = reading.valet
    ? reading.dropoffs.filter(row => row.state === 'REQUESTED').map(row => row.vehicleId)
    : direction === 'exit' ? reading.sessions.filter(row => row.state === 'PARKED').map(row => row.vehicleId) : [];
  const members = observed.filter((id): id is string => !!id && assignedVehicle(id));
  const examples = reading.hostExample ? [...samples, 'vehicle-guest-host'] : samples;
  const candidates = [...new Set([...members, ...examples])].filter(id => !reading.vehicleId || id === reading.vehicleId);
  return <Modal transparent onRequestClose={close} visible>
    <ScrollView contentContainerStyle={styles.cover} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets>
      <View style={styles.sheet} accessibilityViewIsModal onAccessibilityEscape={close}>
        <Text accessibilityRole="header" style={styles.title}>Test {reading.method === 'FASTAG' ? 'FASTag' : 'plate'} reading</Text>
        <Text style={styles.copy}>{reading.valet ? 'Confirm the vehicle at drop-off. A parking attendant handles exit.'
          : 'Use the same vehicle for entry and exit. B, D, F and H simulate a payment timeout.'}</Text>
        <View style={styles.row}>
          {lanes.map(lane => <SpecularButton key={lane} onPress={() => choose(lane)}
            selected={direction === lane} style={styles.cell} label={lane === 'entry' ? 'Entry' : 'Exit'} />)}
        </View>
        {!reading.valet && direction === 'entry' && <EmployeeEntry reading={reading} />}
        {!reading.vehicleId && direction === 'entry' && <GuestEntry reading={reading} />}
        {!candidates.length && <Text accessibilityRole="alert" style={styles.copy}>This drop-off is no longer available.</Text>}
        <View style={styles.row}>
          {candidates.map(vehicle => {
            const key = vehicle.slice('vehicle-'.length);
            const proof = observation(reading, vehicle, direction);
            const label = key === 'guest-host' ? 'Visitor · host billed'
              : key === 'guest' ? 'Visitor · pay at exit' : key === 'guest-late'
              ? 'Visitor · pay later' : visitor.test(vehicle) ? 'Guest ••' + key.slice(-6).toUpperCase()
                : member.test(vehicle) ? 'Vehicle ••' + key.slice(-6).toUpperCase() : 'Vehicle ' + key.toUpperCase();
            return <SpecularButton key={vehicle} style={styles.cell} tone="secondary" label={label} disabled={!proof}
              onPress={() => { if (proof) reading.finish(proof, assignedVehicle(vehicle) ? vehicle : undefined); }} />;
          })}
        </View>
        {!reading.vehicleId && <Text style={styles.copy}>Visitor vehicles require an active test visit.</Text>}
        <SpecularButton label="Cancel reading" tone="secondary" onPress={close} />
      </View>
    </ScrollView>
  </Modal>;
}

export default function ParkingValet({ children }: Content) {
  const [reading, show] = useState<Reading>();
  const [equipment] = useState<LaneEquipment>(() => ({
    linksPassages: true, campusPassUnavailable: true, controlsMeter: true, pinOnRequest: true,
    async observeVehicle(method, auth, signal, observations) {
      if (signal.aborted || method === 'CAMPUS_PASS' || !observations || auth.tenant !== 'headrun' ||
        auth.campus !== 'headrun-pilot' || auth.resource !== 'parking-a' || !['parking', 'valet'].includes(auth.role)) return null;
      return new Promise<VehicleReading | null>(resolve => {
        let finished = false;
        const cancel = () => finish();
        function finish(observationId?: string, vehicleId?: string) {
          if (finished) return;
          finished = true;
          signal.removeEventListener('abort', cancel);
          show(undefined);
          if (signal.aborted || !observationId || method === 'CAMPUS_PASS') return resolve(null);
          const proof = { method, observationId };
          resolve(vehicleId ? { vehicleId, proof } : proof);
        }
        signal.addEventListener('abort', cancel, { once: true });
        show({ ...observations, method, finish, valet: auth.role === 'valet',
          hostExample: auth.role === 'parking' && auth.permissions.includes(operations.validateCampusPass.permission) });
      });
    },
  }));
  return <Desk app="parking-valet" commands={commands}
    install={({ adapter, createClient, replacement, scan }, content) =>
      <ParkingInstallation adapter={adapter} createClient={createClient} equipment={{
        ...equipment, scanPass: scan,
        async selectValet(auth, signal) {
          const incoming = replacement();
          if (signal.aborted || !incoming || auth.role !== 'valet' || auth.shiftId === incoming.assignment) return null;
          return { assignmentId: incoming.assignment, label: incoming.label + ' · ' + incoming.assignment };
        },
      }}>
        {content}
        {reading && <LanePicker reading={reading} />}
      </ParkingInstallation>}>
    {children}
  </Desk>;
}

const { colors, spacing, radii, type, stroke } = campusTheme;
const styles = StyleSheet.create({
  cover: { flexGrow: 1, padding: spacing.lg, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.paper },
  sheet: { width: '100%', maxWidth: 480, gap: spacing.lg, backgroundColor: colors.white,
    padding: spacing.xl, borderRadius: radii.hero, borderWidth: stroke.rule, borderColor: colors.rule },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md },
  title: { ...type.heading, color: colors.ink },
  cell: { flexGrow: 1, flexBasis: '42%' },
  copy: { ...type.body, color: colors.muted },
});
