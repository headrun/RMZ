import type { Output } from '@rmz/contracts';
import { PendingAction, type Employee } from '@rmz/employee-journeys';
import { campusTheme, PassIllustration, SpecularButton, SpringPressable } from '@rmz/mobile-design-system';
import { useGetIncident } from '@rmz/query-hooks';
import { Check, CircleAlert, MapPin, ShieldAlert, Wallet } from 'lucide-react-native';
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import QRCode from 'react-native-qrcode-svg';

import { campusTime } from '../../../../apps/mobile/employee/src/domain/time';
import { useDisplay } from './Display';
import { CampusContact } from './Contacts';
import { Read, useExpired, when } from './commerce/shared';
import { Row, type Open } from './widgets';
import type { Customer } from './session';
import { Body, ErrorNote, errorMessage, Field, Heading, Link, Note, Stack } from './ui';

const { colors, spacing, radii, type } = campusTheme;
const SymbolView = memo(function SymbolView({ value }: { value: string }) {
  const { width, height } = useWindowDimensions();
  const { scale } = useDisplay();
  const extent = Math.floor(Math.max(96, Math.min((width / scale - 64) / 1.3, height * 0.32 / scale, 230)));
  return (
    <View
      accessible accessibilityRole="image" testID="campus-pass-qr"
      accessibilityLabel="Temporary Headrun pilot QR. No physical access."
      style={styles.qr}
    >
      <QRCode value={value} size={extent} ecl="M" color={colors.ink}
        backgroundColor={colors.white} quietZone={Math.ceil(extent * 0.15)} />
    </View>
  );
});

export function Pass({ customer, open }: { customer: Customer; open: Open }) {
  const { employee, pass } = customer;
  const credential = useSyncExternalStore(pass.subscribe, pass.snapshot, pass.snapshot);
  const [now, tick] = useState(Date.now);
  const [error, fail] = useState<unknown>();
  const [attempt, request] = useState(0);

  useEffect(() => {
    let active = true;
    let rotate: ReturnType<typeof setTimeout>;
    const clock = setInterval(() => tick(Date.now()), 1_000);
    async function issue() {
      try {
        const { expiresAt } = await employee.access.showPass();
        if (active) {
          tick(Date.now());
          rotate = setTimeout(issue, Math.max(1_000, Date.parse(expiresAt) - Date.now()));
        }
      } catch (reason) {
        if (active) employee.guard(fail)(reason);
      }
    }
    void issue();
    return () => {
      active = false;
      clearInterval(clock);
      clearTimeout(rotate);
      employee.access.hidePass();
    };
  }, [attempt, employee]);
  const remaining = credential ? Math.ceil((Date.parse(credential.expiresAt) - now) / 1_000) : 0;

  return (
    <View style={styles.pass}>
      <View>
        <Text style={styles.person}>Headrun</Text>
        <Text style={styles.identity}>Employee · Pilot campus</Text>
      </View>
      {credential?.medium === 'ROTATING_QR' && remaining > 0 ? (
        <>
          <SymbolView value={credential.presentationRef} />
          <View style={styles.timer}>
            <View aria-hidden style={styles.dot} />
            <Text style={styles.time} accessibilityRole="timer">Refreshes in {remaining} s</Text>
          </View>
        </>
      ) : error ? (
        <Stack>
          <CircleAlert color={colors.dangerOnInk} size={40} />
          <Text accessibilityRole="alert" style={styles.identity}>{errorMessage(error)}</Text>
          <SpecularButton tone="inverse" label="Request a fresh pass" onPress={() => {
            fail(undefined);
            request(count => count + 1);
          }} />
        </Stack>
      ) : <Text style={styles.time}>Getting a fresh pass…</Text>}
      <View style={styles.drawing} aria-hidden><PassIllustration /></View>
      <SpecularButton tone="inverse" label="Access history" onPress={() => open('history')} />
      {customer.canRequestPass && <SpringPressable style={styles.reception} accessibilityLabel="Other pass formats"
        onPress={() => open('formats')}>
        <Wallet aria-hidden size={20} color={colors.onInk} />
        <Text style={styles.receptionText}>Other pass formats</Text>
      </SpringPressable>}
      <Text style={styles.caption}>For the Headrun pilot scanner only. This code cannot open a physical gate.</Text>
      <SpringPressable style={styles.reception} accessibilityLabel="Directions to reception"
        onPress={() => open('directions', 'lobby-a')}>
        <MapPin aria-hidden size={20} color={colors.onInk} />
        <Text style={styles.receptionText}>Directions to reception</Text>
      </SpringPressable>
    </View>
  );
}

