import { expect, test } from '@jest/globals';
import { act, render, screen } from '@testing-library/react-native';
import { useEffect } from 'react';
import { Text } from 'react-native';
import { createApiClient, type ApiClient } from '@rmz/api-clients';
import type { Authority } from '@rmz/contracts/core';
import { useQuerySession } from '@rmz/query-hooks';
import { OperationalProvider, OperationalScope, useOperationalAuthority,
  useOperationalSetup, useShiftSession, type ShiftSession } from '../src/index.ts';
import { syntheticShift } from './synthetic.ts';

function setup() {
  const authority: Authority = {
    principal: 'tech', campus: 'c1', tenant: 't1', role: 'facilities', resource: 'tower',
    grantId: 'grant', grantVersion: 1, sessionId: 'sign-in', shiftId: 'shift',
    permissions: ['workplace-services.listServiceRequests'],
  };
  const adapter = syntheticShift('facilities', authority, {});
  const createClient = (auth: Authority) => createApiClient({
    authority: auth, correlationId: () => 'test',
    transport: async () => ({ status: 200, headers: {}, body: { requests: [], nextCursor: null } }),
  });
  return { authority, adapter, createClient };
}

function Protected() {
  const auth = useOperationalAuthority();
  const queries = useQuerySession();
  return <Text>{queries.guard(() => auth.principal)()}</Text>;
}

function Gate({ capture }: { capture(session: ShiftSession): void }) {
  const session = useShiftSession();
  const configured = useOperationalSetup('facilities');
  useEffect(() => { capture(session); }, [capture, session]);
  if (!configured) return <Text>Device unavailable</Text>;
  if (session.phase !== 'active') return <Text>{session.phase}</Text>;
  return <OperationalScope app="facilities" session={session}>
    <Protected />
    <OperationalScope app="security" session={session}><Text>Wrong app</Text></OperationalScope>
  </OperationalScope>;
}

test('the real hook fails closed outside device composition', async () => {
  await render(<Gate capture={() => {}} />);
  expect(screen.getByText('Device unavailable')).toBeTruthy();
});

test('only a matched SDK sees the protected tree, and lock closes it synchronously', async () => {
  const { authority, adapter, createClient } = setup();
  let api!: ApiClient;
  let session!: ShiftSession;
  await render(
    <OperationalProvider adapter={adapter} createClient={auth => (api = createClient(auth))}>
      <Gate capture={value => { session = value; }} />
    </OperationalProvider>,
  );
  await screen.findByText('locked');
  await act(async () => { await session.resume(); });
  expect(screen.getByText('tech')).toBeTruthy();
  expect(screen.queryByText('Wrong app')).toBeNull();
  expect(api.matches(authority)).toBe(true);
  await act(async () => {
    const cleaning = session.lock('handover');
    expect(api.matches(authority)).toBe(false);
    await cleaning;
  });
  expect(screen.queryByText('tech')).toBeNull();
});

test('a mismatched campus in the injected API client fails closed and erases secrets', async () => {
  const { adapter, createClient } = setup();
  let session!: ShiftSession;
  await render(
    <OperationalProvider adapter={adapter} createClient={auth => createClient({ ...auth, campus: 'c2' })}>
      <Gate capture={value => { session = value; }} />
    </OperationalProvider>,
  );
  await screen.findByText('locked');
  await act(async () => { await session.resume(); });
  expect(screen.getByText('locked')).toBeTruthy();
  expect(screen.queryByText('tech')).toBeNull();
  expect(await adapter.storage.readSecret()).toBeNull();
});

test('a 401 restores the public lock, while a resource-specific denial leaves the duty active', async () => {
  const { adapter } = setup();
  let session!: ShiftSession;
  let status = 403;
  let read!: ReturnType<typeof useQuerySession>['read'];
  function Reader() {
    const queries = useQuerySession();
    useEffect(() => { read = queries.read; }, [queries]);
    return <Text>Protected queue</Text>;
  }
  function ReaderGate() {
    const current = useShiftSession();
    useEffect(() => { session = current; }, [current]);
    return <OperationalScope app="facilities" session={current} fallback={<Text>{current.phase}</Text>}>
      <Reader />
    </OperationalScope>;
  }
  await render(
    <OperationalProvider adapter={adapter} createClient={authority => createApiClient({
      authority, correlationId: () => 'test',
      transport: async () => ({ status, headers: {} }),
    })}>
      <ReaderGate />
    </OperationalProvider>,
  );
  await screen.findByText('locked');
  await act(async () => { await session.resume(); });
  await act(async () => {
    await expect(read('listServiceRequests', { openOnly: true })).rejects.toBeDefined();
  });
  expect(screen.getByText('Protected queue')).toBeTruthy();
  status = 401;
  await act(async () => {
    await expect(read('listServiceRequests', { openOnly: true })).rejects.toBeDefined();
  });
  await screen.findByText('locked');
  expect(screen.queryByText('Protected queue')).toBeNull();
});

test('replacing the provider client factory waits for the outgoing controller to release its device', async () => {
  const { adapter, authority, createClient } = setup();
  let session!: ShiftSession;
  const capture = (current: ShiftSession) => { session = current; };
  const view = await render(
    <OperationalProvider adapter={adapter} createClient={createClient}>
      <Gate capture={capture} />
    </OperationalProvider>,
  );
  await screen.findByText('locked');
  await act(async () => { await session.resume(); });
  expect(screen.getByText('tech')).toBeTruthy();
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  const revoke = adapter.revoke;
  adapter.revoke = async ref => { await pause; return revoke(ref); };
  const outgoing = session;
  authority.principal = 'successor';
  authority.sessionId = 'new-session';
  authority.shiftId = 'new-duty';
  await view.rerender(
    <OperationalProvider adapter={adapter} createClient={auth => createClient(auth)}>
      <Gate capture={capture} />
    </OperationalProvider>,
  );
  await screen.findByText('cleaning');
  expect(outgoing.isCurrent()).toBe(false);
  await act(async () => { await session.resume(); });
  expect(screen.queryByText('successor')).toBeNull();
  await act(async () => { release(); });
  await screen.findByText('locked');
  await act(async () => { await session.resume(); });
  expect(screen.getByText('successor')).toBeTruthy();
  await act(async () => { await outgoing.retryCleanup(); });
  expect((await adapter.storage.readRevocation())?.sessionId).toBe('new-session');
});
