import {
  CampusSearch, campusTheme, EditorialPhoto, SpecularButton, SpringPressable,
} from '@rmz/mobile-design-system';
import { useListMyCampusEntries } from '@rmz/query-hooks';
import {
  Accessibility, ArrowUpRight, Bell, Bus, CalendarDays, CarFront, Check, CircleHelp, CreditCard,
  Flower2, Gift, Headphones, History, LayoutGrid, MapPinned, MessagesSquare, Package, ReceiptText,
  ShieldAlert, ShieldCheck, ShoppingBag, Ticket, UserRound, UserRoundPlus, Utensils, Wrench,
} from 'lucide-react-native';
import { useCallback, useState } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';

import type { Tab } from '../../../../apps/mobile/employee/src/navigation';
import { CampusContact } from './Contacts';
import { EmployerReview } from './Review';
import { useCustomerScope } from './Scope';
import { Activity, Today } from './Schedule';
import { campusDate, hourMinute } from './agenda';
import { format, Read, when } from './commerce/shared';
import type { Customer } from './session';
import { Body, Card, ErrorNote, Heading, Link, Note, Stack, Title } from './ui';
import { PassLink, Row, titles, type Open } from './widgets';

const { colors, type, radii, spacing } = campusTheme;

const groups = [
  ['Food & shops', Utensils, ['order', 'retail', 'benefits', 'payments']],
  ['Spaces & wellness', Flower2, ['room']],
  ['Travel & parking', CarFront, ['directions', 'shuttles', 'parking']],
  ['Visitors & parcels', Package, ['invite', 'parcels']],
  ['Events & community', CalendarDays, ['events', 'community']],
  ['Help & support', CircleHelp, ['repairs', 'help', 'lost', 'alerts', 'incidents']],
] as const;
const services = {
  order: [Utensils, 'Café menu, desk delivery and pickup'],
  retail: [ShoppingBag, 'Browse shops and offers'],
  room: [CalendarDays, 'Book a meeting room or court'],
  directions: [MapPinned, 'Map and accessible routes from a landmark'],
  shuttles: [Bus, 'Stops and departure times'],
  parking: [CarFront, 'Vehicles, valet and charging'],
  invite: [UserRoundPlus, 'Invite guests and review arrivals'],
  parcels: [Package, 'Check deliveries at reception'],
  repairs: [Wrench, 'Report an issue and track progress'],
  help: [Headphones, 'Contact the pilot help desk'],
  lost: [CircleHelp, 'Report or claim an item'],
  events: [Ticket, 'Find events and registrations'],
  community: [MessagesSquare, 'Posts, announcements and polls'],
  alerts: [Bell, 'Activity, notices and current safety messages'],
  incidents: [ShieldAlert, 'Review existing test alerts and update your location'],
  benefits: [Gift, 'Vouchers and points'],
  payments: [CreditCard, 'Review charges, refunds and receipts'],
} as const;
function Campus({ open }: { open: Open }) {
  const [query, search] = useState('');
  const [expanded, expand] = useState<string>();
  const term = query.trim().toLowerCase();
  function service(key: keyof typeof services) {
    const [icon, detail] = services[key];
    return <Row key={key} title={titles[key]} detail={detail} icon={icon} go={() => open(key)} />;
  }
  const hits = groups.flatMap(([group, , keys]) => keys.filter(key =>
    [group, titles[key], services[key][1]].join(' ').toLowerCase().includes(term)));
  return (
    <Stack>
      <Title>Campus</Title>
      <CampusSearch label="Find a place or service" value={query} onChangeText={search} autoComplete="off" />
      {!!term ? (
        <View>
          {hits.length ? hits.map(service) : <Body>No services match your search.</Body>}
          <Link label="Clear search" go={() => search('')} />
        </View>
      ) : (
        <View>
          <SpringPressable accessibilityLabel="Open map" onPress={() => open('directions')} style={styles.map}
            radius={radii.card}>
            <EditorialPhoto scene="map" testID="customer-map-photo" />
            <View style={styles.mapLabel}>
              <Text style={styles.rowTitle}>Open map</Text>
              <ArrowUpRight aria-hidden size={21} color={colors.ink} />
            </View>
          </SpringPressable>
          {groups.map(([group, icon, keys]) => (
            <View key={group}>
              <Row title={group} icon={icon} expanded={keys.length === 1 ? undefined : expanded === group}
                go={() => keys.length === 1 ? open(keys[0]) : expand(expanded === group ? undefined : group)} />
              {expanded === group && <View style={styles.group}>{keys.map(service)}</View>}
            </View>
          ))}
        </View>
      )}
    </Stack>
  );
}

