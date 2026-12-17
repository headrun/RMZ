import { randomUUID } from 'node:crypto';
import { afterEach, expect, test } from '@jest/globals';
import { createApiClient, type ApiClient, type ApiRequest } from '@rmz/api-clients';
import { operations, type Authority, type OperationName } from '@rmz/contracts';
import { cleanup, fireEvent, render, screen } from '@testing-library/react-native';
import { parseContext } from '../../../client/context';
import { grants } from '../../../runtime/grants';
import { CustomerScope } from '../Scope';
import { bindCustomer, type Customer } from '../session';
import { PassLink } from '../widgets';

const open = new Set<Customer>();
afterEach(async () => {
  await cleanup();
  await Promise.all([...open].map(customer => customer.employee.close()));
  open.clear();
});

const expiresAt = () => new Date(Date.now() + 3_600_000).toISOString();

function member() {
  const principal = randomUUID();
  const employment = randomUUID();
  const generation = new AbortController();
  const base = { portal: 'customer', sessionId: randomUUID(), mfaVerified: false, expiresAtMs: Date.now() + 3_600_000 };
  const resources = [employment, 'tower-c', 'outlet-c', 'parking-c', 'gate-c', 'desk-a', 'headrun-pilot'];
  const authorities = grants(base).map(({ authority }, index) => ({
    ...authority, principal, grantId: randomUUID(), resource: resources[index], grantVersion: 4,
  }));
  const context = { ...base, authorities, expiresAt: expiresAt(), member: {
    displayName: 'Employee ' + employment.slice(0, 8).toUpperCase(),
  } };
  const verified = {
    uid: principal, sessionId: base.sessionId, version: 3, expiresAt: context.expiresAt,
    grants: authorities.map(({ grantId, grantVersion, resource }) => ({
      grantId, role: 'employee', version: grantVersion, resourceId: resource, level: 1,
      startsAt: new Date(Date.now() - 60_000).toISOString(),
    })),
  };
  const calls: (ApiRequest & { grant: Authority })[] = [];
  const clients: { api: ApiClient; grant: Authority }[] = [];
  const generated: string[] = [];
  let issuing!: () => void;
  const passRequested = new Promise<void>(resolve => { issuing = resolve; });
  const replies = new Map<OperationName, unknown>([
    ['getIdentitySession', verified], ['listCampusOutlets', { items: [] }],
    ['listParkingSessions', { sessions: [] }], ['listParcels', { parcels: [] }],
    ['listServiceRequests', { requests: [], nextCursor: null }], ['listShuttleTimetables', { timetables: [], nextCursor: null }],
    ['listVehiclePreapprovals', { permits: [] }], ['listMyCampusEntries', { entries: [] }],
    ['issueCampusCredential', { ...operations.issueCampusCredential.example.output, expiresAt: expiresAt() }],
    ['createIncident', { ...operations.createIncident.example.output, openedAt: new Date().toISOString() }],
  ]);
  function createClient(grant: Authority) {
    const api = createApiClient({ authority: grant, correlationId: randomUUID, async transport(request) {
      calls.push({ ...request, grant });
      const path = request.path.split('?')[0];
      const operation = [...replies.keys()].find(key => operations[key].path === path && operations[key].method === request.method);
      if (!operation) throw new Error('Unexpected operation ' + path);
      if (operation === 'issueCampusCredential') issuing();
      return { status: 200, headers: { 'x-correlation-id': request.headers['x-correlation-id'] },
        body: await replies.get(operation) };
    } });
    clients.push({ grant, api });
    return api;
  }
  const close = () => generation.abort();
  async function bind() {
    const customer = await bindCustomer({
      ...parseContext('customer', context), signal: generation.signal, createClient,
      newId: () => { const id = randomUUID(); generated.push(id); return id; },
      async journal() { throw new Error('No journal needed for these reads or immediate test SOS'); },
      async issueGuestLink(actor) {
        expect(actor).toEqual(authorities.find(a => a.resource === 'tower-c'));
        return { url: 'https://example.invalid', expiresAt: expiresAt() };
      },
    }, close);
    open.add(customer);
    return customer;
  }
  return { context, principal, employment, authorities, calls, generated, clients, bind, close, replies, verified, passRequested };
}

