import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { createShiftController, type ShiftStorage } from '@rmz/mobile-auth-session';
import type { SecureStoreOptions } from 'expo-secure-store';
import { uuid } from 'expo';
import { syntheticShift } from '../../../packages/mobile-auth-session/tests/synthetic';
import { nativeUUID, openNativeStorage } from './storage';

// Use the production controller, storage adapter and SQL. Only the Expo
// platform bridges are replaced in this synthetic headless suite.
const db = new DatabaseSync(':memory:');
const values = new Map<string, string>();
function address(key: string, options?: SecureStoreOptions) {
  if (options?.keychainAccessible !== 9 || !options.keychainService) throw new Error('Unprotected entry');
  return options.keychainService + '/' + key;
}
const available = vi.fn(async () => true);
const save = vi.fn(async (key: string, value: string, options?: SecureStoreOptions) => {
  values.set(address(key, options), value);
});
const erase = vi.fn(async (key: string, options?: SecureStoreOptions) => { values.delete(address(key, options)); });
vi.mock('expo', () => ({ uuid: { v4: vi.fn(() => randomUUID()) } }));
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 9, isAvailableAsync: available, setItemAsync: save, deleteItemAsync: erase,
  getItemAsync: async (key: string, options?: SecureStoreOptions) => values.get(address(key, options)) ?? null,
}));
vi.mock('expo-sqlite', () => ({
  async openDatabaseAsync(name: string) {
    if (name !== 'rmz-shift-cache.db') throw new Error('Wrong database');
    return {
      async execAsync(sql: string) { db.exec(sql); },
      async runAsync(sql: string, ...params: (string | number)[]) { db.prepare(sql).run(...params); },
      async getFirstAsync(sql: string, ...params: (string | number)[]) {
        return db.prepare(sql).get(...params) ?? null;
      },
    };
  },
}));

const operation = 'visitors-and-parcels.logParcel';
function desk(storage: ShiftStorage, principal = 'operator-a') {
  const actor = {
    principal, sessionId: randomUUID(), tenant: 'headrun', campus: 'headrun-pilot',
    resource: 'desk-a', role: 'reception', shiftId: 'shift-' + principal, grantId: 'grant-' + principal,
    grantVersion: 1, permissions: [operation],
  };
  const adapter = syntheticShift('front-office', actor, { [operation]: 'physical' });
  adapter.storage = storage;
  adapter.reconciliation.newOperationId = nativeUUID;
  return { actor, adapter, controller: createShiftController(adapter) };
}
function active({ controller }: ReturnType<typeof desk>) {
  const session = controller.getSnapshot();
  if (session.phase !== 'active') throw new Error('Failed to open shift');
  return session;
}
beforeEach(() => { values.clear(); });
afterAll(() => { db.close(); });

it('requires a platform UUIDv4 and never falls back to an in-memory shift vault', async () => {
  expect(nativeUUID()).not.toBe(nativeUUID());
  vi.mocked(uuid.v4).mockReturnValueOnce('not-an-id');
  expect(() => nativeUUID()).toThrow('Native UUID unavailable');
  vi.resetModules();
  const isolated = await import('./storage');
  available.mockResolvedValueOnce(false);
  await expect(isolated.openNativeStorage()).rejects.toThrow('Secure shift storage unavailable');
  const [first, second] = await Promise.all([isolated.openNativeStorage(), isolated.openNativeStorage()]);
  expect(first).toBe(second);
  expect(first.coordinationKey).toBeDefined();
});