const readerNames = new Map([['gate-a', 'Gate A'], ['desk-a', 'Reception A']]);

function Portals() {
  if (Platform.OS !== 'web') return null;
  return <Row title="All portals" icon={LayoutGrid} go={() => window.location.assign('/')} />;
}

export function Entries({ open }: { open: Open }) {
  const [pages, turn] = useState<string[]>([]);
  const { canRequestPass } = useCustomerScope();
  const entries = useListMyCampusEntries({ limit: 12, cursor: pages.at(-1) });
  const { data } = entries;
  const next = data?.nextCursor;
  function refresh() {
    if (pages.length) turn([]);
    else void entries.refetch().catch(() => {});
  }
  return (
    <Stack>
      {entries.isError ? <ErrorNote error={entries.error} /> : !entries.isFetchedAfterMount || !data ?
        <Note>Checking entries…</Note> : data.entries.length ? (
          <View>
            {data.entries.map((item, index) => {
              const day = campusDate(item.occurredAt);
              const name = readerNames.get(item.readerId) ?? format(item.purpose);
              return (
                <View key={item.passageId}>
                  {(!index || day !== campusDate(data.entries[index - 1].occurredAt)) && <Heading>{day}</Heading>}
                  <View style={styles.eligibility}>
                    <Text style={styles.rowTitle}>{hourMinute(item.occurredAt)}</Text>
                    <View style={styles.copy}>
                      <Body>{name}</Body>
                      <Note>{format(item.purpose)} · {item.direction === 'IN' ? 'Entry' : 'Exit'}</Note>
                    </View>
                  </View>
                </View>
              );
            })}
            {next && !pages.includes(next) && <Link label="Older passages" go={() => turn([...pages, next])} />}
          </View>
        ) : <Body>No passages recorded. Showing a pass alone won’t record an entry.</Body>}
      {!!pages.length && <Link label="Newer passages" go={() => turn(pages.slice(0, -1))} />}
      {!entries.isFetching && <Link label="Refresh history" go={refresh} />}
      <Note>Times are shown in IST. Only confirmed passages appear here.</Note>
      <Row title={canRequestPass ? 'Show campus pass' : 'Check pass access'} icon={ShieldCheck}
        go={() => open(canRequestPass ? 'pass' : 'membership')} />
      <Row title="Parking sessions" icon={CarFront} go={() => open('parking')} />
    </Stack>
  );
}

export function PilotInfo({ customer, open }: { customer: Customer; open: Open }) {
  return (
    <Stack>
      <EditorialPhoto scene="campus" style={styles.photo} />
      <Heading>Headrun · Employee</Heading>
      {customer.member && <Body>{customer.member.displayName}</Body>}
      <Body>This is a shared test campus. Use sample details only.</Body>
      <Note>Session valid until {when(customer.expiresAt)}, subject to inactivity.</Note>
      <View>
        <Row title="Campus map" icon={MapPinned} go={() => open('directions')} />
        <Row title="Privacy & data" icon={ShieldCheck} go={() => open('privacy')} />
        <Portals />
      </View>
    </Stack>
  );
}

