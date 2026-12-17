import type { Output } from '@rmz/contracts';
import type { Employee } from '@rmz/employee-journeys';
import { campusTheme, SpringPressable } from '@rmz/mobile-design-system';
import { DoorOpen, LockKeyhole, ShowerHead } from 'lucide-react-native';
import { useCallback, useState, type ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Heading, Note, Stack } from '../ui';
import { Choice, Empty, Info, Ledger, Link, Segments, styles } from './presentation';
import { Read, price, when, useExpired } from './shared';

type Slot = Output<'getBookingSlot'>;
const clock = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
const start = (slot: Slot) => clock.format(new Date(slot.startsAt));
const { colors, radii, spacing, target } = campusTheme;

// S11 exposes labelled rooms in this pilot. Only exact, advertised amenities
// participate in a filter. Unknown rooms stay visible under "Any size".
const capacity = (slot: Slot) => Number(slot.label.match(/\b(\d+) seats?\b/i)?.[1] ?? 0);
const features = (slot: Slot) => slot.label.split('·').slice(1).map(part => part.trim());
export function Rooms({ items, children }: { items: Slot[]; children: (item: Slot) => ReactNode }) {
  const [size, setSize] = useState('0');
  const [time, setTime] = useState('');
  const [needs, setNeeds] = useState<string[]>([]);
  const sizes = [...new Set(items.map(capacity).filter(Boolean))].sort((a, b) => a - b);
  const times = [...new Set(items.map(start))].sort();
  const options = ['Screen', 'Whiteboard', 'Step-free'].filter(name => items.some(slot => features(slot).includes(name)));
  const matches = items.filter(slot => capacity(slot) >= Number(size) && (!time || start(slot) === time) &&
    needs.every(name => features(slot).includes(name)));
  return (
    <Stack>
      <Heading>Meeting rooms</Heading>
      {!!sizes.length && (
        <Segments items={[{ value: '0', label: 'Any size' },
          ...sizes.map(n => ({ value: String(n), label: n + '+ seats' }))]} value={size} change={setSize} />
      )}
      {times.length > 1 && (
        <Segments items={[{ value: '', label: 'Any time' }, ...times.map(value => ({ value, label: value }))]}
          value={time} change={setTime} />
      )}
      {!!options.length && (
        <View style={local.options}>
          {options.map(name => {
            const selected = needs.includes(name);
            return (
              <SpringPressable key={name} accessibilityRole="checkbox" accessibilityLabel={name}
                accessibilityState={{ checked: selected }} radius={radii.button}
                style={[local.option, selected && local.checked]}
                onPress={() => setNeeds(selected ? needs.filter(item => item !== name) : [...needs, name])}>
                <Text style={styles.label}>{name}</Text>
              </SpringPressable>
            );
          })}
        </View>
      )}
      {matches.length ? matches.map(children) : (
        <View>
          <Empty icon={DoorOpen} title="No matching rooms" detail="Adjust the time, size or amenities, or try another date." />
          <Link label="Clear filters" press={() => { setSize('0'); setTime(''); setNeeds([]); }} />
        </View>
      )}
    </Stack>
  );
}

export function LockerSize({ item }: { item: Pick<Slot, 'kind' | 'resourceId'> }) {
  if (item.kind !== 'LOCKER') return null;
  const size = item.resourceId === 'locker-l12' ? 'Standard' : item.resourceId === 'locker-l18' ? 'Large' : undefined;
  return size ? <Ledger title="Locker size" value={size} /> : null;
}

type Extra = 'LOCKER' | 'SHOWER';
const accessories = { LOCKER: { icon: LockKeyhole, label: 'Reserve a locker' }, SHOWER: { icon: ShowerHead, label: 'Add a shower' } };
export function Facilities({ employee, session, plan, change, disabled }: {
  employee: Employee; session: Slot; plan: Slot[]; change: (plan: Slot[]) => void; disabled: boolean;
}) {
  const locker = plan.find(slot => slot.kind === 'LOCKER');
  const shower = plan.find(slot => slot.kind === 'SHOWER');
  return (
    <Stack>
      <Heading>Facilities for this visit</Heading>
      <Note>Choose times now. After your gym booking is confirmed, review and reserve each facility separately.</Note>
      {(['LOCKER', 'SHOWER'] as const).map(kind => (
        <Facility key={kind} kind={kind} session={session} employee={employee} disabled={disabled}
          selected={kind === 'LOCKER' ? locker : shower} choose={value => {
            const kept = plan.filter(item => item.kind !== kind);
            change(value ? [...kept, value] : kept);
          }} />
      ))}
      {locker && shower && Date.parse(locker.endsAt) < Date.parse(shower.endsAt) &&
        <Note>Your locker ends before the shower finishes.</Note>}
    </Stack>
  );
}

function Facility({ employee, kind, session, selected, choose, disabled }: {
  employee: Employee; kind: Extra; session: Slot; selected: Slot | undefined; choose: (value?: Slot) => void; disabled: boolean;
}) {
  const [expanded, toggle] = useState(false);
  const read = useCallback(async () => {
    const from = kind === 'LOCKER' ? session.startsAt : session.endsAt;
    const slots = await employee.bookings.slots({ from, kind });
    // Match lockers that start with the gym slot, and showers in the hour after it.
    return slots.items.filter(item => {
      const delta = Date.parse(item.startsAt) - Date.parse(from);
      return item.kind === kind && delta >= 0 && (kind === 'LOCKER' ?
        delta === 0 && Date.parse(item.endsAt) >= Date.parse(session.endsAt) : delta < 3_600_000);
    });
  }, [employee, session, kind]);
  const { icon, label } = accessories[kind];
  return (
    <View style={styles.group}>
      <Info icon={icon}>{kind === 'LOCKER' ? 'Locker' : 'Shower'}</Info>
      {selected && <Ledger title={selected.label} value={when(selected.startsAt, selected.endsAt)} />}
      <Link label={expanded ? 'Hide options' : selected ? 'Change ' + kind.toLowerCase() : label}
        press={() => toggle(!expanded)} disabled={disabled} />
      {expanded && <Read employee={employee} read={read}>
        {items => (
          <View>
            {!items.length && <Note>No matching times for this visit.</Note>}
            {items.map(item => <Option key={item.slotId} slot={item} selected={item.slotId === selected?.slotId}
              disabled={disabled} press={() => { choose(item); toggle(false); }} />)}
          </View>
        )}
      </Read>}
      {selected && <Link label={'Remove ' + kind.toLowerCase()} press={() => choose()} disabled={disabled} />}
    </View>
  );
}

function Option({ slot, selected, press, disabled }: {
  slot: Slot; selected: boolean; press: () => void; disabled: boolean;
}) {
  const started = useExpired(slot.startsAt);
  const unavailable = started || !slot.remaining || slot.availability !== 'PUBLISHED';
  const fee = unavailable ? 'Unavailable' : slot.pricePaise ? price(slot.pricePaise) : 'Free';
  const size = slot.resourceId === 'locker-l12' ? ' · Standard' : '';
  return <Choice label={slot.label + size + ' · ' + start(slot) + ' – ' + clock.format(new Date(slot.endsAt)) + ' · ' + fee}
    active={selected} disabled={disabled || unavailable} select={press} />;
}

const local = StyleSheet.create({
  options: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  option: { padding: spacing.sm, justifyContent: 'center', minHeight: target.minimum, borderRadius: radii.button,
    borderWidth: campusTheme.stroke.rule, borderColor: colors.border },
  checked: { backgroundColor: colors.mint, borderColor: colors.focus },
});
