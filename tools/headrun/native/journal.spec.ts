import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { operations, type Authority } from '@rmz/contracts';
import type { PendingReference, Resolution } from '../../../packages/api-clients/src/browser-journal';
import type { SecureStoreOptions } from 'expo-secure-store';
import { openNativeJournal } from './journal';

// Observe what goes into the native keychain. Encryption and lock-state
// enforcement by the OS still require installed-device tests.
const store = vi.hoisted(() => {
  const rows = new Map<string, string>();
  function key(name: string, options?: SecureStoreOptions) {
    if (options?.keychainService !== 'rmz.headrun.employee.reconciliation.v1' ||
        options.keychainAccessible !== 9) throw new Error('Unprotected journal');
    return name;
  }
  return {
    rows, WHEN_UNLOCKED_THIS_DEVICE_ONLY: 9, isAvailableAsync: vi.fn(async () => true),
    getItemAsync: vi.fn(async (name: string, options?: SecureStoreOptions) => rows.get(key(name, options)) ?? null),
    setItemAsync: vi.fn(async (name: string, value: string, options?: SecureStoreOptions) => {
      rows.set(key(name, options), value);
    }),
    deleteItemAsync: vi.fn(async (name: string, options?: SecureStoreOptions) => { rows.delete(key(name, options)); }),
  };
});
vi.mock('expo-secure-store', () => store);
vi.mock('expo', () => ({
  uuid: {
    v4: () => randomUUID(), namespace: { url: 'url' },
    v5: (value: string, namespace: string) => createHash('sha256').update(namespace + value).digest('hex'),
  },
}));

const operation = 'createServiceRequest';
const actor: Authority = {
  tenant: 'headrun', campus: 'headrun-pilot', role: 'employee', principal: 'member-a', resource: 'tower-a',
  grantId: 'grant-a', grantVersion: 1, sessionId: 'login-a', permissions: [operations[operation].permission],
};
const confirmed = ({ operation, id }: PendingReference): Resolution => ({ operation, id, status: 'CONFIRMED' });
function setup() {
  const authorize = vi.fn(async () => true);
  const lookup = vi.fn(async (ref: PendingReference, _signal: AbortSignal) => confirmed(ref));
  const matches = vi.fn(() => true);
  const options = { api: { matches }, authority: actor, ttlMs: 60_000, authorize, lookup, portal: 'customer' };
  const open = (overrides?: Partial<Authority>) =>
    openNativeJournal({ ...options, authority: { ...actor, ...overrides } });
  return { open, options, authorize, lookup, matches };
}
beforeEach(() => {
  store.rows.clear();
  vi.clearAllMocks();
  vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
});
afterEach(() => { vi.restoreAllMocks(); });