const formats = { NFC: 'NFC', APPLE_WALLET: 'Apple Wallet', GOOGLE_WALLET: 'Google Wallet' } as const;
type Format = keyof typeof formats;

// Exercise the same scoped issuance API as QR. No wallet package or NFC
// transmission is possible in this pilot. Never present the reference.
export function PassFormats({ employee, open }: { employee: Employee; open: Open }) {
  const [receipt, set] = useState<{ medium: Format; expiresAt: string }>();
  const [error, fail] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const expired = useExpired(receipt?.expiresAt);
  useLayoutEffect(() => () => employee.access.hidePass(), [employee]);
  async function evaluate(medium: Format) {
    if (sending.current || employee.signal.aborted) return;
    sending.current = true;
    setBusy(true);
    set(undefined);
    fail(undefined);
    try {
      const result = await employee.access.showPass(medium);
      employee.access.hidePass();
      employee.guard(() => set({ medium, expiresAt: result.expiresAt }))();
    } catch (reason) {
      employee.guard(fail)(reason);
    } finally {
      sending.current = false;
      employee.guard(() => setBusy(false))();
    }
  }
  return (
    <Stack>
      <Heading>Test a pass format</Heading>
      <Body>Check whether the pilot can issue the same campus pass in another format.</Body>
      <Note>Simulation only. This pilot won’t add a wallet pass, transmit by NFC or open a gate.</Note>
      {(Object.keys(formats) as Format[]).map(medium => (
        <SpecularButton key={medium} tone="secondary" disabled={busy} label={'Test ' + formats[medium]}
          onPress={() => { void evaluate(medium); }} />
      ))}
      <View accessibilityLiveRegion="polite">
        {busy && <Body>Checking issuance…</Body>}
        {!!error && <ErrorNote error={error} />}
        {receipt && <Body>{formats[receipt.medium]} · {expired ?
          'Test reference expired' : 'Test reference issued until ' + when(receipt.expiresAt)}</Body>}
      </View>
      <SpecularButton label="Use rotating QR" onPress={() => open('pass')} />
    </Stack>
  );
}

type Incident = Output<'createIncident'>;
export type Dispatch =
  | { kind: 'sending' | 'checking' }
  | { kind: 'failed'; error: unknown }
  | { kind: 'received'; incident: Incident };

export function usePilotSos(employee: Employee) {
  const [status, set] = useState<Dispatch>();
  const sending = useRef(false);
  useEffect(() => {
    // Restore an existing open incident even after a restart. This lookup
    // never gates the one-tap dispatch or silently repeats an earlier POST.
    void employee.access.openIncidents().then(employee.guard(({ alerts }) => {
      const incident = alerts.find(item => item.state !== 'CLOSED');
      if (incident) set(prior => prior ?? { kind: 'received', incident });
    })).catch(() => { /* A failed history read cannot disable emergency access. */ });
  }, [employee]);

  function send() {
    if (sending.current || employee.signal.aborted) return;
    if (status?.kind === 'failed' && status.error instanceof PendingAction) {
      void check(status.error);
      return;
    }
    sending.current = true;
    const result = employee.access.sos();
    set({ kind: 'sending' });
    void result.then(employee.guard(incident => set({ kind: 'received', incident })),
      employee.guard(error => set({ kind: 'failed', error }))).finally(() => { sending.current = false; });
  }

  async function check(error: PendingAction) {
    if (sending.current || employee.signal.aborted) return;
    sending.current = true;
    set({ kind: 'checking' });
    try {
      const { record, outcome } = await employee.access.recoverIncident(error.reference);
      employee.guard(() => {
        if (record) set({ kind: 'received', incident: record });
        else if (outcome.status === 'REJECTED') set({ kind: 'failed', error: new Error() });
        else set({ kind: 'failed', error });
      })();
    } catch {
      employee.guard(() => set({ kind: 'failed', error }))();
    } finally { sending.current = false; }
  }
  return { status, send, check };
}

