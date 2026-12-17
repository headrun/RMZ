import { id, revision } from '@rmz/contracts/core';
import type { OperationalApp, Revocation, ShiftStorage } from '../../../../packages/mobile-auth-session/src/index';
import { referenceStore } from '../../../../packages/api-clients/src/journal-store';
import { recoveryKey } from '../../client';

const positions = Array.from({ length: 24 }, (_, index) => index);
const encoder = new TextEncoder();

// The operational journal owns projection, recovery and acknowledgement. Here
// we only seal its slots, separately from the operator's in-memory login.
export function browserShiftStorage(app: OperationalApp): ShiftStorage {
  const store = referenceStore(window.indexedDB, new AbortController().signal, () => true);
  let device: ReturnType<typeof recoveryKey> | undefined;
  let secret: string | null = null;
  const last = new Map<string, Uint8Array>();

  async function sealContext(slot: string) {
    device ??= recoveryKey(app).catch(error => { device = undefined; throw error; });
    const { key, installationId } = await device;
    if (key.extractable || key.algorithm.name !== 'AES-GCM' || (key.algorithm as AesKeyAlgorithm).length !== 256) {
      throw new Error('Recovery key unavailable');
    }
    return { key, additionalData: encoder.encode(JSON.stringify([installationId, slot])) };
  }

  function location(index: number | 'logout') {
    if (index !== 'logout' && !positions.includes(index)) throw new Error('Invalid journal slot');
    return 'rmz.shift.v1.' + app + '.' + index;
  }

  async function read(index: number | 'logout') {
    const slot = location(index);
    const row = await store.read(slot);
    if (row === undefined) {
      last.delete(slot);
      return null;
    }
    const { key, additionalData } = await sealContext(slot);
    const body = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: row.slice(0, 12), additionalData }, key, row.slice(12),
    );
    last.set(slot, row);
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  }

  async function write(index: number | 'logout', body: string) {
    const slot = location(index);
    const { key, additionalData } = await sealContext(slot);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, encoder.encode(body));
    const bytes = new Uint8Array(12 + encrypted.byteLength);
    bytes.set(iv);
    bytes.set(new Uint8Array(encrypted), 12);
    await store.reserve(slot, bytes);
    last.set(slot, bytes);
  }

  async function clear(index: number | 'logout') {
    const slot = location(index);
    const bytes = last.get(slot);
    if (!bytes) throw new Error('Unknown recovery reference');
    // The shared store compares the complete record in the delete transaction.
    await store.remove(slot, bytes);
    last.delete(slot);
  }

  function project(ref: Revocation) {
    return { sessionId: id.parse(ref.sessionId), version: revision.parse(ref.version), bindingId: id.parse(ref.bindingId) };
  }

  return {
    async readRevocation() {
      const value = await read('logout');
      return value === null ? null : project(JSON.parse(value));
    },
    async rememberRevocation(ref) {
      const value = JSON.stringify(project(ref));
      const prior = await read('logout');
      if (prior === value) return;
      if (prior !== null) {
        // A retiring controller can finish after its tab released the lease.
        // Its successful remote logout must never clear a newer local binding.
        last.delete(location('logout'));
        throw new Error('Pending sign-out');
      }
      await write('logout', value);
    },
    forgetRevocation: () => clear('logout'),
    async saveSecret(value) { secret = value; },
    async readSecret() { return secret; },
    async clearSecret() { secret = null; },
    // Protected data lives only in the mounted QuerySession. There is no
    // secondary operator cache or push subscription in the browser pilot.
    async clearCache() {},
    openCache() {
      return { async get() { return null; }, async put() { throw new Error('Operator caching is disabled'); } };
    },
    readSlots: () => Promise.all(positions.map(read)),
    saveSlot: write,
    clearSlot: clear,
  };
}
