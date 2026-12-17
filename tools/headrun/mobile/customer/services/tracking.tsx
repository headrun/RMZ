import { operations, type Input, type Output } from '@rmz/contracts';
import { QuerySessionProvider, useGetServiceRequest, useListExpectedVisitors } from '@rmz/query-hooks';
import type { ReactNode } from 'react';
import { View } from 'react-native';
import { useCustomerScope } from '../Scope';
import { ErrorNote, Note, Stack } from '../ui';
import { Link, Page, useService } from './controls';

type VisitProps = {
  input: Input<'listExpectedVisitors'>;
  children: (snapshot: Output<'listExpectedVisitors'>) => ReactNode;
};
type RepairProps = {
  id: string;
  children: (snapshot: Output<'getServiceRequest'>) => ReactNode;
};

// The host provides a read-only session for two tower detail operations.
// Lists remain paged, one-shot reads. Never observe every card on a list.
export function VisitReader({ input, children }: VisitProps) {
  const { employee, towerObserver, revision } = useService();
  if (!towerObserver || !input.visitId) return (
    <Page read={cursor => employee.visitors.list({ ...input, cursor })} next={page => page.nextCursor} refreshLabel="Refresh visits">
      {children}
    </Page>
  );
  if (!operations.listExpectedVisitors.input.safeParse(input).success) return <Note>Visit unavailable.</Note>;
  return (
    <QuerySessionProvider session={towerObserver}>
      <Arrival key={revision} input={input}>{children}</Arrival>
    </QuerySessionProvider>
  );
}

function Arrival({ input, children }: VisitProps) {
  const { active, busy } = useService();
  const current = useListExpectedVisitors(input, {
    enabled: active && !busy,
    poll: {
      kind: 'arrival',
      version: page => page.visits[0]?.version,
      terminal: ({ visits, nextCursor }) => !!nextCursor || visits.length !== 1 || visits[0].id !== input.visitId ||
        !visits[0].members.some(guest => ['EXPECTED', 'PENDING_APPROVAL', 'ARRIVED'].includes(guest.state)),
    },
  });
  const result = current.isFetchedAfterMount && current.data;
  if (result && (result.nextCursor || result.visits.length > 1 || result.visits.some(visit => visit.id !== input.visitId))) {
    return <Note>Visit unavailable.</Note>;
  }
  return (
    <Stack>
      {result ? children(result) : <Waiting error={current.error} />}
      <Link label="Refresh visits" onPress={() => { void current.refetch().catch(() => {}); }} />
    </Stack>
  );
}

export function RepairReader({ id, children }: RepairProps) {
  const { employee, towerObserver, revision } = useService();
  if (!towerObserver) return <Page read={() => employee.workplace.request(id)} refreshLabel="Refresh repair">
    {children}
  </Page>;
  if (!operations.getServiceRequest.input.safeParse({ id }).success) return <Note>Repair unavailable.</Note>;
  return (
    <QuerySessionProvider session={towerObserver}>
      <Repair key={revision} id={id}>{children}</Repair>
    </QuerySessionProvider>
  );
}

function Repair({ id, children }: RepairProps) {
  const { active } = useService();
  const { resources } = useCustomerScope();
  const eligible = (row: Output<'getServiceRequest'>) => row.id === id && row.towerId === resources?.tower &&
    (row.state === 'CLOSED') === (row.resolution !== null);
  const current = useGetServiceRequest({ id }, {
    enabled: active, poll: { kind: 'repair', terminal: row => !eligible(row) || row.state === 'CLOSED' },
  });
  const result = current.isFetchedAfterMount && current.data;
  if (result && !eligible(result)) return <Note>Repair unavailable.</Note>;
  return (
    <Stack>
      {result ? children(result) : <Waiting error={current.error} />}
      <Link label="Refresh repair" onPress={() => { void current.refetch().catch(() => {}); }} />
    </Stack>
  );
}

function Waiting({ error }: { error: unknown }) {
  return <View accessibilityLiveRegion="polite">{error ? <ErrorNote error={error} /> : <Note>Checking status…</Note>}</View>;
}