const incidentUpdates = {
  OPENED: 'Test alert opened', LOCATED: 'Location updated', OFFERED: 'Sent to duty team',
  ACCEPTED: 'Accepted', ESCALATED: 'Escalated', ARRIVED: 'On scene', CLOSED: 'Closed',
};

function useLandmark() {
  const [landmark, setLandmark] = useState('');
  const [floor, setFloor] = useState('');
  return { landmark, setLandmark, floor, setFloor };
}
type Draft = ReturnType<typeof useLandmark>;

function LocationFields({ draft, busy }: { draft: Draft; busy: boolean }) {
  return (
    <>
      <Field label="Pilot landmark" value={draft.landmark} onChangeText={draft.setLandmark}
        maxLength={160} placeholder="For example, East lobby" editable={!busy} />
      <Field label="Floor (optional)" value={draft.floor} onChangeText={draft.setFloor} maxLength={32} editable={!busy} />
    </>
  );
}

const statuses = {
  OPEN: 'Waiting for acknowledgement', ACKNOWLEDGED: 'Acknowledged',
  ON_SCENE: 'On scene', CLOSED: 'Closed',
};

function IncidentStatus({ employee, id, active, draft }: {
  employee: Employee; id: string; active: boolean; draft: Draft;
}) {
  const read = useGetIncident({ id }, {
    enabled: active, poll: { kind: 'sos', terminal: value => value.incidentId !== id || value.state === 'CLOSED' },
  });
  const { landmark, setLandmark, floor, setFloor } = draft;
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [verify, setVerify] = useState(false);
  const incident = read.isFetchedAfterMount && read.isSuccess && read.data?.incidentId === id ? read.data : undefined;

  async function check() {
    try {
      const current = await read.refetch();
      if (current.incidentId !== id) return;
      employee.guard(() => {
        if (verify) setNote('Check the latest location before you submit another update.');
        setVerify(false);
      })();
    } catch { /* A failed check keeps the last uncertain update blocked. */ }
  }

  async function update() {
    if (!active || !incident || incident.state === 'CLOSED' || verify || pending.current || !landmark.trim()) return;
    pending.current = true;
    setBusy(true);
    setNote('');
    try {
      const receipt = await employee.access.landmark(id, incident.version, landmark.trim(), floor.trim() || undefined);
      const latest = await read.refetch();
      if (receipt.incidentId !== id || latest.incidentId !== id || latest.version < receipt.version) {
        throw new Error('Location update unconfirmed');
      }
      employee.guard(() => { setLandmark(''); setFloor(''); setNote('Pilot location updated.'); })();
    } catch {
      employee.guard(() => {
        setVerify(true);
        setNote('Couldn’t confirm the update. Check the incident before trying again.');
      })();
    } finally {
      pending.current = false;
      employee.guard(() => setBusy(false))();
    }
  }

  if (read.isError || (read.isSuccess && read.data?.incidentId !== id)) return (
    <Stack>
      {read.isError ? <ErrorNote error={read.error} /> : <Body>Couldn’t verify this incident.</Body>}
      <SpecularButton label="Check incident" onPress={() => { void check(); }} />
    </Stack>
  );
  if (!incident) return <Body>Checking the incident…</Body>;
  return (
    <Stack>
      <View style={styles.received}>
        <Check aria-hidden color={colors.lime} size={34} />
        <Text style={styles.person}>Test SOS received</Text>
        <Text accessibilityLiveRegion="polite" style={styles.identity}>{statuses[incident.state]}</Text>
        <Text style={styles.light}>Opened at {campusTime(Date.parse(incident.openedAt))} IST</Text>
      </View>
      {incident.history.length > 0 && (
        <View>
          <Heading>Updates</Heading>
          {incident.history.map(item => (
            <View key={item.version} style={styles.update}>
              <View aria-hidden style={styles.node} />
              <View style={styles.flex}>
                <Body>{incidentUpdates[item.event]}</Body>
              </View>
              <Note>{campusTime(Date.parse(item.at))}</Note>
            </View>
          ))}
        </View>
      )}
      <View style={styles.update}>
        <MapPin color={colors.ink} size={24} />
        <View style={styles.flex}>
          <Heading>Test location</Heading>
          <Body>{incident.location?.source === 'MANUAL' ?
            [incident.location.landmark, incident.location.floor].filter(Boolean).join(' · ') :
            incident.location?.source === 'INDOOR' ? 'Indoor location · ' + incident.location.floor :
              incident.location?.source === 'DEVICE' ? 'Last known device location' : 'No current landmark'}</Body>
          {incident.location && <Note>{when(incident.location.observedAt)}</Note>}
        </View>
      </View>
      {incident.state !== 'CLOSED' && (
        <>
          <LocationFields draft={draft} busy={busy} />
          <SpecularButton label={busy ? 'Updating…' : 'Update landmark'} disabled={busy || verify || !landmark.trim()}
            onPress={() => { void update(); }} />
          {!!note && <Text accessibilityLiveRegion="polite" style={styles.note}>{note}</Text>}
          {verify && <SpecularButton label="Check incident" onPress={() => { void check(); }} />}
        </>
      )}
    </Stack>
  );
}

