import { Contact, Radio, ScanLine } from 'lucide-react-native';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { operations, type Input, type Output } from '@rmz/contracts';
import { SpecularButton, SpringPressable } from '@rmz/mobile-design-system';
import { useGetParkingAvailability, useGetParkingSession, useIdentifyParkingVehicle, useListParkingBays, useListParkingSessions,
  useListValetDropoffs, useOpenParkingSession, useQuerySession, useReleaseParking, useRequestParkingExit,
  useValidateCampusPass } from '@rmz/query-hooks';
import type { Desk } from './actions';
import type { Proof } from './device';
import { Settlement, type Ticket } from './settlement';
import { colors, Notice, Panel, QueuePage, radii, Retry, stroke, ui } from './surface';
import { Offer, ValetQueue } from './valet';

type Match = Output<'identifyParkingVehicle'>;
type Selection = { proof?: Proof; match?: Match; ticketId?: string; version?: number };
type ReleaseReason = Input<'releaseParking'>['reason'];

export function Availability() {
  const { data, refetch, isError, isFetching } = useGetParkingAvailability({});
  return (
    <Panel title="Tenant capacity">
      {isError ? <Retry refresh={refetch} /> : !data ? <Notice>Checking availability…</Notice> : (
        <>
          <View style={[ui.row, ui.capacity]}>
            <View style={ui.stretch}>
              <Text style={ui.count}>{data.fixedUsed} / {data.fixedQuota}</Text>
              <Text style={ui.measure}>Fixed bays used</Text>
            </View>
            <View style={ui.stretch}>
              <Text style={ui.count}>{data.flexibleUsed} / {data.flexibleQuota}</Text>
              <Text style={ui.measure}>Flexible bays used</Text>
            </View>
          </View>
          {data.levels.map(level => (
            <View key={level.level} style={[ui.row, ui.level]}>
              <Text style={ui.sign}>{level.level}</Text>
              <Text style={[ui.note, ui.stretch]}>{level.fixedFree} fixed · {level.flexibleFree} flexible free</Text>
            </View>
          ))}
          {!data.levels.length && <Notice>No levels assigned. Check the facility with your supervisor.</Notice>}
          <Notice>Updated {new Date(data.asOf).toLocaleTimeString()}</Notice>
          <SpecularButton label="Refresh capacity" tone="secondary" disabled={isFetching}
            onPress={() => void refetch().catch(() => {})} />
        </>
      )}
    </Panel>
  );
}

function Bays({ desk, proof, match, confirmed }: {
  desk: Desk; proof: Proof; match: Match; confirmed(ticket: Ticket): void;
}) {
  const [cursor, page] = useState<string>();
  const [choice, choose] = useState<string>();
  const { data, isError, refetch, isFetching } = useListParkingBays({ cursor });
  const entry = useOpenParkingSession();
  const mode = desk.authority.role === 'valet' ? 'VALET' : 'SELF';
  if (isError) return <Retry refresh={refetch} />;
  if (!data) return <Notice>Checking open bays…</Notice>;
  const free = data.bays.filter(bay => !bay.occupied && (!bay.fixedVehicleId || bay.fixedVehicleId === match.vehicleId));
  const selected = free.find(bay => bay.id === choice);
  function next(nextCursor?: string) {
    page(nextCursor);
    choose(undefined);
  }
  return (
    <>
      <Notice>Check the plate and campus identity. Select a fixed bay only for its assigned vehicle.</Notice>
      <QueuePage items={free} row={bay => (
        <SpringPressable key={bay.id} radius={radii.button} style={[ui.row, ui.option, selected === bay && ui.selected]}
          accessibilityState={{ selected: selected === bay }} disabled={desk.busy}
          accessibilityLabel={'Select bay ' + bay.id + ' on ' + bay.level} onPress={() => choose(bay.id)}>
          <Text style={[ui.text, selected === bay && ui.selectedLabel]}>{bay.id} · {bay.level}</Text>
          <Text style={[ui.note, selected === bay && ui.selectedLabel]}>{bay.pool === 'FIXED' ? 'Fixed' : 'Flexible'}</Text>
        </SpringPressable>
      )} />
      {!free.length && <Notice>No open bays on this page. Check other levels or refresh availability.</Notice>}
      <View style={ui.row}>
        {cursor && <SpecularButton tone="secondary" disabled={desk.busy} label="First bays"
          onPress={() => next()} />}
        {data.nextCursor && <SpecularButton tone="secondary" disabled={desk.busy}
          label="More bays" onPress={() => next(data.nextCursor)} />}
        <SpecularButton tone="secondary" disabled={isFetching || desk.busy} label="Refresh bays"
          onPress={() => void refetch().catch(() => {})} />
      </View>
      <SpecularButton label={mode === 'VALET'
        ? desk.equipment.pinOnRequest ? 'Take valet custody' : 'Take custody and issue PIN' : 'Confirm entry'}
        disabled={!selected || desk.busy || isFetching} onPress={() => {
          if (selected) void desk.command('openParkingSession', match.vehicleId, entry,
            { proof, vehicleId: match.vehicleId, bayId: selected.id, mode }, confirmed,
            () => { choose(undefined); void refetch().catch(() => {}); });
        }} />
    </>
  );
}

