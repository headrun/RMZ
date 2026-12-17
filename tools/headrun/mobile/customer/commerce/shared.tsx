import { ApiError } from '@rmz/api-clients';
import type { Employee } from '@rmz/employee-journeys';
import { SpecularButton } from '@rmz/mobile-design-system';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { View } from 'react-native';
import { Pending } from './presentation';
import { ErrorNote, Note, Stack } from '../ui';

export type PanelProps = { employee: Employee; recordId?: string | undefined };
export type DetailProps = { employee: Employee; id: string; back: () => void };

const clock = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' });
const day = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });
const money = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 0 });
export const price = (paise: number) => money.format(paise / 100);
export const format = (value: string) => value.charAt(0).toUpperCase() + value.slice(1).toLowerCase().replaceAll('_', ' ');
export function when(start: string, end?: string) {
  const from = new Date(start);
  const label = (date: Date) => day.format(date) + ' · ' + clock.format(date);
  if (!end) return label(from) + ' IST';
  const until = new Date(end);
  return label(from) + ' – ' + (day.format(from) === day.format(until) ? clock.format(until) : label(until)) + ' IST';
}

export function useExpired(deadline: string | undefined) {
  const subscribe = useCallback((notify: () => void) => {
    if (!deadline) return () => {};
    const end = Date.parse(deadline);
    let timer: ReturnType<typeof setTimeout>;
    function arm() {
      const remaining = end - Date.now();
      if (remaining <= 0) notify();
      else timer = setTimeout(arm, Math.min(remaining, 86_400_000));
    }
    arm();
    return () => clearTimeout(timer);
  }, [deadline]);
  return useSyncExternalStore(subscribe, () => !!deadline && Date.parse(deadline) <= Date.now(), () => true);
}

// The controller owns the scoped query session. Keep only this mounted view's result.
type ReadProps<T> = {
  employee: Employee;
  read: () => Promise<T>;
  children: (value: T, refresh: () => void) => ReactNode;
};
export function Read<T>({ employee, read, children }: ReadProps<T>) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ value: T } | { error: unknown }>();
  const refresh = useCallback(() => {
    setResult(undefined);
    setRevision(previous => previous + 1);
  }, []);
  useEffect(() => {
    let current = true;
    void read().then(
      employee.guard(value => { if (current) setResult({ value }); }),
      employee.guard(error => { if (current) setResult({ error }); }),
    );
    return () => { current = false; };
  }, [employee, read, revision]);
  if (!result) return <View accessibilityLiveRegion="polite"><Note>Loading…</Note></View>;
  if ('error' in result) return (
    <Stack>
      <ErrorNote error={result.error} />
      <SpecularButton compact label="Try again" tone="secondary" onPress={refresh} />
    </Stack>
  );
  return children(result.value, refresh);
}

type Page<T> = { items: T[]; nextCursor?: string | undefined };
export function Pages<T>({ employee, read, children }: {
  employee: Employee;
  read: (page: { cursor?: string | undefined }) => Promise<Page<T>>;
  children: (items: T[], refresh: () => void) => ReactNode;
}) {
  const [trail, setTrail] = useState<string[]>([]);
  const load = useCallback(() => read({ cursor: trail.at(-1) }), [read, trail]);
  return (
    <Read employee={employee} key={trail.length} read={load}>
      {({ items, nextCursor }, refresh) => (
        <Stack>
          {children(items, refresh)}
          {nextCursor && <SpecularButton compact tone="secondary" label="Next page" onPress={() => setTrail([...trail, nextCursor])} />}
          {trail.length > 0 && <SpecularButton compact tone="secondary" label="Previous page" onPress={() => setTrail(trail.slice(0, -1))} />}
        </Stack>
      )}
    </Read>
  );
}

// A lost acknowledgement stays in the host's journal. Offer a status lookup
// through Activity, never another POST from the same confirmation screen.
export function useAction(employee: Employee) {
  const busy = useRef(false);
  const mounted = useRef(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  function run<T>(command: () => Promise<T>, receive: (value: T) => void) {
    if (busy.current || employee.signal.aborted || !mounted.current) return;
    busy.current = true;
    setSending(true);
    void command().then(
      employee.guard(value => {
        if (!mounted.current) return;
        setSending(false);
        busy.current = false;
        receive(value);
      }),
      employee.guard(reason => {
        if (!mounted.current) return;
        setSending(false);
        setError(reason);
      }),
    );
  }
  const denied = error instanceof ApiError && (error.code === 'FORBIDDEN' || error.retry === 'LOOKUP');
  return {
    run, sending, denied, blocked: sending || error !== undefined,
    notice: error instanceof ApiError && error.retry === 'LOOKUP' ? <Pending error={error} /> : error !== undefined ? <ErrorNote error={error} /> : sending ?
      <View accessibilityLiveRegion="polite"><Note>Checking with campus…</Note></View> : null,
  };
}
