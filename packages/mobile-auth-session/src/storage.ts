import { id, revision, type Authority } from '@rmz/contracts/core';
import type * as SecureStore from 'expo-secure-store';

export type Revocation = Readonly<{
  sessionId: string;
  version: number;
  bindingId: string;
}>;

export interface OperatorCache {
  get(operation: string): Promise<string | null>;
  put(operation: string, resultRef: string, expiresAt: number): Promise<void>;
}

// Device-only entries are encrypted individually so no plaintext index, partial
// index update or oversized SecureStore blob can strand a pending submission.
export interface ShiftStorage {
  /** Distinct handles to the same device vault must use the same opaque key. */
  readonly coordinationKey?: object;
  readRevocation(): Promise<Revocation | null>;
  rememberRevocation(ref: Revocation): Promise<void>;
  forgetRevocation(): Promise<void>;
  saveSecret(value: string): Promise<void>;
  readSecret(): Promise<string | null>;
  clearSecret(): Promise<void>;
  clearCache(): Promise<void>;
  openCache(authority: Authority, signal: AbortSignal, dutyEnd: number): OperatorCache;
  readSlots(): Promise<(string | null)[]>;
  saveSlot(index: number, value: string): Promise<void>;
  clearSlot(index: number): Promise<void>;
}

// This registry only sequences wipes on the same vault. It has no identity,
// credential, cached work, authority or global query client. Weak ownership
// lets a disposed test vault or app installation disappear independently.
interface CleanupFence {
  owner?: AbortController;
  draining?: Promise<void>;
}
const wipes = new WeakMap<object, CleanupFence>();
const installation = Object.freeze({});

export function cleanupFence(storage: ShiftStorage) {
  const key = storage.coordinationKey ?? storage;
  let fence = wipes.get(key);
  if (!fence) {
    fence = {};
    wipes.set(key, fence);
  }
  return fence;
}

type Keychain = Pick<typeof SecureStore,
  'WHEN_UNLOCKED_THIS_DEVICE_ONLY' | 'getItemAsync' | 'setItemAsync' | 'deleteItemAsync'>;

interface CacheDatabase {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, ...params: (string | number)[]): Promise<unknown>;
  getFirstAsync<T>(sql: string, ...params: (string | number)[]): Promise<T | null>;
}

export function revocationRef(ref: Revocation): Revocation {
  return Object.freeze({
    sessionId: id.parse(ref.sessionId),
    version: revision.parse(ref.version),
    bindingId: id.parse(ref.bindingId),
  });
}

export async function createExpoShiftStorage(): Promise<ShiftStorage> {
  const secure = await import('expo-secure-store');
  if (!await secure.isAvailableAsync()) throw new Error('Secure storage unavailable');
  const sqlite = await import('expo-sqlite');
  const db = await sqlite.openDatabaseAsync('rmz-shift-cache.db');
  return createDeviceStorage(secure, db, installation);
}

export async function createDeviceStorage(secure: Keychain, db: CacheDatabase,
  coordinationKey: object = secure): Promise<ShiftStorage> {
  const keys = (keychainService: string) => {
    const options = { keychainService, keychainAccessible: secure.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
    return {
      read: (key: string) => secure.getItemAsync(key, options),
      write: (key: string, value: string) => secure.setItemAsync(key, value, options),
      clear: (key: string) => secure.deleteItemAsync(key, options),
    };
  };

  const operator = keys('rmz.shift.operator.v1');
  const device = keys('rmz.shift.reconciliation.v1');
  const slots = Array.from({ length: 24 }, (_, n) => 'pending.' + n);
  await db.execAsync(`
    PRAGMA journal_mode = DELETE;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS shift_cache (
      scope_key TEXT NOT NULL, operation TEXT NOT NULL, result_ref TEXT NOT NULL,
      expires_at INTEGER NOT NULL, PRIMARY KEY (scope_key, operation)
    )
  `);

  // A queued clear runs after all writes already accepted. An old cache handle
  // cannot recreate data once its generation signal has been aborted.
  let tail = Promise.resolve();
  function ordered<T>(task: () => Promise<T>) {
    const value = tail.then(task);
    tail = value.then(() => undefined, () => undefined);
    return value;
  }

  return {
    coordinationKey,
    async readRevocation() {
      const value = await device.read('revocation');
      return value === null ? null : revocationRef(JSON.parse(value));
    },
    rememberRevocation: ref => device.write('revocation', JSON.stringify(revocationRef(ref))),
    forgetRevocation: () => device.clear('revocation'),
    saveSecret: value => operator.write('credential', value),
    readSecret: () => operator.read('credential'),
    clearSecret: () => operator.clear('credential'),
    async clearCache() {
      await ordered(() => db.runAsync('DELETE FROM shift_cache'));
    },
    openCache(auth, signal, dutyEnd) {
      const key = JSON.stringify([auth.principal, auth.tenant, auth.campus, auth.role,
        auth.resource, auth.shiftId, auth.grantId, auth.grantVersion, auth.sessionId]);
      function check(operation: string) {
        if (signal.aborted || Date.now() >= dutyEnd || !auth.permissions.includes(operation)) {
          throw new Error('Inactive cache scope');
        }
      }
      return {
        get: operation => ordered(async () => {
          check(operation);
          await db.runAsync('DELETE FROM shift_cache WHERE expires_at <= ?', Date.now());
          const row = await db.getFirstAsync<{ result_ref: string; expires_at: number }>(
            'SELECT result_ref, expires_at FROM shift_cache WHERE scope_key = ? AND operation = ?',
            key, operation,
          );
          check(operation);
          return row && row.expires_at > Date.now() ? id.parse(row.result_ref) : null;
        }),
        put: (operation, ref, expiresAt) => ordered(async () => {
          check(operation);
          if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > dutyEnd) {
            throw new Error('Invalid cache expiry');
          }
          await db.runAsync('INSERT OR REPLACE INTO shift_cache VALUES (?, ?, ?, ?)',
            key, operation, id.parse(ref), expiresAt);
        }),
      };
    },
    readSlots: () => Promise.all(slots.map(device.read)),
    saveSlot: (index, value) => device.write(slots[index], value),
    clearSlot: index => device.clear(slots[index]),
  };
}