it('blocks dispatch on a failed keychain write and keeps the tablet locked on a failed wipe', async () => {
  const storage = await openNativeStorage();
  const duty = desk(storage);
  await duty.controller.resume();
  const shift = active(duty);
  const send = vi.fn(async () => 'never');
  const support = vi.fn();
  duty.adapter.reconciliation.storageUnavailable = support;
  save.mockResolvedValueOnce(undefined);
  expect(await shift.submit({ operation, businessRef: 'parcel-a' }, send)).toEqual({ state: 'support' });
  expect(support).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
  erase.mockRejectedValueOnce(new Error('device locked'));
  const wipe = shift.lock('idle');
  expect(shift.isCurrent()).toBe(false);
  await wipe;
  expect(duty.controller.getSnapshot().phase).toBe('cleanupFailed');
  await duty.controller.resume();
  expect(duty.controller.getSnapshot().phase).toBe('cleanupFailed');
  await duty.controller.retryCleanup();
  expect(duty.controller.getSnapshot().phase).toBe('locked');
  expect(await storage.readSecret()).toBeNull();
});

it.each(['before receipt', 'after commit'])('recovers a lost parcel reply %s without replay or implicit custody', async loss => {
  const storage = await openNativeStorage();
  const outgoing = desk(storage);
  const offline = vi.fn(async () => { throw new Error('offline'); });
  outgoing.adapter.revoke = offline;
  await outgoing.controller.resume();
  const shift = active(outgoing);
  const cache = storage.openCache(outgoing.actor, shift.signal, Date.now() + 60_000);
  await cache.put(operation, 'result-a', Date.now() + 30_000);
  expect(await cache.get(operation)).toBe('result-a');
  const send = vi.fn(async (_id: string) => { throw new Error('lost reply'); });
  const form = { operation, businessRef: 'parcel-a', draft: 'discard me', credential: 'one-time-code' };
  expect(await shift.submit(form, send)).toEqual({ state: 'pending' });
  const [[commandId]] = send.mock.calls;
  const handover = shift.lock('handover');
  await expect(cache.get(operation)).rejects.toThrow('Inactive cache scope');
  await handover;
  expect(outgoing.controller.getSnapshot().phase).toBe('revocationPending');
  expect((await storage.readRevocation())?.sessionId).toBe(outgoing.actor.sessionId);
  expect(await storage.readSecret()).toBeNull();
  expect(db.prepare('SELECT result_ref FROM shift_cache').all()).toEqual([]);
  const row = (await storage.readSlots())[0]!;
  expect(row).toContain(commandId);
  for (const secret of [outgoing.actor.sessionId, form.draft, form.credential]) expect(row).not.toContain(secret);
  expect([...values.keys()].every(key => key.startsWith('rmz.shift.reconciliation.v1/'))).toBe(true);

  const next = desk(await openNativeStorage(), 'operator-b');
  const revoke = vi.fn(async () => ({ sessionRevoked: true, bindingRevoked: true }));
  next.adapter.revoke = revoke;
  const lookup = vi.fn(async () => loss === 'after commit'
    ? { state: 'committed' as const, operationId: commandId, resultRef: 'parcel-b' }
    : { state: 'missing' as const, operationId: commandId });
  next.adapter.reconciliation.lookup = lookup;
  await next.controller.resume();
  expect(revoke).toHaveBeenCalledWith(expect.objectContaining({ sessionId: outgoing.actor.sessionId }), expect.anything());
  const replacement = active(next);
  await outgoing.controller.retryCleanup();
  expect((await storage.readRevocation())?.sessionId).toBe(next.actor.sessionId);
  expect(await shift.submit(form, send)).toEqual({ state: 'stale' });
  expect(await replacement.recover()).toEqual([]);
  expect(lookup).not.toHaveBeenCalled();
  next.adapter.reconciliation.authorize = async () => 'accepted';
  const [recovered] = await replacement.recover();
  expect(recovered.state).toBe(loss === 'after commit' ? 'committed' : 'revalidate');
  expect(lookup).toHaveBeenCalledWith(expect.objectContaining({ operationId: commandId,
    principal: outgoing.actor.principal }), expect.objectContaining({ principal: next.actor.principal }), replacement.signal);
  if (recovered.state === 'committed') expect(await recovered.acknowledge()).toBe(true);
  else if (recovered.state === 'revalidate') expect(await recovered.transferToCase()).toBe(true);
  expect((await storage.readSlots()).every(value => value === null)).toBe(true);
  expect(send).toHaveBeenCalledOnce();
  await replacement.lock('handover');
});