test('level-one employee resolves each signed resource by capability and uses the device UUID generator', async () => {
  const sample = member();
  sample.authorities.reverse();
  const customer = await sample.bind();
  expect(customer.member).toEqual(sample.context.member);
  expect(customer.employee.verificationLevel).toBe(1);
  expect(customer.parcelRecipientId).toBe(sample.principal);
  expect(customer.resources).toEqual({ employment: sample.employment, tower: 'tower-c', parking: 'parking-c',
    outlet: 'outlet-c', campus: 'headrun-pilot', gate: 'gate-c', desk: 'desk-a' });
  const { employee } = customer;
  await employee.cafeteria.outlets();
  await employee.mobility.sessions();
  await employee.workplace.requests();
  await employee.visitors.vehicles.permits();
  await employee.parcels.list();
  await employee.workplace.shuttles();
  await employee.access.showPass();
  expect(customer.pass.snapshot()?.medium).toBe('ROTATING_QR');
  await employee.access.sos();
  await customer.observer.read('listMyCampusEntries', {});
  expect(sample.calls.map(call => call.grant.resource)).toEqual([
    sample.employment, 'outlet-c', 'parking-c', 'tower-c', 'gate-c', 'desk-a', 'headrun-pilot',
    sample.employment, sample.employment, sample.employment,
  ]);
  expect(sample.calls.every(call => call.grant.principal === sample.principal)).toBe(true);
  expect(sample.calls.filter(call => call.method === 'POST')
    .every(call => sample.generated.includes(call.headers['idempotency-key']))).toBe(true);
  await expect(customer.issueGuestLink!({ id: randomUUID(), memberId: randomUUID() }, employee.signal)).resolves.toBeDefined();
  await expect(customer.observer.read('listParcels', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
  sample.close();
  expect(customer.pass.snapshot()).toBeNull();
  expect(sample.clients.every(({ api, grant }) => !api.matches(grant))).toBe(true);
});

test('no substitute for missing, ambiguous, mixed or out-of-scope grants', async () => {
  for (let index = 0; index < 7; index++) {
    const sample = member();
    sample.authorities.splice(index, 1);
    await expect(sample.bind()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(sample.clients).toHaveLength(0);
  }
  for (const change of [
    { principal: randomUUID() }, { sessionId: randomUUID() }, { role: 'guard' }, { campus: 'elsewhere' },
    { tenant: 'elsewhere' }, { shiftId: 'shift' }, { resource: 'gate-c' }, { grantVersion: 0 },
    { permissions: [operations.listServiceRequests.permission, operations.listParcels.permission] },
  ]) {
    const sample = member();
    Object.assign(sample.authorities[1], change);
    await expect(sample.bind()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(sample.clients).toHaveLength(0);
  }
});

test('a stale, withdrawn or mismatched identity projection closes every client before opening the shell', async () => {
  for (const change of [{ version: 9 }, { resourceId: 'other-desk' }, { grantId: randomUUID() },
    { startsAt: expiresAt() }, { endsAt: new Date(1).toISOString() }]) {
    const sample = member();
    Object.assign(sample.verified.grants[5], change);
    await expect(sample.bind()).rejects.toBeDefined();
    expect(sample.calls).toHaveLength(1);
    expect(sample.clients.every(({ api, grant }) => !api.matches(grant))).toBe(true);
  }
});

test('missing pass or employer review rights never generate an issuance or journal lookup', async () => {
  const sample = member();
  const [employment] = sample.authorities;
  employment.permissions = employment.permissions.filter(permission =>
    permission !== operations.issueCampusCredential.permission && permission !== operations.requestAccessReview.permission);
  const customer = await sample.bind();
  expect(customer.canRequestPass).toBe(false);
  expect(customer.canReview).toBe(false);
  const opened: string[] = [];
  await render(<CustomerScope value={{ newId: randomUUID, canRequestPass: customer.canRequestPass }}>
    <PassLink open={panel => opened.push(panel)} />
  </CustomerScope>);
  expect(screen.queryByRole('button', { name: 'Show pass' })).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: /Check pass access/ }));
  expect(opened).toEqual(['membership']);
  await expect(customer.employee.access.showPass()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(customer.readAccessReview()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(sample.calls).toHaveLength(1);
  expect(customer.pass.snapshot()).toBeNull();
});

test('a late QR response cannot repopulate a signed-out view or a different employee session', async () => {
  const before = member();
  const first = await before.bind();
  let respond!: (value: unknown) => void;
  const reply = before.replies.get('issueCampusCredential');
  before.replies.set('issueCampusCredential', new Promise(resolve => { respond = resolve; }));
  const result = expect(first.employee.access.showPass()).rejects.toBeDefined();
  await before.passRequested;
  before.close();
  const after = member();
  const second = await after.bind();
  respond(reply);
  await result;
  expect(first.pass.snapshot()).toBeNull();
  expect(second.pass.snapshot()).toBeNull();
  expect(first.employee.signal.aborted).toBe(true);
  expect(second.employee.signal.aborted).toBe(false);
  await expect(first.employee.access.sos()).rejects.toBeDefined();
  expect(before.calls).toHaveLength(2);
  expect(after.calls).toHaveLength(1);
});