export function AccessReview({ customer, open }: { customer: Customer; open: Open }) {
  const { employee, canRequestPass } = customer;
  return (
    <Stack>
      <Heading>Headrun · Pilot campus</Heading>
      <Read employee={employee} read={employee.access.membership}>
        {(grant, refresh) => (
          <Card>
            <View accessibilityLiveRegion="polite">
              <Heading>Employee access active</Heading>
              <Body>Verification level {grant.level}</Body>
              {grant.endsAt && <Note>Access valid until {when(grant.endsAt)}</Note>}
            </View>
            <Body>{canRequestPass ? 'You can request a temporary pilot QR.' : 'Your current access does not include a pass.'}</Body>
            <Note>The pilot pass cannot open physical gates.</Note>
            <SpecularButton label="Check status" onPress={refresh} />
          </Card>
        )}
      </Read>
      <EmployerReview customer={customer} />
      <Heading>Need help with entry?</Heading>
      <Body>Visit reception for an identity check or ask your employer’s pilot administrator about a missing campus assignment.</Body>
      <Row title="Contact the help desk" icon={Headphones} go={() => open('help')} />
      <Row title="Directions to reception" icon={MapPinned} go={() => open('directions', 'lobby-a')} />
      <CampusContact desk="reception" />
      {canRequestPass && <SpecularButton label="Show campus pass" onPress={() => open('pass')} />}
    </Stack>
  );
}

function Readiness({ customer, open }: { customer: Customer; open: Open }) {
  const { employee, canRequestPass } = customer;
  const upcoming = useCallback(() => {
    const now = Date.now();
    return employee.visitors.list({
      from: new Date(now).toISOString(), until: new Date(now + 7 * 86_400_000).toISOString(),
    });
  }, [employee]);
  return (
    <View>
      <View style={styles.eligibility}>
        {canRequestPass && <View aria-hidden style={styles.check}><Check size={17} color={colors.ink} /></View>}
        <View style={styles.copy}>
          <Text style={styles.rowTitle}>{canRequestPass ? 'Eligible to request a pilot QR' : 'Pilot QR unavailable'}</Text>
          <Note>Pilot verification · Level {employee.verificationLevel}</Note>
          <Note>Test access only. Physical gates stay closed.</Note>
        </View>
      </View>
      <Row title="Access review" detail={customer.canReview ? 'Request an employer review or check your status' :
        'Check your campus access'} icon={ShieldCheck}
        go={() => open('membership')} />
      {canRequestPass ? (
        <Row title="Other pass formats" icon={ShieldCheck} detail="Simulate NFC and wallet issuance" go={() => open('formats')} />
      ) : (
        <Row title="Contact the help desk" icon={Headphones} detail="Check your campus assignment" go={() => open('help')} />
      )}
      <Read employee={employee} read={upcoming}>
        {({ visits }) => {
          const next = visits.filter(visit => Date.parse(visit.endsAt) > Date.now() &&
            visit.members.some(member => ['EXPECTED', 'ARRIVED', 'PENDING_APPROVAL'].includes(member.state)))
            .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))[0];
          if (!next) return <Row title="Plan a visit" icon={UserRoundPlus} detail="Invite guests to meet you at reception"
            go={() => open('invite')} />;
          const arrived = next.members.some(member => member.state === 'ARRIVED');
          const expected = next.members.some(member => member.state === 'EXPECTED');
          const title = arrived ? 'Your visitor has arrived' : expected ? 'Upcoming visit' : 'Visit awaiting approval';
          const place = next.meetingPlaceId === 'lobby-a' ? 'Tower A lobby · ' :
            next.meetingPlaceId === 'cafe-a' ? 'Courtyard café · ' : '';
          return <Row title={title} icon={UserRoundPlus} detail={place + when(next.startsAt)}
            go={() => open('invite', next.id)} />;
        }}
      </Read>
      <Row title="Directions to reception" detail="Tower A lobby · Ground floor" icon={MapPinned}
        go={() => open('directions', 'lobby-a')} />
    </View>
  );
}

