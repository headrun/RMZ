import type { QuerySession } from '@rmz/query-hooks';
import { ApiError } from '@rmz/api-clients';
import { PendingAction, type Employee } from '@rmz/employee-journeys';
import { SpringPressable, SpecularButton, campusTheme } from '@rmz/mobile-design-system';
import { Check, ChevronDown, ChevronRight, RefreshCw, type LucideIcon } from 'lucide-react-native';
import {
  createContext, useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode,
} from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Card, ErrorNote, Note, Stack } from '../ui';

const { colors, radii, type } = campusTheme;

type Content = { children: ReactNode };
export type PageHeader = (title: string, back: () => void) => () => void;
type Actions = {
  onPage?: PageHeader;
  employee: Employee;
  busy: boolean;
  active: boolean;
  towerObserver?: QuerySession;
  revision: number;
  run: <T>(action: () => Promise<T>, complete: (result: T) => void) => void;
  updated: (message: string) => void;
  dismiss: () => void;
};
const Context = createContext<Actions | undefined>(undefined);

export function useService() {
  const value = useContext(Context);
  if (!value) throw new Error('Missing employee service');
  return value;
}

export function useSubpage(title: string | undefined, back: () => void) {
  const { onPage, dismiss } = useService();
  const current = useRef(back);
  useLayoutEffect(() => {
    current.current = () => { dismiss(); back(); };
  });
  useLayoutEffect(() => {
    if (title) return onPage?.(title, () => current.current());
  }, [onPage, title]);
}

export function Service({ employee, children, close, onPage, active: visible = true, towerObserver }: Content & {
  employee: Employee; close: () => void; onPage?: PageHeader; active?: boolean; towerObserver?: QuerySession;
}) {
  const { signal } = employee;
  const locked = useSyncExternalStore(listener => {
    signal.addEventListener('abort', listener);
    return () => signal.removeEventListener('abort', listener);
  }, () => signal.aborted, () => true);
  const active = useRef(false);
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState<unknown>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, [employee]);

  function updated(notice: string) {
    setMessage(notice);
    setRevision(previous => previous + 1);
  }

  function dismiss() {
    setMessage('');
    setError(undefined);
  }

  function run<T>(action: () => Promise<T>, complete: (result: T) => void) {
    if (!active.current || !visible || sending.current || signal.aborted) return;
    sending.current = true;
    setBusy(true);
    dismiss();
    void Promise.resolve().then(action).then(employee.guard(result => {
      if (active.current) complete(result);
    })).catch(employee.guard(failure => {
      if (active.current) setError(failure);
    })).finally(employee.guard(() => {
      sending.current = false;
      if (active.current) setBusy(false);
    }));
  }

  if (locked) return null;
  if (error instanceof PendingAction || (error instanceof ApiError &&
      (error.retry === 'LOOKUP' || error.code === 'FORBIDDEN' || error.code === 'UNAUTHENTICATED'))) {
    return <Card><ErrorNote error={error} /><SpecularButton label="Close" onPress={close} /></Card>;
  }
  return (
    <Context.Provider value={{ employee, busy, towerObserver, active: visible, revision, run, updated, dismiss, onPage }}>
      <Stack>
        {busy || message || error ? (
          <View accessibilityLiveRegion="polite">
            {busy ? <Note>Checking with the campus…</Note> : error ? <ErrorNote error={error} /> : <Status>{message}</Status>}
          </View>
        ) : null}
        {children}
      </Stack>
    </Context.Provider>
  );
}

type Snapshot<T> = { data: T } | { error: unknown };

/** A page is only presented for this screen and revision. The Employee controller owns query scope and caching. */
type PageProps<T> = {
  read: (cursor?: string) => Promise<T>;
  children: (data: T) => ReactNode;
  next?: (data: T) => string | undefined | null;
  refreshLabel?: string;
};

export function Page<T>(props: PageProps<T>) {
  const { revision } = useService();
  return <SnapshotPage key={revision} {...props} />;
}