function EmergencyHelp({ employee }: { employee: Employee }) {
  return (
    <View style={styles.warning}>
      <ShieldAlert aria-hidden color={colors.danger} size={29} />
      <View style={[styles.flex, styles.contact]}>
        <Text style={styles.warningTitle}>Test only · No emergency response</Text>
        <Body>{employee.access.staffedHelp}</Body>
        <CampusContact desk="security" />
      </View>
    </View>
  );
}

function PilotSupport({ open }: { open: Open }) {
  return (
    <View>
      <Heading>Non-urgent pilot help</Heading>
      <Note>For test questions only. These actions cannot dispatch emergency help.</Note>
      <Row title="Directions to reception" icon={MapPin} go={() => open('directions', 'lobby-a')} />
      <Row title="Open pilot help desk" go={() => open('help')} />
    </View>
  );
}

// Reviewing an existing alert or a notification never creates an incident.
export function Incidents({ employee, id, active, onPage, open }: {
  employee: Employee; id?: string; active: boolean; onPage: (title: string, back: () => void) => () => void; open: Open;
}) {
  const [selected, select] = useState<string>();
  const [pages, turn] = useState<string[]>([]);
  const chosen = id ?? selected;
  const draft = useLandmark();
  const read = useCallback(() => employee.access.openIncidents({ cursor: pages.at(-1) }), [employee, pages]);
  const { setFloor, setLandmark } = draft;
  useLayoutEffect(() => {
    if (selected) return onPage('Test SOS details', () => {
      select(undefined);
      setLandmark('');
      setFloor('');
    });
  }, [onPage, selected, setFloor, setLandmark]);
  return (
    <Stack>
      <EmergencyHelp employee={employee} />
      {chosen ? <IncidentStatus key={chosen} employee={employee} id={chosen} draft={draft} active={active} /> : (
        <Read key={pages.length} employee={employee} read={read}>
          {({ alerts, nextCursor }, refresh) => (
            <View>
              <Heading>Open test alerts</Heading>
              {!alerts.length && <Body>No open test alerts found.</Body>}
              {alerts.map(item => <Row key={item.incidentId} title={statuses[item.state]} detail={when(item.openedAt)}
                go={() => select(item.incidentId)} />)}
              {nextCursor && !pages.includes(nextCursor) &&
                <Link label="Next alerts" go={() => turn([...pages, nextCursor])} />}
              {!!pages.length && <Link label="Previous alerts" go={() => turn(pages.slice(0, -1))} />}
              <Link label="Check open alerts" go={refresh} />
            </View>
          )}
        </Read>
      )}
      <PilotSupport open={open} />
    </Stack>
  );
}