function Profile({ customer, open, signOut, revision }: {
  customer: Customer; open: Open; signOut: () => void; revision: number;
}) {
  return (
    <Stack>
      <Title>Me</Title>
      <View style={styles.profile}>
        <View aria-hidden style={styles.avatar}><UserRound size={43} color={colors.ink} strokeWidth={1.55} /></View>
        <View style={styles.copy}>
          <Heading>{customer.member?.displayName ?? 'Headrun'}</Heading>
          <Note>{customer.member ? 'Headrun · Pilot campus' : 'Employee · Pilot campus'}</Note>
        </View>
      </View>
      <PassLink open={open} compact />
      {customer.parcelRecipientId && (
        <Card>
          <Heading>Parcel recipient ID</Heading>
          <Text selectable style={styles.recipient}>{customer.parcelRecipientId}</Text>
          <Note>Share this ID only with reception when arranging a parcel delivery.</Note>
        </Card>
      )}
      <View>
        <Readiness key={revision} customer={customer} open={open} />
        <Row title={titles.benefits} icon={Gift} go={() => open('benefits')} />
        <Row title={titles.payments} icon={CreditCard} go={() => open('payments')} />
        <Row title={titles.history} icon={History} go={() => open('history')} />
        <Row title="Shops & offers" icon={ShoppingBag} go={() => open('retail')} />
        <Row title="Food & orders" icon={ReceiptText} go={() => open('order')} />
        <Row title="Vehicles" icon={CarFront} go={() => open('parking')} />
        <Row title={titles.incidents} icon={ShieldAlert} go={() => open('incidents')} />
        <Row title="Notifications" icon={Bell} go={() => open('alerts')} />
        <Row title="Privacy & data" icon={ShieldCheck} go={() => open('privacy')} />
        <Row title="Accessibility" icon={Accessibility} go={() => open('accessibility')} />
        <Portals />
      </View>
      <Link label="Sign out" go={signOut} />
    </Stack>
  );
}

export function Pages({ tab, customer, navigate, open, signOut, revision, active }: {
  tab: Tab; customer: Customer; navigate: (next: Tab) => void; open: Open; signOut: () => void; revision: number; active: boolean;
}) {
  switch (tab) {
    case 'home': return <Today customer={customer} active={active} open={open} activity={() => navigate('activity')} revision={revision} />;
    case 'explore': return <Campus open={open} />;
    case 'activity': return <Activity customer={customer} open={open} revision={revision} />;
    case 'profile': return <Profile customer={customer} revision={revision} signOut={signOut} open={open} />;
  }
}

const styles = StyleSheet.create({
  recipient: { ...type.body, color: colors.ink },
  rowTitle: { ...type.label, color: colors.ink },
  copy: { flex: 1, gap: 2 },
  group: { paddingLeft: spacing.xl },
  map: {
    width: '100%', aspectRatio: 1.94, alignItems: 'flex-end', justifyContent: 'flex-end', overflow: 'hidden',
    backgroundColor: colors.subtle, padding: spacing.md, marginBottom: spacing.sm,
  },
  mapLabel: {
    flexDirection: 'row', alignItems: 'center', gap: 3, backgroundColor: colors.paper,
    borderRadius: radii.button, paddingVertical: spacing.sm, paddingHorizontal: spacing.md,
  },
  eligibility: {
    flexDirection: 'row', gap: spacing.lg, alignItems: 'center', paddingVertical: spacing.md,
    borderBottomColor: colors.rule, borderBottomWidth: 1,
  },
  check: {
    width: 28, height: 28, marginHorizontal: 3, borderRadius: radii.pill,
    backgroundColor: colors.lime, alignItems: 'center', justifyContent: 'center',
  },
  profile: { flexDirection: 'row', alignItems: 'center', gap: spacing.lg },
  avatar: { width: 82, height: 82, borderRadius: radii.pill, backgroundColor: colors.mint, alignItems: 'center', justifyContent: 'center' },
  photo: { width: '100%', aspectRatio: 1.85, borderRadius: radii.card },
});
