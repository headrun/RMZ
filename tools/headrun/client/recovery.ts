import { ApiError } from '../../../packages/api-clients/src/index.ts';
import { portalSlug } from './context.ts';

export const journalTtlMs = 24 * 60 * 60 * 1000;
type Installation = Readonly<{ key: CryptoKey; installationId: string }>;

function valid(value: unknown): value is Installation {
  if (!value || typeof value !== 'object' || !('key' in value) || !('installationId' in value)) return false;
  const { key, installationId } = value;
  return typeof installationId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(installationId) &&
    key instanceof CryptoKey && key.type === 'secret' && !key.extractable && key.algorithm.name === 'AES-GCM' &&
    (key.algorithm as AesKeyAlgorithm).length === 256 && key.usages.length === 2 &&
    key.usages.includes('encrypt') && key.usages.includes('decrypt');
}

// Installation keys survive a change of operator. The journal separately
// authenticates each encrypted reference against the complete grant scope.
export async function recoveryKey(portal: string): Promise<Installation> {
  portalSlug(portal);
  let stage: 'key' | 'storage' = 'key';
  try {
    if (!window.isSecureContext) throw new Error();
    // Generate outside the transaction. Concurrent tabs serialize their
    // check-and-add and always return the same committed non-exportable key.
    const candidate = {
      installationId: crypto.randomUUID(),
      key: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
    };
    stage = 'storage';
    return await new Promise<Installation>((resolve, reject) => {
      const open = window.indexedDB.open('rmz.pilot.installations', 1);
      let failed = false;
      open.onblocked = open.onerror = () => { failed = true; reject(); };
      open.onupgradeneeded = () => {
        if (failed) open.transaction?.abort();
        else open.result.createObjectStore('keys');
      };
      open.onsuccess = () => {
        const db = open.result;
        try {
          if (failed) return;
          const transaction = db.transaction('keys', 'readwrite', { durability: 'strict' });
          transaction.onerror = transaction.onabort = () => reject();
          const store = transaction.objectStore('keys');
          const read = store.get(portal);
          let installation: Installation;
          read.onsuccess = () => {
            const value: unknown = read.result;
            if (value === undefined) {
              installation = candidate;
              store.add(candidate, portal);
            } else if (valid(value)) installation = value;
            else {
              stage = 'key';
              transaction.abort(); // Never rotate away an unresolved reference.
            }
          };
          transaction.oncomplete = () => resolve(Object.freeze(installation));
        } catch { reject(); }
        finally { db.close(); }
      };
    });
  } catch {
    throw Object.assign(new ApiError('UNAVAILABLE', 'journal'), { stage });
  }
}
