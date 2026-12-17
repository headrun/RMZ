import { FlashList } from '@shopify/flash-list';
import { ScanLine } from 'lucide-react-native';
import { useContext, useState } from 'react';
import { Text, View } from 'react-native';
import type { Output } from '@rmz/contracts';
import { SpecularButton } from '@rmz/mobile-design-system';
import { useCheckInVisitor, useCheckOutVisitor, useListExpectedVisitors, useQuerySession,
  useValidateCampusPass } from '@rmz/query-hooks';

import { DeskMessage, submit, useActions } from './actions';
import { DeviceContext, useDesk } from './runtime';
import { Choice, colors, ReadState, stroke, styles, time, usePages } from './ui';

type Visit = Output<'listExpectedVisitors'>['visits'][number];
const labels = {
  EXPECTED: 'Expected', PENDING_APPROVAL: 'Awaiting approval', ARRIVED: 'Checked in',
  CHECKED_OUT: 'Checked out', REVOKED: 'Revoked', EXPIRED: 'Expired',
};

// A campus day is midnight to midnight in India. Never use the tablet's time zone.
function campusDay() {
  const istDate = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  const start = Date.parse(istDate + 'T00:00:00+05:30');
  return { from: new Date(start).toISOString(), until: new Date(start + 86_400_000).toISOString() };
}

type Guest = { visit: Visit; member: Visit['members'][number] };
function Member({ visit, member, scan }: Guest & { scan?: () => Promise<string> }) {
  const shift = useDesk();
  const device = useContext(DeviceContext);
  const { busy, run } = useActions();
  const checkout = useCheckOutVisitor();
  const [confirm, setConfirm] = useState(false);
  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <View style={styles.grow}>
          <Text style={styles.kicker}>{time(visit.startsAt)} – {time(visit.endsAt)} IST · {visit.meetingPlaceId}</Text>
          <Text style={styles.heading}>{visit.groupLabel || 'Guest visit'}</Text>
          <Text style={styles.muted}>Guest {member.guestId} · Host {visit.hostId}</Text>
          <Text style={styles.muted}>{visit.arrivalCount} of {visit.totalMembers} arrived</Text>
        </View>
        <Text style={member.state === 'ARRIVED' ? styles.ok : styles.text}>{labels[member.state]}</Text>
        {member.state === 'EXPECTED' && scan && <Choice label="Scan for guest" name={'Scan for ' + member.guestId}
          disabled={busy} onPress={() => run(scan)} />}
        {member.state === 'ARRIVED' && !confirm && <Choice label="Check out" name={'Check out ' + member.guestId}
          disabled={busy} onPress={() => setConfirm(true)} />}
      </View>
      {member.state === 'ARRIVED' && confirm && (
        <View style={styles.row}>
          <Text style={styles.warn}>Checkout ends entry immediately.</Text>
          <Choice label="Cancel" disabled={busy} onPress={() => setConfirm(false)} />
          <Choice label="Confirm checkout" disabled={busy} onPress={() => run(async () => {
            const result = await submit(shift, 'checkOutVisitor', member.memberId,
              { id: visit.id, memberId: member.memberId, expectedVersion: member.version }, checkout,
              value => value.id === visit.id && value.memberId === member.memberId && value.version > member.version);
            device?.visitChanged?.();
            setConfirm(false);
            return 'Checked out at ' + time(result.checkedOutAt) + '.';
          })} />
        </View>
      )}
    </View>
  );
}

export function Arrivals() {
  const shift = useDesk();
  const device = useContext(DeviceContext);
  const reader = device?.reader;
  const { busy, run } = useActions();
  const query = useQuerySession();
  const validate = useValidateCampusPass();
  const checkIn = useCheckInVisitor();
  const pages = usePages();
  const list = useListExpectedVisitors({ ...campusDay(), cursor: pages.cursor },
    { poll: { kind: 'arrival', terminal: () => false } });
  const scanDisabled = busy || !reader || list.isError;
  const members = list.data?.visits.flatMap(visit => visit.members.map(member => ({ visit, member }))) ?? [];

  async function scan(expected?: Guest) {
    const input = await reader?.scanVisitor(shift.signal).catch(() => null);
    if (!input || !shift.isCurrent()) throw new DeskMessage('Scan unavailable. Use the staffed reception reader.');
    if (input.readerId !== shift.scope.resource) {
      throw new DeskMessage('This reader is not assigned to your desk. No check-in recorded.');
    }
    const verified = await submit(shift, 'validateCampusPass', input.scanId, input, validate);
    if (verified.purpose !== 'RECEPTION' || verified.kind !== 'VISITOR' || Date.parse(verified.expiresAt) <= Date.now()) {
      throw new DeskMessage('This pass is not valid for reception. No check-in recorded.');
    }
    const { target } = await query.read('resolveVisitorScan', { id: verified.validationId });
    if (!shift.isCurrent() || target.kind !== 'VISITOR' || Date.parse(verified.expiresAt) <= Date.now()) {
      throw new DeskMessage('A valid visitor pass is required. Scan again.');
    }
    if (expected && (target.id !== expected.visit.id || target.memberId !== expected.member.memberId ||
        target.version !== expected.member.version)) {
      await list.refetch();
      throw new DeskMessage('The scan did not match the selected guest and visit. Review the refreshed list.');
    }
    const result = await submit(shift, 'checkInVisitor', target.memberId, {
      id: target.id, memberId: target.memberId, expectedVersion: target.version, validationId: verified.validationId,
    }, checkIn, value => value.id === target.id && value.memberId === target.memberId && value.state === 'ARRIVED' &&
      (value.version === target.version + 1 || value.version === target.version &&
        members.some(row => row.visit.id === target.id && row.member.memberId === target.memberId &&
          row.member.state === 'ARRIVED' && row.member.version === target.version)));
    device?.visitChanged?.();
    return 'Arrival confirmed at ' + time(result.confirmedAt) + '.';
  }

  return (
    <>
      <View style={[styles.row, { marginBottom: 18 }]}>
        <View style={styles.grow}>
          <Text accessibilityRole="header" style={styles.heading}>Today’s visitors</Text>
          <Text style={styles.muted}>A valid reception scan checks in one guest.</Text>
        </View>
        <SpecularButton label="Scan visitor pass" disabled={scanDisabled}
          icon={<ScanLine size={22} color={scanDisabled ? colors.muted : colors.onInk} strokeWidth={stroke.icon} />}
          onPress={() => run(scan)} />
      </View>
      {!reader && <Text style={styles.warn}>Reader unavailable. Use the staffed reception desk.</Text>}
      <ReadState query={list} empty={members.length ? undefined : 'No expected visitors today.'}>
        <FlashList nestedScrollEnabled data={members} keyExtractor={({ visit, member }) => visit.id + '/' + member.memberId}
          renderItem={({ item }) => <Member key={item.visit.id + '/' + item.member.memberId + '/' + item.member.version}
            {...item} scan={reader ? () => scan(item) : undefined} />}
          ListFooterComponent={pages.controls(list.data?.nextCursor)} />
      </ReadState>
    </>
  );
}
