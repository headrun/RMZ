import { operations, type Output } from '@rmz/contracts';
import { QuerySessionProvider, useGetDeliveryProgress, useGetFoodOrder, type QuerySession } from '@rmz/query-hooks';
import { createContext, useCallback, useContext, useState, useSyncExternalStore, type ReactNode } from 'react';
import { View } from 'react-native';
import { useCustomerScope } from '../Scope';
import { ErrorNote, Note, Stack } from '../ui';
import { ActiveContext, Refresh } from './presentation';
import { Read, type DetailProps } from './shared';

type Order = Output<'getFoodOrder'>;
type Progress = Output<'getDeliveryProgress'>;
type Reader<T> = Pick<DetailProps, 'employee' | 'id'> & {
  children: (value: T, refresh: () => void) => ReactNode;
};
export const OutletContext = createContext<QuerySession | undefined>(undefined);

function subscribe(notify: () => void) {
  if (typeof document === 'undefined') return () => {};
  document.addEventListener('visibilitychange', notify);
  window.addEventListener('online', notify);
  window.addEventListener('offline', notify);
  return () => {
    document.removeEventListener('visibilitychange', notify);
    window.removeEventListener('online', notify);
    window.removeEventListener('offline', notify);
  };
}
const foreground = () => typeof document === 'undefined' || (!document.hidden && navigator.onLine !== false);
export function useVisible() {
  const active = useContext(ActiveContext);
  const visible = useSyncExternalStore(subscribe, foreground, () => false);
  return active && visible;
}

function Waiting({ error, refresh }: { error: unknown; refresh: () => void }) {
  return error ? <Stack><ErrorNote error={error} /><Refresh onPress={refresh} /></Stack> :
    <View accessibilityLiveRegion="polite"><Note>Checking order…</Note></View>;
}

// Only the signed outlet observer can enable continuous reads. A non-observing
// host still performs the controller's scoped, single-shot receipt lookup.
export function OrderReader({ employee, id, children, checkout }: Reader<Order> & { checkout: boolean }) {
  const session = useContext(OutletContext);
  const [revision, update] = useState(0);
  const read = useCallback(() => employee.cafeteria.order(id), [employee, id]);
  if (!session) return <Read employee={employee} read={read}>{children}</Read>;
  if (!operations.getFoodOrder.input.safeParse({ id }).success) return <Note>Order unavailable.</Note>;
  return (
    <QuerySessionProvider session={session}>
      <LiveOrder key={revision} id={id} checkout={checkout} refresh={() => update(last => last + 1)}>
        {children}
      </LiveOrder>
    </QuerySessionProvider>
  );
}

function LiveOrder({ id, children, checkout, refresh }: Pick<Reader<Order>, 'id' | 'children'> & {
  checkout: boolean; refresh: () => void;
}) {
  const visible = useVisible();
  const { resources } = useCustomerScope();
  const eligible = (row: Order) => row.orderId === id && row.outletId === resources?.outlet;
  const current = useGetFoodOrder({ id }, {
    enabled: visible && !checkout,
    poll: { kind: 'order', terminal: row => !eligible(row) || row.reviewOpen ||
      ['DELIVERED', 'COLLECTED', 'REJECTED', 'EXPIRED', 'CANCELLED'].includes(row.status) },
  });
  const row = current.isFetchedAfterMount && current.data;
  // A denied or failed query has no cached representation. Explicit retry
  // must issue a fresh read because the shared client disables retry on mount.
  if (!row) return <Waiting error={current.error} refresh={() => { void current.refetch().catch(() => {}); }} />;
  if (!eligible(row)) return <Note>Order unavailable.</Note>;
  return children(row, refresh);
}

export function RunnerReader({ employee, id, children, completed }: Reader<Progress> & { completed: boolean }) {
  const session = useContext(OutletContext);
  const read = useCallback(() => employee.cafeteria.delivery(id), [employee, id]);
  if (!session) return <Read employee={employee} read={read}>{children}</Read>;
  return <LiveRunner id={id} completed={completed}>{children}</LiveRunner>;
}

// Mounted only for a verified, undisputed desk order in READY or DELIVERED.
// The progress ID identifies the runner job, not the food order.
function LiveRunner({ id, completed, children }: Pick<Reader<Progress>, 'id' | 'children'> & { completed: boolean }) {
  const enabled = useVisible();
  const current = useGetDeliveryProgress({ id }, {
    enabled, poll: { kind: 'runner', terminal: row => completed || row.state === 'DELIVERED' },
  });
  const refresh = () => { void current.refetch().catch(() => {}); };
  return current.isFetchedAfterMount && current.data ? children(current.data, refresh) :
    <Waiting error={current.error} refresh={refresh} />;
}
