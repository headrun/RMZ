import { authority, id, type Authority, type Scope } from '@rmz/contracts/core';
import { createJournal, type Generation, type Outcome, type Reconciliation,
  type Recovery, type Submission } from './journal.ts';
import { cleanupFence, revocationRef, type OperatorCache, type Revocation, type ShiftStorage } from './storage.ts';

const duties = {
  security: ['guard'],
  'parking-valet': ['parking', 'valet'],
  'delivery-runner': ['runner'],
  facilities: ['facilities'],
  'front-office': ['reception', 'lobby-manager'],
} as const;

export type OperationalApp = keyof typeof duties;
export type LockReason = 'idle' | 'expired' | 'sign-out' | 'handover' | 'reassigned' | 'background';
type LockedPhase = 'locked' | 'cleaning' | 'cleanupFailed' | 'revocationPending' | 'checking';

export type Duty = {
  app: OperationalApp;
  authority: Authority;
  sessionVersion: number;
  bindingId: string;
  expiresAt: number;
  secret: string;
};

type Cleanup = () => void | Promise<void>;

export interface ShiftAdapter {
  app: OperationalApp;
  storage: ShiftStorage;
  reconciliation: Reconciliation;
  // Must perform fresh authentication and verify the current duty on the writer.
  // expiresAt is the earliest of grant, session and shift expiry.
  authenticateAndVerifyDuty(signal: AbortSignal): Promise<Duty | null>;
  initializeScope(auth: Authority, cache: OperatorCache, signal: AbortSignal): Promise<void>;
  observe(onChange: (reason: LockReason | 'reconnect') => void): () => void;
  suppressPreviews(): void;
  stopPollingAndSubscriptions: Cleanup;
  stopDevicesAndUploads: Cleanup;
  cancelRequests: Cleanup;
  clearQueriesAndMutations: Cleanup;
  resetStoresAndForms: Cleanup;
  resetNavigation: Cleanup;
  clearTemporaryMedia: Cleanup;
  removeNotifications: Cleanup;
  // Uses independently authorised device cleanup, never an old bearer.
  revoke(ref: Revocation, signal?: AbortSignal): Promise<{ sessionRevoked: boolean; bindingRevoked: boolean }>;
}

interface SessionControls {
  readonly generation: number;
  isCurrent(): boolean;
  lock(reason?: LockReason): Promise<void>;
  resume(): Promise<void>;
  retryCleanup(): Promise<void>;
}

export type ShiftHint = Readonly<Scope & {
  app: OperationalApp;
  bindingId: string;
  shiftId: string;
  operation: string;
  version: number;
}>;

export type ShiftSession = SessionControls & (
  | { readonly phase: LockedPhase }
  | {
    readonly phase: 'active';
    readonly scope: Readonly<Scope>;
    readonly shiftId: string;
    readonly signal: AbortSignal;
    acceptsHint(hint: ShiftHint, lastVersion: number): boolean;
    submit<T>(input: Submission, send: (operationId: string, signal: AbortSignal) => Promise<T>):
      Promise<Outcome<T>>;
    recover(): Promise<Recovery[]>;
  }
);

function runAll(steps: Cleanup[]) {
  // Also catch synchronous failure. Never skip sibling erasures.
  return Promise.allSettled(steps.map(async step => step()))
    .then(outcomes => outcomes.every(outcome => outcome.status === 'fulfilled'));
}