const state = {
  PARKED: 'Bay occupied', EXIT_REQUESTED: 'Exit requested',
  EXIT_AUTHORISED: 'Exit authorised', EXITED: 'Departure verified',
};
const payer = { EMPLOYEE: 'Employee', HOST: 'Host', VISITOR: 'Visitor' };

function ParkingRecord({ desk, selection, id, confirmed }: {
  desk: Desk; selection: Selection; id: string; confirmed(ticket: Ticket): void;
}) {
  const [reason, select] = useState<ReleaseReason>();
  const exit = useRequestParkingExit();
  const release = useReleaseParking();
  const { data, refetch, isError, isFetching } = useGetParkingSession({ id }, {
    // The valet loses read access at handback, before the command refreshes active queries.
    enabled: desk.returning !== id,
    poll: { kind: desk.authority.role === 'valet' ? 'handover' : 'arrival',
      terminal: record => record.state === 'EXITED' && record.settlement.state === 'SETTLED' },
  });
  if (isError || (data && (data.id !== id || data.version < (selection.version ?? 0)))) return <Retry refresh={refetch} />;
  if (!data) return <Notice>Checking parking session…</Notice>;
  const { proof } = selection;
  const parked = data.state === 'PARKED';
  const returned = data.service.mode === 'SELF' || data.service.custody.state === 'RETURNED';
  const attendant = desk.authority.role === 'parking';
  const basis = { id, expectedVersion: data.version };
  const pending = data.state === 'EXIT_REQUESTED' && data.settlement.state === 'PENDING';
  return (
    <>
      <Text style={ui.heading}>{state[data.state]} · {data.bayId}</Text>
      <Notice>Level {data.level} · {payer[data.payer]} pays</Notice>
      {data.service.mode === 'VALET' && !returned && (attendant ? (
        <Notice>Valet custody is open. A verified return is required before exit.</Notice>
      ) : data.service.custody.handoverId ? (
        <Notice>Handover offered. Keep the keys until the incoming valet accepts.</Notice>
      ) : (
        <>
          <Notice>{data.service.custody.state === 'REQUESTED'
            ? 'Return requested. Verify the owner PIN in retrievals.'
            : desk.equipment.pinOnRequest ? 'Keys in custody. The owner receives a PIN after requesting return and valet readiness.'
              : 'Owner PIN issued. Keep the keys secure until a verified return.'}</Notice>
          <Offer key={data.version} desk={desk} record={data} complete={confirmed} />
        </>
      ))}
      <Settlement value={data.settlement} />
      {data.exitedAt && <Notice>Departed {new Date(data.exitedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST</Notice>}
      {attendant && parked && returned && (proof && desk.can('requestParkingExit') ? (
        <SpecularButton label="Request exit and automatic fee" disabled={desk.busy || isFetching}
          onPress={() => void desk.command('requestParkingExit', id, exit, { ...basis, proof }, confirmed)} />
      ) : <Notice>Use a fresh exit reading at the lane.</Notice>)}
      {attendant && pending && returned && (desk.can('releaseParking') ? (
        <>
          <Notice>Only release under an approved exception. The original payment stays open.</Notice>
          <View style={ui.row}>
            {(['PENDING_CONFIRMATION', 'PROVIDER_TIMEOUT'] as const).map(option => (
              <SpecularButton key={option} style={ui.stretch} selected={option === reason} disabled={desk.busy}
                label={option === 'PROVIDER_TIMEOUT' ? 'Provider timeout' : 'Awaiting confirmation'}
                onPress={() => select(option)} />
            ))}
          </View>
          <SpecularButton label="Record exception and release" disabled={!reason || desk.busy || isFetching}
            onPress={() => {
              if (reason) void desk.command('releaseParking', id, release, { ...basis, reason }, confirmed);
            }} />
        </>
      ) : <Notice>Hold the vehicle. Only an authorised supervisor can approve a pending release.</Notice>)}
      {data.state === 'EXIT_AUTHORISED' && <Notice>The bay stays occupied until departure is verified.</Notice>}
      <SpecularButton label="Check current status" tone="secondary" disabled={desk.busy || isFetching}
        onPress={() => void refetch().catch(() => {})} />
    </>
  );
}

function Sessions({ desk, open }: { desk: Desk; open(record: Ticket): void }) {
  const [cursor, page] = useState<string>();
  const query = useListParkingSessions({ cursor });
  if (query.isError) return <Retry refresh={query.refetch} />;
  if (!query.data) return <Notice>Checking assigned sessions…</Notice>;
  const { sessions, nextCursor } = query.data;
  return <>
    {!sessions.length && <Notice>No parking sessions for this duty.</Notice>}
    <QueuePage items={sessions} row={record => <View key={record.id} style={ui.strip}>
      <Text style={ui.text}>{record.vehicleId ?? record.bayId} · {state[record.state]}</Text>
      <Notice>{record.level} · {record.bayId} · {payer[record.payer]} · {record.settlement.state.toLowerCase()}</Notice>
      <SpecularButton label="View session" accessibilityLabel={'View session ' + record.id} tone="secondary"
        disabled={desk.busy} onPress={() => open(record)} />
    </View>} />
    {nextCursor && <SpecularButton label="More sessions" disabled={desk.busy} onPress={() => page(nextCursor)} />}
    <SpecularButton label="Refresh sessions" tone="secondary" disabled={desk.busy || query.isFetching}
      onPress={() => { if (cursor) page(undefined); else void query.refetch().catch(() => {}); }} />
  </>;
}

function Dropoffs({ desk, read }: { desk: Desk; read(vehicleId: string, cursor?: string): void }) {
  const [cursor, page] = useState<string>();
  const query = useListValetDropoffs({ cursor }, { poll: { kind: 'handover', terminal: () => false } });
  if (query.isError) return <>
    <Notice>Drop-offs unavailable. Check your valet assignment and connection.</Notice>
    <SpecularButton label="Refresh drop-offs" tone="secondary" disabled={desk.busy || query.isFetching}
      onPress={() => void query.refetch().catch(() => {})} />
  </>;
  if (!query.data) return <Notice>Checking new drop-offs…</Notice>;
  const waiting = query.data.dropoffs.filter(item => item.state === 'REQUESTED');
  return <>
    <Text style={ui.heading}>Valet drop-offs</Text>
    {!waiting.length && <Notice>No drop-offs waiting.</Notice>}
    <QueuePage items={waiting} row={row => <View key={row.id} style={ui.strip}>
      <Text style={ui.text}>{row.vehicleId} · {new Date(row.requestedAt).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })} IST</Text>
      <SpecularButton label={'Check plate for ' + row.vehicleId} disabled={desk.busy} onPress={() => read(row.vehicleId, cursor)} />
    </View>} />
    {cursor && <SpecularButton label="First drop-offs" disabled={desk.busy} onPress={() => page(undefined)} />}
    {query.data.nextCursor && <SpecularButton label="More drop-offs" disabled={desk.busy}
      onPress={() => page(query.data?.nextCursor)} />}
  </>;
}

