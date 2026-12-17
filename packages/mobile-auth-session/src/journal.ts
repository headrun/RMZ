import { id, scope, type Authority, type Scope } from '@rmz/contracts/core';
import type { ShiftStorage } from './storage.ts';

export type Custody = 'routine' | 'physical' | 'sensitive';
export type Submission = Readonly<{ operation: string; businessRef: string }>;
export type PendingRef = Submission & Readonly<Scope & {
  operationId: string;
  shiftId: string;
  custody: Custody;
  createdAt: number;
  expiresAt: number;
  status: 'pending';
}>;

export type Outcome<T> =
  | { state: 'confirmed'; result: T }
  | { state: 'pending' | 'support' | 'stale' | 'denied' };

export type Recovery =
  | { state: 'unavailable' }
  | (Submission & { state: 'acceptanceRequired' })
  | (Submission & { state: 'committed'; resultRef: string; acknowledge(): Promise<boolean> })
  | (Submission & { state: 'rejected'; acknowledge(): Promise<boolean> })
  | (Submission & { state: 'revalidate' | 'pending' | 'expired' | 'ambiguous';
    transferToCase(): Promise<boolean> });

export interface Reconciliation {
  // Only eligible business commands are registered. Custody is a property of
  // the command, never a mode selected by the operator.
  commands: Readonly<Record<string, Custody>>;
  ttlMs: number;
  newOperationId(): string;
  // The server verifies the current assignment against the active writer.
  // 'accepted' requires a separate, explicit, audited acceptance operation.
  authorize(ref: PendingRef, auth: Authority, signal: AbortSignal):
    Promise<'denied' | 'eligible' | 'offered' | 'accepted'>;
  lookup(ref: PendingRef, auth: Authority, signal: AbortSignal): Promise<
    { state: 'committed'; operationId: string; resultRef: string } |
    { state: 'rejected' | 'missing' | 'pending' | 'ambiguous'; operationId: string }>;
  openCase(ref: PendingRef, auth: Authority, signal: AbortSignal):
    Promise<{ operationId: string; caseId: string }>;
  storageUnavailable(): void;
}

export type Generation = {
  authority: Authority & { shiftId: string };
  signal: AbortSignal;
  current(): boolean;
};

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validateRef(value: PendingRef): PendingRef {
  if (!uuidV4.test(value.operationId) || !Number.isSafeInteger(value.createdAt) ||
      !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= value.createdAt ||
      value.status !== 'pending' || !['routine', 'physical', 'sensitive'].includes(value.custody)) {
    throw new Error('Invalid pending record');
  }
  const { principal, tenant, campus, role, resource } = value;
  // Project fields explicitly. Never serialize a command, credentials or a
  // wider structural type supplied by the caller.
  return Object.freeze({
    ...scope.parse({ principal, tenant, campus, role, resource }),
    shiftId: id.parse(value.shiftId),
    businessRef: id.parse(value.businessRef),
    operation: id.parse(value.operation),
    operationId: id.parse(value.operationId),
    custody: value.custody,
    createdAt: value.createdAt,
    expiresAt: value.expiresAt,
    status: 'pending',
  });
}

