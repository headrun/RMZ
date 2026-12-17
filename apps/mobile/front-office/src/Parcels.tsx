import { FlashList } from '@shopify/flash-list';
import { useContext, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { operations, type Input, type Output } from '@rmz/contracts';
import { SpecularButton } from '@rmz/mobile-design-system';
import { useAcceptParcelHandover, useCollectParcel, useListParcels, useLogParcel,
  useOfferParcelHandover, useReceiveParcelDraft, useValidateCampusPass } from '@rmz/query-hooks';

import { DeskMessage, submit, useActions } from './actions';
import { DeviceContext, useDesk } from './runtime';
import { Choice, Field, ReadState, styles, time, usePages } from './ui';

type Parcel = Output<'listParcels'>['parcels'][number];

function Receipt({ close }: { close(): void }) {
  const shift = useDesk();
  const { busy, run } = useActions();
  const [consignmentId, consignment] = useState('');
  const assigned = useContext(DeviceContext)?.parcelRecipient;
  const [reference, recipient] = useState('');
  const recipientId = !assigned ? reference : 'id' in assigned ? assigned.id : assigned.parse(reference);
  const [locationId, location] = useState(assigned ? shift.scope.resource : '');
  const log = useLogParcel();
  const disabled = busy || !consignmentId || !recipientId || !locationId;

  function save(action: Input<'logParcel'>['action']) {
    if (!recipientId || disabled) return;
    run(async () => {
      const parcel = await submit(shift, 'logParcel', consignmentId, { consignmentId, recipientId, locationId, action }, log,
        row => row.locationId === locationId && row.release === 'PENDING' && (action === 'RECEIVE'
          ? row.state === 'HELD' && row.custody.state === 'ACCEPTED'
          : row.state === 'DRAFT' && row.custody.state === 'UNASSIGNED'));
      close();
      return parcel.state === 'DRAFT' ? 'Draft saved to the desk queue.' : 'Parcel received. Await employee approval.';
    });
  }

  return (
    <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="handled">
      <View style={styles.card}>
        <Text accessibilityRole="header" style={styles.heading}>Receive a parcel</Text>
        <Text style={styles.muted}>{assigned && 'hint' in assigned ? assigned.hint
          : 'Use the reference on the label and the employee directory ID.'}</Text>
        <Field label="Consignment reference" value={consignmentId} onChangeText={consignment} editable={!busy} />
        {assigned && 'id' in assigned ? <Text style={styles.text}>{assigned.label} · {locationId}</Text>
          : assigned ? <>
            <Field label="Parcel recipient ID" value={reference} onChangeText={recipient} editable={!busy} />
            {!!reference && !recipientId && <Text accessibilityLiveRegion="polite" style={styles.warn}>
              Check the parcel recipient ID with the employee.
            </Text>}
            <Text style={styles.text}>Collection point · {locationId}</Text>
          </> : <>
            <Field label="Employee ID" value={reference} onChangeText={recipient} editable={!busy} />
            <Field label="Collection point" value={locationId} onChangeText={location} editable={!busy} />
          </>}
        <View style={styles.row}>
          <SpecularButton disabled={disabled} label="Confirm receipt" onPress={() => save('RECEIVE')} />
          <Choice disabled={disabled} label="Save draft" onPress={() => save('SAVE_DRAFT')} />
          <Choice disabled={busy} label="Discard" onPress={close} />
        </View>
      </View>
    </ScrollView>
  );
}

function ParcelRow({ item }: { item: Parcel }) {
  const { busy, run } = useActions();
  const shift = useDesk();
  const device = useContext(DeviceContext);
  const reader = device?.reader;
  const ready = !!(reader?.scanRecipient || reader?.verifyRecipient);
  const validate = useValidateCampusPass();
  const incoming = device?.replacement?.();
  const [manual, setAssignment] = useState('');
  const assignment = device?.replacement ? incoming?.assignment : manual;
  const [code, setCode] = useState('');
  const [task, select] = useState<'collect' | 'transfer'>();
  const receive = useReceiveParcelDraft();
  const offer = useOfferParcelHandover();
  const accept = useAcceptParcelHandover();
  const collect = useCollectParcel();
  const change = { id: item.id, expectedVersion: item.version };
  const transfer = item.custody.state === 'OFFERED' ? item.custody.transferId : undefined;
  const held = item.state === 'HELD' && item.custody.state === 'ACCEPTED' &&
    (device?.replacement ? item.mine === true : item.mine !== false);
  const awaitingMe = device?.replacement ? item.awaitingMe === true : item.awaitingMe !== false;
  const approved = held && item.release === 'APPROVED';

  async function verify() {
    // A desk scanner and a dedicated recipient verifier are separate device
    // configurations. Failed scans never fall back to another proof.
    if (!reader?.scanRecipient) return reader?.verifyRecipient?.(item.id, shift.signal).catch(() => null);
    const input = await reader.scanRecipient(item.id, shift.signal).catch(() => null);
    if (!shift.isCurrent() || !input || input.readerId !== shift.scope.resource || input.readerId !== item.locationId) return;
    const decision = await submit(shift, 'validateCampusPass', item.id, input, validate);
    if (decision.kind === 'EMPLOYEE' && decision.purpose === 'RECEPTION' &&
        Date.parse(decision.expiresAt) > Date.now()) return decision.validationId;
  }

  async function release() {
    const pickupCode = code;
    setCode('');
    const recipientProofId = await verify();
    if (!recipientProofId || !shift.isCurrent()) throw new DeskMessage('Recipient not verified. Keep the parcel at the desk.');
    const result = await submit(shift, 'collectParcel', item.id, {
      ...change, recipientProofId, pickupCode, locationId: item.locationId,
    }, collect, value => value.id === item.id && value.version > item.version);
    return 'Collection confirmed at ' + time(result.collectedAt) + '.';
  }

  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <View style={styles.grow}>
          <Text style={styles.kicker}>{item.locationId}</Text>
          <Text style={styles.heading}>Parcel {item.id}</Text>
          {item.custody.state === 'ACCEPTED' && !held && <Text style={styles.muted}>Held by another officer</Text>}
          {held && item.mine && <Text style={styles.muted}>In your custody</Text>}
          {held && <Text style={approved ? styles.ok : styles.warn}>{approved ? 'Employee approved'
            : item.release === 'DECLINED' ? 'Release declined' : 'Awaiting employee approval'}</Text>}
        </View>
        {item.state === 'DRAFT' && <Choice disabled={busy} label="Receive draft" onPress={() => run(async () => {
          await submit(shift, 'receiveParcelDraft', item.id, change, receive);
          return 'Parcel received. Await employee approval.';
        })} />}
        {item.state === 'COLLECTED' && <Text style={styles.ok}>Collected</Text>}
        {transfer && awaitingMe && <Choice disabled={busy} label="Accept custody" onPress={() => run(async () => {
          await submit(shift, 'acceptParcelHandover', item.id, { ...change, transferId: transfer }, accept);
          return 'Custody accepted.';
        })} />}
        {held && !task && (!device?.replacement || incoming) &&
          <Choice disabled={busy} label="Offer handover" onPress={() => select('transfer')} />}
        {approved && !task && <Choice disabled={busy || !ready} label="Collect" onPress={() => select('collect')} />}
      </View>
      {transfer && <Text style={styles.warn}>Release paused until the assigned operator accepts custody.</Text>}
      {approved && !ready && <Text style={styles.warn}>Recipient reader unavailable. Keep this parcel at the desk.</Text>}
      {held && task === 'transfer' && <>
        {incoming ? <Text style={styles.text}>Transfer to {incoming.label} · {incoming.assignment}</Text>
          : device?.replacement ? <Text style={styles.warn}>No eligible replacement. Keep custody.</Text>
            : <Field label="Incoming duty ID" value={manual} onChangeText={setAssignment} editable={!busy} />}
        <Choice label="Send custody offer" disabled={busy || !assignment} onPress={() => run(async () => {
          if (!assignment || device?.replacement && device.replacement()?.assignment !== assignment) {
            throw new DeskMessage('No eligible replacement. Keep custody.');
          }
          await submit(shift, 'offerParcelHandover', item.id, { ...change, incomingAssignmentId: assignment }, offer);
          return 'Handover offered. Wait for acceptance.';
        })} />
      </>}
      {approved && task === 'collect' && <>
        {reader?.scanRecipient && <Text style={styles.muted}>Enter the pickup code, then choose an image of the employee’s current campus QR. Keep the parcel until collection is confirmed.</Text>}
        <Field label="Pickup code" keyboardType="number-pad" secureTextEntry value={code}
          onChangeText={setCode} editable={!busy} />
        <SpecularButton label="Verify recipient and collect" disabled={busy || !ready ||
          !operations.collectParcel.input.shape.pickupCode.safeParse(code).success} onPress={() => run(release)} />
      </>}
      {task && <Choice label="Cancel" disabled={busy} onPress={() => { setCode(''); setAssignment(''); select(undefined); }} />}
    </View>
  );
}

export function Parcels() {
  const { busy } = useActions();
  const device = useContext(DeviceContext);
  const pages = usePages();
  const list = useListParcels({ cursor: pages.cursor }, { poll: { kind: 'handover', terminal: () => false } });
  const [adding, setAdding] = useState(false);
  if (adding && !list.isError) return <Receipt close={() => setAdding(false)} />;
  return (
    <>
      <View style={[styles.row, { marginBottom: 18 }]}>
        <Text style={[styles.heading, styles.grow]}>Parcel custody</Text>
        <SpecularButton label="New parcel" disabled={busy || list.isError} onPress={() => setAdding(true)} />
      </View>
      {device?.replacement &&
        <Text style={styles.muted}>Offer handover before ending this shift. The incoming officer must sign in and accept custody.</Text>}
      <ReadState query={list} empty={list.data?.parcels.length ? undefined : 'No parcels at this desk.'}>
        <FlashList nestedScrollEnabled data={list.data?.parcels ?? []} keyExtractor={row => row.id} keyboardShouldPersistTaps="handled"
          renderItem={({ item }) => <ParcelRow key={item.id + '/' + item.version} item={item} />}
          ListFooterComponent={pages.controls(list.data?.nextCursor)} />
      </ReadState>
    </>
  );
}
