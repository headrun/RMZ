import { randomBytes, randomUUID } from 'node:crypto';
import { type Authority, type Domain } from '@rmz/contracts/core';
import { domain as events } from '@rmz/contracts/events';
import { domain as identity } from '@rmz/contracts/identity-and-tenancy';
import { domain as access } from '@rmz/contracts/access-and-safety';
import { discardChanges, UnknownCommitError, withRecords, type Pool, type Records } from '@rmz/db-core';
import { expect, it, vi } from 'vitest';
import {
  definePostgresService, lookupCommittedReceipt, ServiceError, type DurableContext, type GatewayCall,
  type PersistenceOptions, type PostgresServiceOptions, type Service,
} from '../src/index.ts';

vi.mock('@rmz/db-core', async load => ({
  ...await load<typeof import('@rmz/db-core')>(), withRecords: vi.fn(),
  discardChanges: vi.fn(),
  getRecord: async (records: Records, name: string, key: string) => records.map(name).get(key),
  putRecord: async (records: Records, name: string, key: string, value: string) => {
    records.map(name).set(key, value);
  },
}));

const active: Authority = {
  principal: 'operator', role: 'organiser', resource: 'hall', sessionId: 'session', grantId: 'grant',
  tenant: 't1', campus: 'c1', grantVersion: 3, shiftId: 'shift', permissions: ['events.worker'],
};
function request(domain: Domain = events, operation = 'validateEventTicket'): GatewayCall {
  const spec = domain.operations[operation];
  return {
    domain: domain.name, operation, correlationId: 'trace', campus: active.campus, tenant: active.tenant,
    ...(spec.permission === 'identity-and-tenancy.bootstrap' ? {} :
      { authority: { ...active, permissions: [spec.permission] } }),
    ...(spec.method === 'POST' ? { operationId: randomUUID() } : {}),
    input: spec.input.parse(spec.example.input),
  };
}
const event = {
  specversion: '1.0', id: 'event-a', source: '/services/events', type: 'ticket.admitted',
  subject: 'ticket-a', time: '2027-01-01T00:00:00Z', datacontenttype: 'application/json',
  tenantid: 't1', campusid: 'c1', entityversion: 4, correlationid: 'trace', causationid: 'command',
  schemaversion: '1.0.0', data: { eventId: 'show-a', organiserId: 'organiser-a', doorId: 'door-b' },
};

// In-memory transaction doubles exercise runtime decisions. postgres.integration.ts drives the
// real lease, encrypted repository, RLS, rollback, cold restart and lost-commit acknowledgement.
function fixture(domain: Domain = events) {
  const verify = vi.fn<PersistenceOptions['verify']>(() => true);
  const persistence = { pool: { connect: vi.fn() } as unknown as Pool, key: randomBytes(32), verify };
  const bindings = new Map<string, string>();
  const vault = new Map<string, unknown>();
  const row = { request_digest: '', outcome: {} };
  const order: string[] = [];
  const query = vi.fn(async (sql: string, values: unknown[]) => {
    if (sql.includes('SELECT request_digest')) {
      return { rows: row.request_digest ? [row] : [], rowCount: row.request_digest ? 1 : 0 };
    }
    if (sql.includes('INSERT INTO idempotency')) {
      row.request_digest = String(values[2]);
      row.outcome = JSON.parse(String(values[3]));
    }
    if (sql.includes('INSERT INTO audit')) order.push('audit');
    if (sql.includes('INSERT INTO outbox_events')) order.push('event');
    return { rows: [], rowCount: 1 };
  });
  const instances: DurableContext[] = [];
  const dispatch = vi.fn(async (call: GatewayCall) => domain.operations[call.operation].example.output);
  const records = vi.mocked(withRecords);
  records.mockReset().mockImplementation(async (_pool, actor, service, key, work, check) => {
    const store: Records = {
      actor, service, client: { query } as unknown as Records['client'],
      map: <K, V>() => bindings as Map<K, V>, list: () => [], set: () => new Set(),
      secret: () => Buffer.from(key),
      seal: (_purpose, value) => {
        const handle = randomUUID();
        vault.set(handle, structuredClone(value));
        return handle;
      },
      open: <T>(_purpose: string, handle: string) => structuredClone(vault.get(handle)) as T,
    };
    order.push('lock');
    const result = await work(store);
    order.push('flush');
    await check?.();
    order.push('commit');
    return result;
  });
  function build(state: DurableContext) {
    instances.push(state);
    return { dispatch };
  }
  const create = (options?: PostgresServiceOptions<Service>) =>
    definePostgresService(domain, persistence, build, options);
  return { persistence, verify, create, build, dispatch, row, bindings, vault, query, order, instances, records };
}