export function Sos({ employee, dispatch, active, open }: {
  employee: Employee; dispatch: ReturnType<typeof usePilotSos>; active: boolean; open: Open;
}) {
  const { status } = dispatch;
  const draft = useLandmark();
  const pending = status?.kind === 'failed' && status.error instanceof PendingAction ? status.error : undefined;
  return (
    <Stack>
      <EmergencyHelp employee={employee} />
      {status?.kind === 'received' ? (
        <IncidentStatus employee={employee} id={status.incident.incidentId} active={active} draft={draft} />
      ) : pending ? (
        <>
          <Text accessibilityRole="alert" style={styles.warningTitle}>Test SOS unconfirmed</Text>
          <Body>Confirmation is pending. Check the original test alert before starting another.</Body>
          <SpecularButton label="Check alert" onPress={() => { void dispatch.check(pending); }} />
          <Heading>Prepare a location update</Heading>
          <Note>These sample details stay here until you confirm the incident and choose Update landmark.</Note>
          <LocationFields draft={draft} busy={false} />
        </>
      ) : status?.kind === 'failed' ? (
        <>
          <ErrorNote error={status.error} />
          <SpecularButton label="Retry test SOS" tone="danger" onPress={dispatch.send} />
        </>
      ) : <Body>{status?.kind === 'checking' ? 'Checking the original alert…' : 'Sending to the pilot security app…'}</Body>}
      <PilotSupport open={open} />
    </Stack>
  );
}

const styles = StyleSheet.create({
  pass: { flex: 1, gap: spacing.lg },
  person: { ...type.title, color: colors.onInk },
  identity: { ...type.body, color: colors.onInk, fontSize: 19 },
  qr: { alignSelf: 'center', backgroundColor: colors.white, marginTop: spacing.sm },
  timer: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm },
  dot: { width: 12, height: 12, backgroundColor: colors.lime, borderRadius: radii.pill },
  time: { ...type.label, color: colors.onInk, textAlign: 'center' },
  reception: { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm },
  receptionText: { ...type.label, flexShrink: 1, color: colors.onInk, textDecorationLine: 'underline' },
  caption: { ...type.detail, color: colors.mutedOnInk, textAlign: 'center' },
  drawing: { minHeight: 125, aspectRatio: 2.55, marginHorizontal: -22, overflow: 'hidden' },
  warning: { flexDirection: 'row', gap: spacing.md, borderBottomWidth: 1, borderColor: colors.rule, paddingBottom: spacing.md },
  warningTitle: { ...type.label, color: colors.danger, marginBottom: spacing.xs },
  contact: { gap: spacing.sm },
  flex: { flex: 1 },
  received: { backgroundColor: colors.ink, padding: spacing.lg, gap: spacing.sm, borderRadius: radii.card },
  light: { ...type.detail, color: colors.mutedOnInk },
  update: { flexDirection: 'row', gap: spacing.md, alignItems: 'center', paddingVertical: spacing.sm },
  node: { backgroundColor: colors.lime, borderRadius: radii.pill, width: 12, height: 12, borderColor: colors.success, borderWidth: 1 },
  note: { color: colors.muted, ...type.detail },
});
