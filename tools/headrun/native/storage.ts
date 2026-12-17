import { createExpoShiftStorage, type ShiftStorage } from '@rmz/mobile-auth-session';
import { uuid } from 'expo';

const v4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isOperationId(value: unknown): value is string {
  return typeof value === 'string' && v4.test(value);
}

/** Expo delegates to the platform UUID generator on both iOS and Android. */
export function nativeUUID(): string {
  const value = uuid.v4();
  if (!isOperationId(value)) throw new Error('Native UUID unavailable');
  return value;
}

// Check persistence before activating a shift, dispatching a command or
// unlocking after a wipe. A fulfilled write alone cannot establish durability.
function verified(storage: ShiftStorage): ShiftStorage {
  const failure = () => new Error('Secure shift storage unavailable');
  return {
    ...storage,
    async rememberRevocation(ref) {
      await storage.rememberRevocation(ref);
      const saved = await storage.readRevocation();
      if (saved?.sessionId !== ref.sessionId || saved.version !== ref.version ||
          saved.bindingId !== ref.bindingId) throw failure();
    },
    async forgetRevocation() {
      await storage.forgetRevocation();
      if (await storage.readRevocation() !== null) throw failure();
    },
    async saveSecret(value) {
      await storage.saveSecret(value);
      if (await storage.readSecret() !== value) throw failure();
    },
    async clearSecret() {
      await storage.clearSecret();
      if (await storage.readSecret() !== null) throw failure();
    },
    async saveSlot(index, value) {
      await storage.saveSlot(index, value);
      if ((await storage.readSlots())[index] !== value) throw failure();
    },
    async clearSlot(index) {
      await storage.clearSlot(index);
      if ((await storage.readSlots())[index] !== null) throw failure();
    },
  };
}

// One installed operational app owns one controller fence, ordered SQLite cache
// and device-only SecureStore vault. Let the shared controller manage wipes,
// reservations and revocation retries. A failed open must never fall back to RAM.
let opening: Promise<ShiftStorage> | undefined;

export function openNativeStorage(): Promise<ShiftStorage> {
  opening ??= createExpoShiftStorage().then(verified).catch(() => {
    opening = undefined;
    throw new Error('Secure shift storage unavailable');
  });
  return opening;
}