it('checks the current writer before lock, after lock and before commit, even when returning a receipt', async () => {
  const f = fixture();
  f.verify.mockImplementation(() => { f.order.push('verify'); return true; });
  const replay = vi.fn();
  const service = f.create({ checkReplay: replay });
  const call = request();
  const first = await service.dispatch(call);
  expect(f.order).toEqual(['verify', 'lock', 'verify', 'audit', 'flush', 'verify', 'commit']);
  expect(f.row.request_digest).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.stringify(f.row)).not.toMatch(/ADMITTED|door-a|session/);
  const reordered = Object.fromEntries(Object.entries(call.input).reverse());
  expect(await f.create({ checkReplay: replay }).dispatch({ ...call, input: reordered, correlationId: 'new' })).toEqual(first);
  expect(replay).toHaveBeenCalledOnce();
  expect(f.instances[1]).not.toBe(f.instances[0]);
  expect(f.verify).toHaveBeenCalledTimes(6);
  replay.mockRejectedValueOnce(new ServiceError('FORBIDDEN'));
  await expect(service.dispatch(call)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(service.dispatch({ ...call, input: { ...call.input, doorId: 'other-door' } }))
    .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  await expect(service.dispatch({ ...call, authority: { ...call.authority!, shiftId: 'next' } }))
    .rejects.toMatchObject({ code: 'FORBIDDEN' });
  f.row.request_digest = '0'.repeat(64);
  await expect(service.dispatch(call)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(f.dispatch).toHaveBeenCalledOnce();
});

it.each([1, 2, 3])('revocation at writer check %i stops the transaction and suppresses wakeups', async stage => {
  const f = fixture();
  let checks = 0;
  f.verify.mockImplementation(() => ++checks !== stage);
  const wakeup = vi.fn();
  await expect(f.create().run(active, 'events.worker', (_service, state) => {
    state.afterCommit(wakeup);
  })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(wakeup).not.toHaveBeenCalled();
  expect(f.order).not.toContain('commit');
  expect(f.instances).toHaveLength(stage === 3 ? 1 : 0);
});

it('binds each private worker invocation, publishes scoped events and wakes only after commit', async () => {
  const f = fixture();
  const svc = f.create();
  const work = vi.fn(async (_instance: Service, state: DurableContext) => {
    state.beforeCommit(async () => { f.order.push('project'); });
    state.publish(event, 'admission-a');
    state.afterCommit(async () => { f.order.push('wake'); throw new Error('wakeup failed'); });
    return { value: 1 };
  });
  await expect(svc.run(active, 'events.worker', work)).resolves.toEqual({ value: 1 });
  expect(f.order).toEqual(['lock', 'project', 'event', 'audit', 'flush', 'commit', 'wake']);
  await expect(svc.run(active, 'other', work)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(svc.run({ ...active, role: 'bootstrap' }, 'events.worker', work)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(svc.run(active, 'events.worker', instance => instance)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(work).toHaveBeenCalledOnce();
});

it('rejects an unrelated domain, foreign scope, invalid payload or conflicting publication', async () => {
  const f = fixture();
  const publish = (message: unknown) => f.create().run(active, 'events.worker', (_, state) => state.publish(message, 'key'));
  for (const message of [null, { ...event, source: '/services/identity-and-tenancy' },
    { ...event, campusid: 'other' }, { ...event, type: 'other' }, { ...event, data: { ...event.data, secret: 'private' } }]) {
    await expect(publish(message)).rejects.toBeInstanceOf(ServiceError);
  }
  const none = { rows: [], rowCount: 0 };
  f.query.mockResolvedValueOnce(none).mockResolvedValueOnce(none);
  await expect(publish(event)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(f.order).not.toContain('commit');
});

it('persists a deliberate failed attempt and avoids replaying a refusal as a second attempt', async () => {
  const f = fixture(identity);
  const call = request(identity, 'verifySignIn');
  const keepRefusal = vi.fn(() => true);
  const service = f.create({ keepRefusal });
  f.dispatch.mockRejectedValueOnce(new ServiceError('UNAUTHENTICATED'));
  for (let i = 0; i < 2; i++) await expect(service.dispatch(call)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  expect(f.dispatch).toHaveBeenCalledOnce();
  expect(keepRefusal).toHaveBeenCalledExactlyOnceWith(call, 'UNAUTHENTICATED');
  expect(f.verify).toHaveBeenCalledWith(expect.objectContaining({ role: 'bootstrap' }), 'identity-and-tenancy.bootstrap');
  expect(f.order.filter(item => item === 'commit')).toHaveLength(2);
});

it('discards partial business changes, SQL, outbox, projections and wakeups on a default denial', async () => {
  const f = fixture();
  const project = vi.fn();
  const wake = vi.fn();
  vi.mocked(discardChanges).mockClear();
  const svc = definePostgresService(events, f.persistence, state => ({
    async dispatch() {
      state.beforeCommit(project);
      state.publish(event, 'admission-a');
      state.afterCommit(wake);
      throw new ServiceError('CONFLICT');
    },
  }));
  const call = request();
  for (let i = 0; i < 2; i++) await expect(svc.dispatch(call)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(discardChanges).toHaveBeenCalledOnce();
  expect(f.query.mock.calls.some(([sql]) => sql.startsWith('ROLLBACK TO SAVEPOINT'))).toBe(true);
  expect(project).not.toHaveBeenCalled();
  expect(wake).not.toHaveBeenCalled();
  expect(f.order.filter(item => item === 'audit')).toHaveLength(2);
  expect(f.order).not.toContain('event');
});

it.each([
  [identity, 'verifySignIn'], [identity, 'issueLoginCode'], [identity, 'issueVisitorHandoff'], [access, 'issueCampusCredential'],
] as const)('never stores or releases a second credential for %s / %s', async (domain, operation) => {
  const f = fixture(domain);
  const call = request(domain, operation);
  const first = await f.create().dispatch(call);
  expect(first).toBeDefined();
  expect([...f.vault.values()]).toEqual([expect.objectContaining({ outcome: { ok: false, code: 'UNKNOWN_OUTCOME' } })]);
  if (call.authority) {
    expect(await lookupCommittedReceipt(f.persistence, call.authority, operation, call.operationId!, 'status'))
      .toBe('PENDING');
  }
  await expect(f.create().dispatch(call)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
  expect(f.dispatch).toHaveBeenCalledOnce();
});

it('does not resolve a single-use command even when the handler persisted a refusal', async () => {
  const f = fixture(access);
  const operation = 'issueCampusCredential';
  const call = request(access, operation);
  f.dispatch.mockRejectedValueOnce(new ServiceError('FORBIDDEN'));
  await expect(f.create().dispatch(call)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(await lookupCommittedReceipt(f.persistence, call.authority!, operation, call.operationId!, 'status'))
    .toBe('PENDING');
  expect(f.dispatch).toHaveBeenCalledOnce();
});

it.each(['UNAUTHENTICATED', 'IDEMPOTENCY_CONFLICT', 'UNKNOWN_OUTCOME', 'UNAVAILABLE', 'INTERNAL'] as const)(
  'keeps a stored %s unresolved on a non-credential command', async code => {
    const f = fixture();
    const call = request();
    await f.create().dispatch(call);
    // Force a legacy or otherwise unexpected stored error without changing write policy.
    const prior = [...f.vault.values()][0] as { outcome: unknown };
    prior.outcome = { ok: false, code };
    expect(await lookupCommittedReceipt(f.persistence, call.authority!, 'validateEventTicket', call.operationId!, 'status'))
      .toBe('PENDING');
    expect(f.dispatch).toHaveBeenCalledOnce();
    expect(f.order.filter(step => step === 'audit')).toHaveLength(1);
  });

it('rolls back corrupt responses, unavailable dependencies and ambiguous results and never retries a commit', async () => {
  const f = fixture();
  expect(() => definePostgresService(events, { ...f.persistence, key: randomBytes(31) }, f.build)).toThrow();
  const svc = f.create();
  f.dispatch.mockResolvedValueOnce({ secret: 'redact' }).mockRejectedValueOnce(new ServiceError('UNAVAILABLE'));
  await expect(svc.dispatch(request())).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
  await expect(svc.dispatch(request())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  f.records.mockRejectedValueOnce(new UnknownCommitError(new Error('private details')));
  await expect(svc.dispatch(request())).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
  f.verify.mockRejectedValueOnce(new Error('private credentials'));
  await expect(svc.dispatch(request())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(f.order).not.toContain('commit');
  expect(f.dispatch).toHaveBeenCalledTimes(2);
});

it('reads current state in a fresh transaction each time, with no command receipt', async () => {
  const f = fixture();
  const requestRead = request(events, 'getEventOperation');
  const service = f.create();
  await service.dispatch(requestRead);
  await service.dispatch(requestRead);
  expect(f.instances[0]).not.toBe(f.instances[1]);
  expect(f.dispatch).toHaveBeenCalledTimes(2);
  expect(f.row.request_digest).toBe('');
});