function SnapshotPage<T>({ read, children, next, refreshLabel = 'Refresh' }: PageProps<T>) {
  const { employee, busy, dismiss } = useService();
  const [history, setHistory] = useState<string[]>([]);
  const [snapshot, setSnapshot] = useState<Snapshot<T>>();
  const load = useEffectEvent(read);
  useEffect(() => {
    let current = true;
    void load(history.at(-1)).then(employee.guard(data => {
      if (current) setSnapshot({ data });
    }), employee.guard(error => {
      if (current) setSnapshot({ error });
    }));
    return () => { current = false; };
  }, [employee, history]);

  function changePage(cursors: string[]) {
    dismiss();
    setSnapshot(undefined);
    setHistory(cursors);
  }
  if (!snapshot) return <View accessibilityLiveRegion="polite"><Note>Loading…</Note></View>;
  if ('error' in snapshot) return (
    <Card>
      <ErrorNote error={snapshot.error} />
      <SpecularButton compact tone="secondary" disabled={busy} label="Try again" onPress={() => changePage([])} />
    </Card>
  );
  const cursor = next?.(snapshot.data);
  return (
    <Stack>
      {children(snapshot.data)}
      <Row>
        {history.length > 0 && <SpecularButton compact tone="secondary" label="Previous" disabled={busy}
          onPress={() => changePage(history.slice(0, -1))} />}
        {cursor && !history.includes(cursor) && <SpecularButton compact tone="secondary" label="Next" disabled={busy}
          onPress={() => changePage([...history, cursor])} />}
        <Link label={refreshLabel} icon={RefreshCw} onPress={() => changePage([])} />
      </Row>
    </Stack>
  );
}

export function Row({ children }: Content) {
  return <View style={styles.row}>{children}</View>;
}

export function Status({ children }: Content) {
  return <Text style={styles.status}>{children}</Text>;
}

export function Link({ label, icon: Icon, onPress, name, danger }: {
  label: string; icon?: LucideIcon; onPress: () => void; name?: string; danger?: boolean;
}) {
  const { busy } = useService();
  return (
    <SpringPressable accessibilityLabel={name ?? label} disabled={busy} onPress={onPress}
      style={styles.link} radius={radii.small}>
      {Icon && <Icon aria-hidden color={colors.ink} size={17} strokeWidth={1.75} />}
      <Text style={[styles.linkText, danger && { color: colors.danger }]}>{label}</Text>
    </SpringPressable>
  );
}

export function Choice({ label, selected, onSelect, name, icon: Icon }: {
  label: string; selected: boolean; onSelect: () => void; name?: string; icon?: LucideIcon;
}) {
  const { busy, dismiss } = useService();
  return (
    <SpringPressable accessibilityLabel={name ?? label} accessibilityState={{ selected }} disabled={busy}
      onPress={() => { dismiss(); onSelect(); }} radius={radii.small} style={[styles.option, selected && styles.selected]}>
      {Icon && <Icon aria-hidden color={selected ? colors.white : colors.ink} size={21} strokeWidth={1.75} />}
      <Text style={[styles.label, selected && styles.selectedText]}>{label}</Text>
    </SpringPressable>
  );
}

type Choices<T extends string> = {
  values: readonly (readonly [T, string, LucideIcon?])[]; value: T; select: (value: T) => void;
};

export function Options<T extends string>({ label, values, value, select }: Choices<T> & { label?: string }) {
  return (
    <View style={styles.options}>
      {label && <Text style={styles.strong}>{label}</Text>}
      <View style={styles.group}>{values.map(([key, text, icon]) => (
        <Choice key={key} label={text} icon={icon} name={label ? label + ', ' + text : text}
          selected={value === key} onSelect={() => select(key)} />
      ))}</View>
    </View>
  );
}

export function Detail({ label, value, icon: Icon, onPress, name, expanded }: {
  label: string; value?: string; icon: LucideIcon; onPress?: () => void; name?: string; expanded?: boolean;
}) {
  const { busy } = useService();
  const Chevron = expanded === undefined ? ChevronRight : ChevronDown;
  const content = (
    <>
      <View aria-hidden style={styles.icon}><Icon color={colors.ink} size={23} strokeWidth={1.65} /></View>
      <View style={styles.copy}>
        {value && <Note>{label}</Note>}
        <Text style={styles.strong}>{value ?? label}</Text>
      </View>
      {onPress && <Chevron aria-hidden color={colors.ink} size={20} strokeWidth={1.75} />}
    </>
  );
  if (!onPress) return <View style={styles.detail}>{content}</View>;
  return (
    <SpringPressable accessibilityLabel={name ?? label} accessibilityState={{ expanded }} disabled={busy}
      onPress={onPress} radius={radii.small} style={styles.detail}>{content}</SpringPressable>
  );
}

