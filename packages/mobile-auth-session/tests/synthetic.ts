import type { Authority } from '@rmz/contracts/core';
import type { OperationalApp, Reconciliation, Revocation, ShiftAdapter } from '../src/index.ts';

/** Component tests only. Never imported by the installed or exported app. */
export function syntheticShift(app: OperationalApp, authority: Authority, commands: Reconciliation['commands']) {
  let secret: string | null = null;
  let reference: Revocation | null = null;
  const slots: (string | null)[] = [null, null, null, null];
  let index = 0;
  const clear = () => {};
  const adapter: ShiftAdapter = {
    app,
    async authenticateAndVerifyDuty() {
      return {
        app, authority, sessionVersion: 1, expiresAt: Date.now() + 60_000,
        secret: 'synthetic', bindingId: 'binding-test',
      };
    },
    async initializeScope() {},
    observe: () => clear,
    suppressPreviews: clear, stopPollingAndSubscriptions: clear, stopDevicesAndUploads: clear,
    cancelRequests: clear, clearQueriesAndMutations: clear, resetStoresAndForms: clear,
    resetNavigation: clear, clearTemporaryMedia: clear, removeNotifications: clear,
    async revoke() { return { sessionRevoked: true, bindingRevoked: true }; },
    storage: {
      async readRevocation() { return reference; },
      async rememberRevocation(ref) { reference = ref; },
      async forgetRevocation() { reference = null; },
      async saveSecret(value) { secret = value; },
      async readSecret() { return secret; },
      async clearSecret() { secret = null; },
      async clearCache() {},
      openCache: () => ({ async get() { return null; }, async put() {} }),
      async readSlots() { return slots.slice(); },
      async saveSlot(slot, value) { slots[slot] = value; },
      async clearSlot(slot) { slots[slot] = null; },
    },
    reconciliation: {
      commands, ttlMs: 60_000,
      newOperationId: () => 'aaaaaaaa-aaaa-4aaa-8aaa-' + String(++index).padStart(12, '0'),
      async authorize() { return 'eligible'; },
      async lookup() { throw new Error('No test status reader'); },
      async openCase(ref) { return { caseId: 'case-test', operationId: ref.operationId }; },
      storageUnavailable: clear,
    },
  };
  return adapter;
}