it('retains only the exact grant and opaque receipt across a locked session and a fresh sign-in', async () => {
  const { open, lookup } = setup();
  const first = await open();
  const id = await first.portal.reserve(operation);
  const [[key, row]] = [...store.rows];
  expect(key).not.toContain(actor.principal);
  expect(JSON.parse(row)).toEqual([
    JSON.stringify([actor.principal, actor.tenant, actor.campus, actor.role, actor.resource, actor.grantId, 1]),
    operation, id, Date.now(), Date.now() + 60_000, 'UNCONFIRMED',
  ]);
  first.close();
  await expect(first.pending()).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  const next = await open({ sessionId: 'login-b' });
  expect(await next.pending()).toMatchObject({ id, operation, state: 'UNCONFIRMED' });
  await expect(next.reserve(randomUUID(), operation)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
  await expect(next.acknowledge(randomUUID())).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
  expect(lookup).not.toHaveBeenCalled();
  await next.acknowledge(id, 'CONFIRMED');
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(await next.pending()).toBeUndefined();
  expect(await next.review()).toBe('RESOLVED');
  expect(store.rows.size).toBe(0);
});

it('keeps other grant scopes isolated and blocks credentials, SOS and unpermitted actions', async () => {
  const { options, open, authorize, lookup } = setup();
  const journal = await open();
  for (const other of [{ tenant: 'other' }, { campus: 'elsewhere' }, { role: 'guard' },
    { shiftId: 'shift-a' }, { grantVersion: 0 }]) await expect(open(other)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(openNativeJournal({ ...options, portal: 'security' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(openNativeJournal({ ...options, ttlMs: 0 })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  await expect(journal.partner()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  for (const name of ['requestOtp', 'verifySignIn', 'issueCampusCredential', 'issueLoginCode',
    'createIncident', 'updateIncidentLocation'] as const) {
    await expect(journal.reserve(randomUUID(), name)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  }
  await expect(journal.reserve('contact@example.invalid', operation)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  await expect(journal.acknowledge('123456')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  await expect(journal.reserve(randomUUID(), 'createVisit')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  authorize.mockResolvedValueOnce(false);
  await expect(journal.reserve(randomUUID(), operation)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(store.setItemAsync).not.toHaveBeenCalled();
  await journal.reserve(randomUUID(), operation);
  for (const other of [{ principal: 'member-b' }, { resource: 'tower-b' },
    { grantId: 'grant-b' }, { grantVersion: 2 }]) expect(await (await open(other)).pending()).toBeUndefined();
  await expect((await open({ permissions: [] })).review()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(lookup).not.toHaveBeenCalled();
});

it('preserves pending work through missing receipts, offline lookup, mismatch, rejection and expiry', async () => {
  const { open, lookup } = setup();
  const journal = await open();
  const id = await journal.portal.reserve(operation);
  lookup.mockRejectedValueOnce(new Error('private transport detail'))
    .mockResolvedValueOnce({ operation, id, status: 'PENDING' })
    .mockResolvedValueOnce({ operation, id: randomUUID(), status: 'CONFIRMED' })
    .mockResolvedValueOnce({ operation: 'createVisit', id, status: 'REJECTED' })
    .mockResolvedValueOnce({ operation, id, status: 'REJECTED' });
  await expect(journal.review()).rejects.toThrow('temporarily unavailable');
  for (let i = 0; i < 3; i++) expect(await journal.review()).toBe('PENDING');
  await expect(journal.acknowledge(id, 'CONFIRMED')).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
  vi.mocked(Date.now).mockReturnValue(Date.now() + 60_000);
  expect(await journal.pending()).toMatchObject({ id, state: 'EXPIRED' });
  expect(await journal.review()).toBe('PENDING');
  lookup.mockResolvedValueOnce({ operation, id, status: 'TRANSFERRED', caseId: '' })
    .mockResolvedValueOnce({ operation, id, status: 'TRANSFERRED', caseId: 'case-a' });
  expect(await journal.review()).toBe('PENDING');
  expect(store.deleteItemAsync).not.toHaveBeenCalled();
  expect(await journal.review()).toBe('RESOLVED');
});

it('rejects a lost grant or late lookup after lock without deleting the receipt', async () => {
  const { open, lookup, matches, authorize } = setup();
  const first = await open();
  const id = await first.portal.reserve(operation);
  lookup.mockImplementationOnce(async ref => {
    authorize.mockResolvedValueOnce(false);
    return confirmed(ref);
  });
  await expect(first.review()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  lookup.mockImplementationOnce(async (ref, signal) => {
    first.close();
    expect(signal.aborted).toBe(true);
    return confirmed(ref);
  });
  await expect(first.review()).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  const next = await open({ sessionId: 'login-b' });
  expect(await next.pending()).toMatchObject({ id });
  matches.mockReturnValue(false);
  await expect(next.review()).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  expect(store.deleteItemAsync).not.toHaveBeenCalled();
});

it('serializes concurrent reservations and a late acknowledgement cannot erase a replacement', async () => {
  const { open, lookup } = setup();
  const first = await open();
  const fresh = await open({ sessionId: 'login-b' });
  const reservations = await Promise.allSettled([first.portal.reserve(operation), fresh.portal.reserve(operation)]);
  expect(reservations.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
  expect(store.setItemAsync).toHaveBeenCalledTimes(1);
  const replacement = randomUUID();
  lookup.mockImplementationOnce(async ref => {
    expect(await fresh.review()).toBe('RESOLVED');
    await fresh.reserve(replacement, operation);
    return confirmed(ref);
  });
  await expect(first.review()).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
  expect(await fresh.pending()).toMatchObject({ id: replacement });
});

it('fails closed on storage errors, mismatched scope, corrupt rows and silent write failures', async () => {
  const { open, lookup } = setup();
  store.isAvailableAsync.mockResolvedValueOnce(false);
  await expect(open()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  const journal = await open();
  store.getItemAsync.mockRejectedValueOnce(new Error('private keychain detail'));
  await expect(journal.review()).rejects.toThrow('temporarily unavailable');
  store.setItemAsync.mockResolvedValueOnce(undefined);
  await expect(journal.reserve(randomUUID(), operation)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  const id = await journal.portal.reserve(operation);
  const [[slot, raw]] = [...store.rows];
  for (const damaged of ['{', '[]', raw.replace(actor.principal, 'wrong'), raw.replace(id, 'invalid')]) {
    store.rows.set(slot, damaged);
    await expect(journal.review()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(journal.portal.reserve(operation)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
  }
  expect(lookup).not.toHaveBeenCalled();
  store.rows.set(slot, raw);
  store.deleteItemAsync.mockResolvedValueOnce(undefined);
  await expect(journal.acknowledge(id)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(await journal.pending()).toMatchObject({ id });
});