export function createJournal(storage: ShiftStorage, server: Reconciliation, lookup?: Reconciliation['lookup']) {
  // Serialize only local read/modify/write operations. Never let a slow server
  // hold the storage lock across a handover.
  let tail = Promise.resolve();
  function ordered<T>(task: (refs: (PendingRef | null)[]) => Promise<T>): Promise<T> {
    const result = tail.then(async () => {
      const entries = await storage.readSlots();
      return task(entries.map(entry => entry === null ? null : validateRef(JSON.parse(entry))));
    });
    tail = result.then(() => undefined, () => undefined);
    return result;
  }

  function acknowledge(generation: Generation, ref: PendingRef) {
    if (!generation.current()) return Promise.resolve(false);
    return ordered(async refs => {
      const slot = refs.findIndex(item => item?.operationId === ref.operationId);
      if (slot === -1 || !generation.current()) return false;
      await storage.clearSlot(slot);
      return generation.current();
    }).catch(() => {
      if (generation.current()) server.storageUnavailable();
      return false;
    });
  }

  async function submit<T>(generation: Generation, input: Submission,
    send: (operationId: string, signal: AbortSignal) => Promise<T>): Promise<Outcome<T>> {
    const { authority: auth, signal, current } = generation;
    if (!current()) return { state: 'stale' };
    const { operation, businessRef } = input;
    if (!Object.hasOwn(server.commands, operation) || !auth.permissions.includes(operation) ||
        !id.safeParse(businessRef).success) return { state: 'denied' };
    let ref: PendingRef | 'pending' | 'denied';
    try {
      ref = await ordered(async refs => {
        const now = Date.now();
        const candidate = validateRef({
          ...auth, operation, businessRef, operationId: server.newOperationId(),
          createdAt: now, expiresAt: now + server.ttlMs, status: 'pending',
          custody: server.commands[operation],
        });
        if (refs.some(item => item?.operationId === candidate.operationId)) throw new Error('ID reused');
        const duplicate = refs.find(item => item && item.operation === operation &&
          item.businessRef === businessRef && item.tenant === auth.tenant && item.campus === auth.campus);
        if (duplicate) {
          // Do not disclose a previous operator's pending status to someone
          // who guesses the same work reference. Recovery checks eligibility.
          return duplicate.principal === auth.principal && duplicate.shiftId === auth.shiftId &&
            duplicate.resource === auth.resource && duplicate.role === auth.role ? 'pending' : 'denied';
        }
        const slot = refs.indexOf(null);
        if (slot < 0) throw new Error('Pending journal full');
        if (!current()) return 'denied';
        await storage.saveSlot(slot, JSON.stringify(candidate));
        return candidate;
      });
    } catch {
      if (!current()) return { state: 'stale' };
      server.storageUnavailable();
      return { state: 'support' };
    }
    if (!current()) return { state: 'stale' };
    if (typeof ref === 'string') return { state: ref };
    let result: T;
    try {
      // Only resolve on definitive, server-confirmed outcomes. A transport
      // failure or unknown outcome must reject and retain the reference.
      result = await send(ref.operationId, signal);
    } catch {
      return { state: current() ? 'pending' : 'stale' };
    }
    if (!current()) return { state: 'stale' };
    const removed = await acknowledge(generation, ref);
    if (!current()) return { state: 'stale' };
    return removed ? { state: 'confirmed', result } : { state: 'support' };
  }

  async function recover(generation: Generation): Promise<Recovery[]> {
    const { authority: auth, signal, current } = generation;
    if (!current()) return [];
    let refs: (PendingRef | null)[];
    try {
      refs = await ordered(async entries => entries);
    } catch {
      if (!current()) return [];
      server.storageUnavailable();
      return [{ state: 'unavailable' }];
    }
    const results: Recovery[] = [];
    for (const ref of refs) {
      if (!current()) return [];
      if (!ref || ref.tenant !== auth.tenant || ref.campus !== auth.campus ||
          ref.resource !== auth.resource || ref.role !== auth.role ||
          !auth.permissions.includes(ref.operation) || !Object.hasOwn(server.commands, ref.operation)) continue;
      let grant;
      try {
        grant = await server.authorize(ref, auth, signal);
      } catch {
        return current() ? [{ state: 'unavailable' }] : [];
      }
      if (!current()) return [];
      const target = { operation: ref.operation, businessRef: ref.businessRef };
      if (grant === 'offered') {
        results.push({ ...target, state: 'acceptanceRequired' });
        continue;
      }
      if (grant !== 'eligible' && grant !== 'accepted') continue;
      const successor = ref.principal !== auth.principal || ref.shiftId !== auth.shiftId;
      if (successor && (ref.custody !== 'routine' || server.commands[ref.operation] !== 'routine') &&
          grant !== 'accepted') continue;
      const ack = () => acknowledge(generation, ref);
      const transferToCase = async () => {
        if (!current()) return false;
        try {
          const receipt = await server.openCase(ref, auth, signal);
          if (!current() || receipt.operationId !== ref.operationId || !id.safeParse(receipt.caseId).success) {
            return false;
          }
          return ack();
        } catch {
          return false;
        }
      };
      const expired = () => Date.now() >= ref.expiresAt || Date.now() < ref.createdAt;
      if (expired()) {
        results.push({ ...target, state: 'expired', transferToCase });
        continue;
      }
      try {
        const answer = await (lookup ? lookup(ref, auth, signal) : server.lookup(ref, auth, signal));
        if (!current()) return [];
        if (answer.operationId !== ref.operationId) throw new Error('Status mismatch');
        if (expired()) {
          results.push({ ...target, state: 'expired', transferToCase });
        } else if (answer.state === 'committed') {
          results.push({ ...target, state: 'committed', resultRef: id.parse(answer.resultRef), acknowledge: ack });
        } else if (answer.state === 'rejected') {
          results.push({ ...target, state: 'rejected', acknowledge: ack });
        } else {
          const state = answer.state === 'missing' ? 'revalidate' :
            answer.state === 'pending' ? 'pending' : 'ambiguous';
          results.push({ ...target, state, transferToCase });
        }
      } catch {
        // A timeout or 404 cannot prove that a mutation never arrived.
        results.push({ ...target, state: 'ambiguous', transferToCase });
      }
    }
    return current() ? results : [];
  }

  return { submit, recover, drain: () => tail };
}
