import { operations, type Input, type Output } from '@rmz/contracts';
import type { Employee } from '@rmz/employee-journeys';
import { CampusField, SpecularButton } from '@rmz/mobile-design-system';
import { Clock3, FileSearch, Search, Trash2 } from 'lucide-react-native';
import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { View } from 'react-native';
import { createStore, useStore } from 'zustand';
import { Step } from '../commerce/presentation';
import { Read } from '../commerce/shared';
import { Body, Heading, Link, Note, Stack } from '../ui';
import { Row } from '../widgets';
import { RequestReceipt, useSubmission } from './submission';

type Kind = Exclude<Input<'requestIdentityPrivacy'>['request']['kind'], 'CORRECTION'>;
type Receipt = Output<'getIdentityPrivacy'>;
type Ref = { kind: Kind; id: string };
export type RequestPage = { view: 'request'; kind: Kind } | { view: 'lookup' } | { view: 'status'; id: string };
type Props = { employee: Employee; back: () => void };
const labels = { ACCESS: 'Request my data', ERASURE: 'Request deletion' };
const names = { ACCESS: 'Data access', ERASURE: 'Deletion' };

// Keep only opaque references while the current authenticated shell is alive.
// Status must be fetched again after leaving the receipt.
function references() {
  return createStore<Ref[]>(() => []);
}
const References = createContext<ReturnType<typeof references> | undefined>(undefined);
export function RequestHistory({ children }: { children: ReactNode }) {
  const [store] = useState(references);
  return <References.Provider value={store}>{children}</References.Provider>;
}

function History({ store, show }: { store: ReturnType<typeof references>; show: (page: RequestPage) => void }) {
  const requests = useStore(store);
  if (!requests.length) return null;
  return (
    <Stack>
      <Heading>Requested this session</Heading>
      <View>
        {requests.map(({ kind, id }) => <Row key={id} title={names[kind]} detail={'Reference ' + id}
          icon={Clock3} go={() => show({ view: 'status', id })} />)}
      </View>
    </Stack>
  );
}

export function Requests({ show }: { show: (page: RequestPage) => void }) {
  const store = useContext(References);
  return (
    <Stack>
      <Heading>Your data</Heading>
      <View>
        <Row title={labels.ACCESS} icon={FileSearch} go={() => show({ view: 'request', kind: 'ACCESS' })} />
        <Row title={labels.ERASURE} icon={Trash2} go={() => show({ view: 'request', kind: 'ERASURE' })} />
        <Row title="Check a request" icon={Search} go={() => show({ view: 'lookup' })} />
      </View>
      {store && <History store={store} show={show} />}
    </Stack>
  );
}

export function Submit({ employee, kind, back }: Props & { kind: Kind }) {
  const store = useContext(References);
  const remember = useCallback(({ requestId: id }: Receipt) => {
    employee.guard(() => store?.setState(previous => previous.some(row => row.id === id) ?
      previous : [{ kind, id }, ...previous], true))();
  }, [employee, kind, store]);
  const action = useSubmission(employee, remember);
  const [receipt, display] = useState<Receipt>();
  const deletion = kind === 'ERASURE';
  async function send() {
    const record = await employee.privacy.request({ request: { kind } });
    remember(record);
    return record;
  }
  if (receipt) return <StatusPage employee={employee} id={receipt.requestId} initial={receipt} back={back} />;
  return (
    <Stack>
      <Step title={labels[kind]} back={back} />
      <Body>{deletion ? 'Ask for deletion of the pilot data linked to your account?' :
        'Ask for a copy of the pilot data linked to your account?'}</Body>
      <Note>The pilot records requests for review. It does not automatically export or delete data.</Note>
      {action.notice}
      {!action.blocked && <SpecularButton label={deletion ? 'Submit deletion request' : 'Submit access request'}
        tone={deletion ? 'danger' : 'primary'} onPress={() => action.submit(send, display)} />}
      {!action.sending && <Link label={action.blocked ? 'Back to privacy' : 'Cancel'} go={back} />}
    </Stack>
  );
}

export function Lookup({ employee, back }: Props) {
  const [value, type] = useState('');
  const [invalid, warn] = useState(false);
  const [reference, check] = useState<string>();
  function submit() {
    const input = operations.getIdentityPrivacy.input.safeParse({ id: value.trim() });
    if (!input.success) warn(true);
    else check(input.data.id);
  }
  if (reference) return <StatusPage employee={employee} id={reference} back={() => check(undefined)} lookup />;
  return (
    <Stack>
      <Step title="Check a request" back={back} />
      <Body>Enter the reference from your data request.</Body>
      <CampusField label="Request reference" autoComplete="off" autoCapitalize="none" autoCorrect={false}
        returnKeyType="done" onSubmitEditing={submit} value={value} onChangeText={next => { type(next); warn(false); }}
        error={invalid ? 'Enter a valid request reference.' : undefined} />
      <SpecularButton label="Check status" onPress={submit} />
    </Stack>
  );
}

export function StatusPage({ employee, id, initial, back, lookup }: Props & { id: string; initial?: Receipt; lookup?: boolean }) {
  const [refreshing, setRefreshing] = useState(!initial);
  const read = useCallback(() => employee.privacy.status(id), [employee, id]);
  function show(receipt: Receipt, refresh: () => void) {
    return (
      <Stack>
        <RequestReceipt receipt={receipt} />
        <Body>Keep your reference to check this request after signing in again.</Body>
        <SpecularButton label="Refresh status" tone="secondary" onPress={refresh} />
      </Stack>
    );
  }
  return (
    <Stack>
      <Step title="Request status" back={back} />
      {initial && !refreshing ? show(initial, () => setRefreshing(true)) :
        <Read employee={employee} read={read}>{show}</Read>}
      <Link label={lookup ? 'Check another reference' : 'Back to privacy'} go={back} />
    </Stack>
  );
}
