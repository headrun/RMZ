import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { createShiftController, type Duty, type OperatorCache, type PendingRef,
  type Revocation, type ShiftAdapter, type ShiftSession } from '../src/index.ts';
import { createDeviceStorage } from '../src/storage.ts';

export const arrival = 'visitors-and-parcels.checkInVisitor';
export const parcel = 'visitors-and-parcels.collectParcel';
export const draft = 'visitors-and-parcels.receiveParcelDraft';

export function duty(principal = 'operator-A'): Duty {
  return {
    app: 'front-office',
    authority: {
      principal, tenant: 'tenant-T1', campus: 'campus-C1', role: 'reception', resource: 'desk-1',
      shiftId: 'duty-' + principal, sessionId: randomUUID(), grantId: 'grant-' + principal,
      grantVersion: 2, permissions: [arrival, parcel, draft],
    },
    sessionVersion: 1, bindingId: randomUUID(), secret: randomUUID(), expiresAt: Date.now() + 60_000,
  };
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(complete => { resolve = complete; });
  return { promise, resolve };
}

export function active(controller: ReturnType<typeof createShiftController>) {
  const session = controller.getSnapshot();
  assert.equal(session.phase, 'active');
  assert.equal(session.isCurrent(), true);
  return session;
}

export function covered(session: ShiftSession) {
  assert.equal(session.isCurrent(), false);
  for (const field of ['scope', 'shiftId', 'signal', 'submit', 'recover', 'acceptsHint']) {
    assert.equal(field in session, false);
  }
}

// Exercise the production SQL and keychain options. This encrypted test double
// simulates key separation and process restart, not native device acceptance.
export async function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  const keys = new Map<string, Buffer>();
  const encrypted = new Map<string, Buffer>();
  const keychain: Parameters<typeof createDeviceStorage>[0] = {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 9,
    async setItemAsync(key, value, options) {
      const service = options?.keychainService;
      assert.ok(service);
      assert.equal(options.keychainAccessible, 9);
      if (!keys.has(service)) keys.set(service, randomBytes(32));
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', keys.get(service)!, iv);
      cipher.setAAD(Buffer.from(key));
      const bytes = Buffer.concat([iv, cipher.update(value), cipher.final(), cipher.getAuthTag()]);
      encrypted.set(service + '/' + key, bytes);
    },
    async getItemAsync(key, options) {
      const service = options?.keychainService;
      assert.ok(service);
      const bytes = encrypted.get(service + '/' + key);
      if (!bytes) return null;
      const cipher = createDecipheriv('aes-256-gcm', keys.get(service)!, bytes.subarray(0, 12));
      cipher.setAAD(Buffer.from(key));
      cipher.setAuthTag(bytes.subarray(-16));
      return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString();
    },
    async deleteItemAsync(key, options) {
      encrypted.delete(options?.keychainService + '/' + key);
    },
  };
  const openStorage = () => createDeviceStorage(keychain, {
    async execAsync(sql) { db.exec(sql); },
    async runAsync(sql, ...args) { db.prepare(sql).run(...args); },
    async getFirstAsync<T>(sql: string, ...args: (number | string)[]) {
      return (db.prepare(sql).get(...args) as T | undefined) ?? null;
    },
  });
  const storage = await openStorage();
  const state = {
    next: duty() as Duty | null,
    cache: undefined as OperatorCache | undefined,
    calls: [] as string[],
    control: undefined as Parameters<ShiftAdapter['observe']>[0] | undefined,
    secrets: [] as string[],
    revoked: [] as Revocation[],
    lookups: [] as { ref: PendingRef; principal: string; sessionId: string }[],
    committed: new Map<string, string>(),
    cases: [] as PendingRef[],
    forms: [] as string[],
    offline: false,
    bindingPending: false,
  };
  function record(name: string) { state.calls.push(name); }
  const adapter: ShiftAdapter = {
    app: 'front-office',
    storage,
    async authenticateAndVerifyDuty() {
      record('verify');
      if (state.next) state.secrets.push(state.next.secret);
      return state.next;
    },
    async initializeScope(_auth, cache) { record('initialize'); state.cache = cache; },
    observe(listener) { state.control = listener; return () => { state.control = undefined; }; },
    suppressPreviews: () => record('suppress'),
    stopPollingAndSubscriptions: () => record('stop'),
    stopDevicesAndUploads: () => record('cancel devices'),
    cancelRequests: () => record('cancel requests'),
    clearQueriesAndMutations: () => record('erase queries'),
    resetNavigation: () => record('erase navigation'),
    resetStoresAndForms() { record('erase stores'); state.forms.length = 0; },
    clearTemporaryMedia: () => record('erase media'),
    removeNotifications: () => record('remove delivered'),
    async revoke(ref) {
      state.revoked.push(ref);
      if (state.offline) throw new Error('offline');
      return { sessionRevoked: true, bindingRevoked: !state.bindingPending };
    },
    reconciliation: {
      commands: { [arrival]: 'routine', [parcel]: 'physical', [draft]: 'routine' },
      ttlMs: 30_000,
      newOperationId: randomUUID,
      async authorize(_ref, auth) { return auth.principal === 'unrelated' ? 'denied' : 'eligible'; },
      async lookup(ref, auth) {
        state.lookups.push({ ref, principal: auth.principal, sessionId: auth.sessionId });
        const { operationId } = ref;
        const resultRef = state.committed.get(operationId);
        return resultRef ? { state: 'committed', operationId, resultRef } : { state: 'missing', operationId };
      },
      async openCase(ref) {
        state.cases.push(ref);
        return { operationId: ref.operationId, caseId: randomUUID() };
      },
      storageUnavailable() { record('staffed review'); },
    },
  };
  const controllers: ReturnType<typeof createShiftController>[] = [];
  function boot() {
    const controller = createShiftController(adapter);
    controllers.push(controller);
    return controller;
  }
  t.after(async () => {
    for (const controller of controllers) {
      if (controller.getSnapshot().phase === 'active') await controller.lock();
    }
    db.close();
  });
  return { state, adapter, boot, openStorage, encrypted, keys, db };
}