export function Lane({ desk }: { desk: Desk }) {
  const [selection, set] = useState<Selection>();
  return <>
    {desk.authority.role === 'valet' && desk.can('listValetRequests') && (
      <ValetQueue desk={desk} onReturned={id => set(current => current?.ticketId === id ? undefined : current)} />
    )}
    <Vehicle desk={desk} selection={selection} set={set} />
  </>;
}

function Vehicle({ desk, selection, set }: {
  desk: Desk; selection?: Selection; set(value: Selection | undefined): void;
}) {
  const identify = useIdentifyParkingVehicle();
  const validate = useValidateCampusPass();
  const query = useQuerySession();
  const [showSessions, show] = useState(false);
  const valet = desk.authority.role === 'valet';
  const dropoffs = valet && desk.can('listValetDropoffs');
  const sessions = desk.can('listParkingSessions') && desk.can('getParkingSession');
  const scan = !valet && desk.can('validateCampusPass') && desk.can('getAccessOperationStatus')
    ? desk.equipment.scanPass : undefined;
  function scanEmployee() {
    if (!scan) return;
    void desk.command('validateCampusPass', desk.authority.resource, validate, async () => {
      const input = await scan(desk.authority.resource, desk.shift.signal).catch(() => null);
      if (!input || input.readerId !== desk.authority.resource) {
        if (desk.shift.isCurrent()) desk.report('No verified scan. Try a fresh pass or use a staffed lane reading.');
        return null;
      }
      return input;
    }, result => {
      if (result.purpose !== 'PARKING' || result.kind !== 'EMPLOYEE' || Date.parse(result.expiresAt) <= Date.now()) {
        desk.report('A valid employee parking pass is required.');
        return;
      }
      set({ proof: { method: 'CAMPUS_PASS', validationId: result.validationId } });
    });
  }
  function read(method: Proof['method'], vehicleId?: string, cursor?: string) {
    let evidence: Proof | undefined;
    let expectedVehicle = vehicleId;
    void desk.command('identifyParkingVehicle', desk.authority.resource, identify, async () => {
      // A linked lane uses the last service-issued passage or pending drop-off.
      // A reference never replaces a fresh reading or the service's proof check.
      const observations = desk.equipment.linksPassages ? {
        sessions: sessions ? (await query.read('listParkingSessions', {})).sessions : [],
        dropoffs: dropoffs ? (await query.read('listValetDropoffs', { cursor })).dropoffs : [],
        vehicleId,
      } : undefined;
      if (!desk.shift.isCurrent()) return null;
      const reading = await desk.equipment.observeVehicle(method, desk.authority, desk.shift.signal, observations);
      if (!desk.shift.isCurrent()) return null;
      const proof = reading && 'proof' in reading ? reading.proof : reading;
      if (reading && 'proof' in reading) {
        if (expectedVehicle && expectedVehicle !== reading.vehicleId) {
          desk.report('The reading does not match the selected vehicle.');
          return null;
        }
        expectedVehicle = reading.vehicleId;
      }
      if (!proof || proof.method !== method || !operations.identifyParkingVehicle.input.safeParse({ proof }).success) {
        desk.report(desk.equipment.campusPassUnavailable ? 'No verified reading. Confirm the vehicle and lane.'
          : 'No verified reading. Try another reader or use the same campus pass.');
        return null;
      }
      evidence = proof;
      return { proof };
    }, match => {
      if (expectedVehicle && match.vehicleId !== expectedVehicle) return desk.report('The reading does not match the selected vehicle.');
      set({ match, proof: evidence, ticketId: match.activeSessionId });
    });
  }
  if (!desk.can('identifyParkingVehicle')) return <Notice>Vehicle checks are unavailable for this duty.</Notice>;
  if (!selection) return (
    <Panel title={valet ? 'Receive vehicle' : 'Entry or exit'}>
      {dropoffs && <Dropoffs desk={desk} read={(vehicleId, cursor) => read('PLATE', vehicleId, cursor)} />}
      <Notice>{!scan && desk.equipment.campusPassUnavailable
        ? 'Choose a FASTag or plate reading. Pass verification is unavailable at this lane.'
        : 'Read the vehicle at the lane. If the plate is unclear, use the same campus pass.'}</Notice>
      <SpecularButton label="Read FASTag"
        icon={<Radio color={desk.busy ? colors.muted : colors.onInk} size={22} strokeWidth={stroke.icon} />}
        disabled={desk.busy} onPress={() => read('FASTAG')} />
      <SpecularButton label="Read plate"
        icon={<ScanLine color={desk.busy ? colors.muted : colors.ink} size={22} strokeWidth={stroke.icon} />}
        tone="secondary" disabled={desk.busy} onPress={() => read('PLATE')} />
      {(scan || !desk.equipment.campusPassUnavailable) && <SpecularButton label="Use campus pass"
        icon={<Contact color={desk.busy ? colors.muted : colors.ink} size={22} strokeWidth={stroke.icon} />}
        tone="secondary" disabled={desk.busy} onPress={scan ? scanEmployee : () => read('CAMPUS_PASS')} />}
      {sessions && <SpecularButton label={showSessions ? 'Hide parking sessions' : 'View parking sessions'}
        tone="secondary" disabled={desk.busy} onPress={() => show(!showSessions)} />}
      {sessions && showSessions && <Sessions desk={desk} open={record => set({ ticketId: record.id, version: record.version })} />}
    </Panel>
  );
  const { match, proof, ticketId } = selection;
  const confirmed = (ticket: Ticket) => set({ match, ticketId: ticket.id, version: ticket.version });
  return (
    <Panel title={match ? 'Vehicle ' + match.plateHint : 'Parking session'}>
      {match && <Text style={ui.text}>Campus identity · {match.identityHint}</Text>}
      {scan && !match && proof?.method === 'CAMPUS_PASS' ? (
        <>
          <Notice>Employee pass verified for entry. Check the linked vehicle before choosing a bay.</Notice>
          <SpecularButton label="Check linked vehicle" disabled={desk.busy} onPress={() => {
            void desk.command('identifyParkingVehicle', desk.authority.resource, identify, { proof }, vehicle => {
              if (vehicle.activeSessionId) return desk.report('Vehicle already parked. Use a fresh exit reading.');
              set({ proof, match: vehicle });
            });
          }} />
        </>
      ) : ticketId && desk.can('getParkingSession') ? (
        <ParkingRecord desk={desk} selection={selection} id={ticketId} confirmed={confirmed} />
      ) : !ticketId && proof && match && desk.can('openParkingSession') && desk.can('listParkingBays')
          && desk.can('getParkingSession') ? (
        <Bays desk={desk} proof={proof} match={match} confirmed={confirmed} />
      ) : <Notice>No parking action is available for this assignment. Check with a supervisor.</Notice>}
      <SpecularButton label="Clear vehicle" disabled={desk.busy} tone="secondary"
        onPress={() => { set(undefined); desk.report(''); }} />
    </Panel>
  );
}