export function Picker<T extends string>({ label, values, value, select, icon, placeholder }: Choices<T> & {
  label: string; icon: LucideIcon; placeholder?: string;
}) {
  const { busy, dismiss } = useService();
  const [open, setOpen] = useState(false);
  const title = values.find(([key]) => key === value)?.[1] ?? placeholder ?? 'Choose';
  return (
    <View>
      <Detail label={label} value={title} icon={icon} name={label + ', ' + title} expanded={open}
        onPress={() => { dismiss(); setOpen(previous => !previous); }} />
      {open && values.map(([key, text]) => (
        <SpringPressable key={key} accessibilityLabel={'Choose ' + label.toLowerCase() + ', ' + text}
          accessibilityState={{ selected: value === key }} disabled={busy} radius={radii.small} style={styles.pick}
          onPress={() => { select(key); setOpen(false); }}>
          <View style={[styles.radio, value === key && styles.activeRadio]}>
            {value === key && <View style={styles.dot} />}
          </View>
          <Text style={styles.strong}>{text}</Text>
        </SpringPressable>
      ))}
    </View>
  );
}

export function Timeline({ items }: { items: { label: string; detail?: string; pending?: boolean }[] }) {
  return (
    <View>{items.map(({ label, detail, pending }, index) => (
      <View style={styles.step} key={index}>
        <View aria-hidden style={styles.track}>
          {index < items.length - 1 && <View style={styles.connector} />}
          <View style={[styles.node, pending && styles.pending]}>
            {!pending && <Check size={15} strokeWidth={2.4} color={colors.ink} />}
          </View>
        </View>
        <View style={styles.stepCopy}>
          <Text style={styles.strong}>{label}</Text>
          {detail && <Note>{detail}</Note>}
        </View>
      </View>
    ))}</View>
  );
}

export function words(value: string) {
  const text = value.charAt(0).toUpperCase() + value.slice(1).toLowerCase().replace(/[_-]/g, ' ');
  return text.replace(/ [a-z]$/, suffix => suffix.toUpperCase());
}

const time = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });
export const clock = (iso: string) => time.format(new Date(iso));
export const date = (iso: string) => day.format(new Date(iso));

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, alignItems: 'center' },
  link: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, minHeight: 44, maxWidth: '100%' },
  linkText: { ...type.label, flexShrink: 1, color: colors.ink, textDecorationLine: 'underline' },
  options: { gap: 8 },
  group: { flexDirection: 'row', borderWidth: 1, borderColor: colors.border, padding: 2, borderRadius: radii.small + 2 },
  option: {
    flexGrow: 1, flexBasis: 0, minWidth: 0, minHeight: 44, flexDirection: 'row', gap: 6, alignItems: 'center',
    paddingVertical: 8, paddingHorizontal: 6, justifyContent: 'center', backgroundColor: colors.paper,
  },
  selected: { backgroundColor: colors.ink },
  selectedText: { color: colors.white },
  label: { ...type.label, color: colors.ink, flexShrink: 1, textAlign: 'center' },
  strong: { ...type.label, color: colors.ink, flexShrink: 1 },
  status: { ...type.label, color: colors.ink },
  detail: { flexDirection: 'row', alignItems: 'center', gap: 14, minHeight: 62, paddingVertical: 12,
    borderBottomWidth: 1, borderBottomColor: colors.rule },
  icon: { minWidth: 42, height: 34, justifyContent: 'center', borderRightWidth: 1, borderRightColor: colors.rule },
  copy: { flex: 1, gap: 2 },
  pick: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 48, paddingHorizontal: 12,
    paddingVertical: 10, borderBottomWidth: 1, borderColor: colors.rule, backgroundColor: colors.subtle },
  radio: { height: 21, width: 21, borderRadius: radii.pill, borderWidth: 1.5, borderColor: colors.ink,
    justifyContent: 'center', alignItems: 'center' },
  activeRadio: { backgroundColor: colors.lime },
  dot: { width: 9, height: 9, backgroundColor: colors.ink, borderRadius: radii.pill },
  step: { flexDirection: 'row', gap: 14 },
  track: { width: 21, alignItems: 'center' },
  connector: { position: 'absolute', top: 8, bottom: -8, width: 1, backgroundColor: colors.ink },
  node: { width: 21, height: 21, borderRadius: radii.pill, backgroundColor: colors.lime, alignItems: 'center', justifyContent: 'center' },
  pending: { backgroundColor: colors.paper, borderWidth: 2, borderColor: colors.border },
  stepCopy: { flex: 1, paddingBottom: 20, gap: 3 },
});
