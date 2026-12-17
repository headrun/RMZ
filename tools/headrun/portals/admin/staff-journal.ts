import type { Authority } from '@rmz/contracts';
import { z } from 'zod';
import { ApiError } from '../../../../packages/api-clients/src/index.ts';
import { referenceStore } from '../../../../packages/api-clients/src/journal-store.ts';
import { journalTtlMs, recoveryKey } from '../../client/recovery.ts';
import { staffResult, type StaffCommand } from '../../staff/contracts.ts';

// This private, MFA-bound host command is separate from the sample S01 duty.
// Never give the administrator a general grant-revocation permission to track it.
const reference = staffResult.omit({ ok: true }).extend({ createdAt: z.int().positive() });
export type StaffReference = z.infer<typeof reference>;

export async function staffJournal(actor: Authority, signal: AbortSignal, check: () => void) {
  const { installationId, key } = await recoveryKey('admin');
  check();
  const encoder = new TextEncoder();
  const additionalData = encoder.encode(JSON.stringify(['rmz:pilot:staff:v1', installationId, actor.principal,
    actor.tenant, actor.campus, actor.role, actor.resource, actor.grantId, actor.grantVersion]));
  const digest = await crypto.subtle.digest('SHA-256', additionalData);
  const address = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  const store = referenceStore(window.indexedDB, signal, () => !signal.aborted);

  function entry(value: StaffReference, bytes: Uint8Array) {
    return { value, clear: async () => { check(); await store.remove(address, bytes); } };
  }
  return {
    async pending() {
      check();
      const bytes = await store.read(address);
      if (!bytes) return;
      if (bytes.length < 29 || bytes.length > 512) throw new ApiError('UNAVAILABLE', 'journal');
      const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData },
        key, bytes.slice(12));
      const value = reference.parse(JSON.parse(new TextDecoder().decode(plaintext)));
      check();
      if (Date.now() < value.createdAt || Date.now() >= value.createdAt + journalTtlMs) {
        throw new ApiError('UNKNOWN_OUTCOME', value.operationId);
      }
      return entry(value, bytes);
    },
    async reserve({ slotId, action, operationId, expectedRevision }: StaffCommand) {
      const value = reference.parse({ operationId, slotId, action, revision: expectedRevision + 1, createdAt: Date.now() });
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key,
        encoder.encode(JSON.stringify(value)));
      const bytes = new Uint8Array(12 + sealed.byteLength);
      bytes.set(iv);
      bytes.set(new Uint8Array(sealed), 12);
      check();
      await store.reserve(address, bytes);
      check();
      return entry(value, bytes);
    },
  };
}