async function revokeWithinDeadline(device: ShiftAdapter, ref: Revocation) {
  const attempt = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>(resolve => {
    timer = setTimeout(() => {
      resolve(undefined);
      attempt.abort();
    }, 10_000);
  });
  try {
    // A native transport may ignore cancellation. Only the winning attempt
    // can acknowledge a binding. A late receipt never touches device storage.
    const receipt = await Promise.race([device.revoke(ref, attempt.signal), deadline]);
    return receipt?.sessionRevoked === true && receipt.bindingRevoked === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export interface ShiftIntegration {
  connect(auth: Authority, signal: AbortSignal): Promise<void>;
  lookup?: Reconciliation['lookup'];
}

export function createShiftController(adapter?: ShiftAdapter, integration?: ShiftIntegration) {
  const listeners = new Set<() => void>();
  const journal = adapter && createJournal(adapter.storage, adapter.reconciliation, integration?.lookup);
  const fence = adapter && cleanupFence(adapter.storage);
  const lease = new AbortController();
  let claimed = false;
  let generation = 0;
  let lockRequests = 0;
  let prepared = false;
  let pending: Revocation | null = null;
  let authentication: Promise<void> | undefined;
  let cleanup: Promise<void> | undefined;
  let aborter: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let snapshot: ShiftSession = Object.freeze(closed('locked'));

  function publish(next: ShiftSession) {
    snapshot = Object.freeze(next);
    listeners.forEach(listener => listener());
  }

  function controls(): SessionControls {
    const stamp = generation;
    return {
      generation: stamp,
      isCurrent: () => false,
      lock: reason => stamp === generation ? lock(reason) : Promise.resolve(),
      retryCleanup: () => stamp === generation ? retryCleanup() : Promise.resolve(),
      resume: () => stamp === generation ? resume() : Promise.resolve(),
    };
  }

  function closed(phase: LockedPhase): ShiftSession {
    return { ...controls(), phase };
  }

  async function clean(device: ShiftAdapter, stopped: Promise<boolean>, opening?: Promise<void>) {
    // An interrupted sign-in can still issue a revocation reference or finish
    // initializing a store. Wait it out, then wipe even if cancellation failed.
    const stoppedSafely = await stopped;
    await opening;
    const cleared = await runAll([
      () => device.clearQueriesAndMutations(),
      () => device.resetStoresAndForms(),
      () => device.resetNavigation(),
      () => device.clearTemporaryMedia(),
      () => device.storage.clearCache(),
      () => device.storage.clearSecret(),
      () => device.removeNotifications(),
      () => journal?.drain(),
    ]);
    let safe = stoppedSafely && cleared;
    let revoked = false;
    try {
      pending ??= await device.storage.readRevocation();
      if (pending) {
        // Persisted before activation. Retry the write if sign-in was interrupted.
        try {
          await device.storage.rememberRevocation(pending);
        } catch {
          safe = false;
        }
        revoked = await revokeWithinDeadline(device, pending);
        if (revoked) {
          await device.storage.forgetRevocation();
          pending = null;
        }
      } else {
        revoked = true;
      }
    } catch {
      safe = false;
    }
    prepared = safe && revoked;
    cleanup = undefined;
    publish(closed(!safe ? 'cleanupFailed' : revoked ? 'locked' : 'revocationPending'));
  }

  function lock(_reason: LockReason = 'sign-out'): Promise<void> {
    if (!adapter || !fence) return Promise.resolve();
    if (!claimed) {
      claimed = true;
      const previous = fence.owner;
      fence.owner = lease;
      previous?.abort();
    }
    if (lease.signal.aborted) return cleanup ?? Promise.resolve();
    return beginCleanup(adapter, fence);
  }

  function retire() {
    if (adapter && fence) void beginCleanup(adapter, fence);
  }

  function beginCleanup(device: ShiftAdapter, barrier: ReturnType<typeof cleanupFence>): Promise<void> {
    lockRequests++;
    if (cleanup) return cleanup;
    lease.signal.removeEventListener('abort', retire);
    generation++;
    prepared = false;
    clearTimeout(timer);
    const opening = authentication;
    const old = aborter;
    aborter = undefined;
    // Install the gate before abort listeners, adapter callbacks or subscribers
    // can re-enter the controller, and before the first asynchronous boundary.
    snapshot = Object.freeze(closed('cleaning'));
    const previous = barrier.draining;
    const job = Promise.resolve().then(() => clean(device, stopped, opening));
    cleanup = job;
    barrier.draining = job;
    const release = () => {
      if (barrier.draining === job) barrier.draining = undefined;
    };
    void job.then(release, release);
    old?.abort();
    const stop = () => runAll([
      () => device.suppressPreviews(),
      () => device.stopPollingAndSubscriptions(),
      () => device.stopDevicesAndUploads(),
      () => device.cancelRequests(),
    ]);
    // A replacement may be using a newly opened handle to the same vault.
    // Its first cleanup cannot race the previous generation's last callback.
    const stopped = previous ? previous.then(stop, stop) : stop();
    publish(snapshot);
    return job;
  }

  function retryCleanup() {
    if (!adapter || snapshot.phase === 'active' || snapshot.phase === 'checking') return Promise.resolve();
    return lock();
  }

  async function open(device: ShiftAdapter, signal: AbortSignal) {
    const duty = await device.authenticateAndVerifyDuty(signal);
    if (!duty || !journal) return;
    pending = revocationRef({
      sessionId: duty.authority.sessionId, version: duty.sessionVersion, bindingId: duty.bindingId,
    });
    await device.storage.rememberRevocation(pending);
    const auth = authority.parse(duty.authority);
    const { app, bindingId, expiresAt } = duty;
    const allowed: readonly string[] = duties[device.app];
    if (signal.aborted || app !== device.app || !auth.shiftId || !allowed.includes(auth.role) ||
        !auth.permissions.length || !Number.isSafeInteger(expiresAt) || Date.now() >= expiresAt ||
        typeof duty.secret !== 'string' || !duty.secret.length) return;
    const verified = Object.freeze({ ...auth, shiftId: auth.shiftId });
    Object.freeze(verified.permissions);
    await device.storage.saveSecret(duty.secret);
    if (signal.aborted) return;
    const cache = device.storage.openCache(verified, signal, expiresAt);
    await device.initializeScope(verified, cache, signal);
    if (signal.aborted || Date.now() >= expiresAt) return;
    await integration?.connect(verified, signal);
    if (signal.aborted || Date.now() >= expiresAt) return;
    const { principal, tenant, campus, role, resource, shiftId } = verified;
    const current = () => !signal.aborted && Date.now() < expiresAt;
    const epoch: Generation = { authority: verified, signal, current };
    function expire() {
      if (signal.aborted) return;
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) {
        void lock('expired');
        return;
      }
      timer = setTimeout(expire, Math.min(remaining, 2_147_483_647));
    }
    expire();
    if (!current()) return;
    publish({
      ...controls(),
      phase: 'active',
      scope: Object.freeze({ principal, tenant, campus, role, resource }),
      shiftId,
      signal,
      isCurrent: current,
      acceptsHint: (hint, lastVersion) => current() && hint.app === app && hint.bindingId === bindingId &&
        hint.shiftId === shiftId && hint.principal === principal && hint.tenant === tenant &&
        hint.campus === campus && hint.role === role && hint.resource === resource &&
        verified.permissions.includes(hint.operation) && id.safeParse(hint.operation).success &&
        Number.isSafeInteger(hint.version) && hint.version >= 0 && hint.version > lastVersion,
      submit: (input, send) => journal.submit(epoch, input, send),
      recover: () => journal.recover(epoch),
    });
  }

  function getSnapshot() {
    return snapshot;
  }

  async function resume(): Promise<void> {
    if (!adapter || lease.signal.aborted || snapshot.phase !== 'locked') return;
    if (!prepared) {
      // Cold boot must finish interrupted local cleanup and revoke the old
      // binding even if the previous process was killed while active.
      const expected = lockRequests + 1;
      await retryCleanup();
      if (!prepared || lease.signal.aborted || lockRequests !== expected || snapshot.phase !== 'locked') return;
    }
    const device = adapter;
    lease.signal.addEventListener('abort', retire, { once: true });
    generation++;
    const source = new AbortController();
    aborter = source;
    authentication = Promise.resolve().then(async () => {
      if (!source.signal.aborted) await open(device, source.signal);
    }).catch(() => {
      // Keep native, sign-in and validation errors out of the public snapshot.
    });
    publish(closed('checking'));
    await authentication;
    if (source.signal.aborted) return;
    authentication = undefined;
    if (getSnapshot().phase === 'checking') await lock();
  }

  function mount() {
    if (!adapter) return () => {};
    let watching = true;
    const stop = adapter.observe(reason => {
      if (!watching) return;
      if (reason === 'reconnect') {
        if (snapshot.phase === 'active' || snapshot.phase === 'checking') void lock('reassigned');
        else void retryCleanup();
      } else {
        void lock(reason);
      }
    });
    void retryCleanup();
    return () => {
      watching = false;
      void lock('background');
      stop();
    };
  }

  return {
    getSnapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    mount, lock, retryCleanup, resume,
  };
}
