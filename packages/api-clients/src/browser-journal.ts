import { authority, id, operations, type Authority, type OperationName } from '@rmz/contracts';
import type { ApiClient } from './session.ts';
import { ApiError } from './wire.ts';
import { referenceStore } from './journal-store.ts';

export type CommandName = {
  [K in OperationName]: (typeof operations)[K]['method'] extends 'POST' ? K : never;
}[OperationName];

type Reference<K extends CommandName = CommandName> = Readonly<{ operation: K; id: string }>;
export type PendingReference = Reference & Readonly<{
  createdAt: number;
  expiresAt: number;
  state: 'UNCONFIRMED' | 'EXPIRED';
}>;
export type Resolution = Reference & (
  | { status: 'PENDING'; caseId?: string }
  | { status: 'REJECTED'; caseId?: string }
  | { status: 'CONFIRMED'; caseId?: string; importRef?: string }
  | { status: 'TRANSFERRED'; caseId: string; importRef?: string }
);
type Review = {
  resolved: boolean;
  entry?: PendingReference;
  proof?: Resolution;
  /** The proof is definitive, but the original reference remains reserved until the batch is recovered. */
  acknowledgeImport?: () => Promise<void>;
};
type Action = 'reserve' | 'pending' | 'acknowledge' | 'review';

export interface BrowserJournalOptions {
  authority: Authority;
  api: Pick<ApiClient, 'matches'>;
  /** Stable, random installation identifier. Reuse across sessions on this device. */
  installationId: string;
  /** A dedicated, non-exportable AES-GCM-256 device key from the trusted host. */
  key: CryptoKey;
  ttlMs: number;
  /** Resolve active session, exact grant, role, resource, shift and permission on the writer. */
  authorize(request: { authority: Authority; action: Action; operation?: CommandName }, signal: AbortSignal): Promise<boolean>;
  /** Read only. Return a matching definitive outcome, a durable case transfer or pending. */
  lookup(reference: PendingReference, signal: AbortSignal): Promise<Resolution>;
}

export interface BrowserJournalPort {
  reserve(id: string, operation: CommandName): Promise<void>;
  acknowledge(id: string, expected?: 'CONFIRMED' | 'REJECTED', importRef?: string): Promise<void>;
  pending(): Promise<PendingReference | undefined>;
  review(): Promise<'RESOLVED' | 'PENDING'>;
}

type PartnerCommand = 'createPublication' | 'schedulePublication' | 'withdrawPublication' |
  'createCampusEvent' | 'cancelCampusEvent' | 'validateEventTicket' | 'redeemFoodPickup' | 'requestReportExport';
type PartnerReference = Reference<PartnerCommand>;
interface PartnerJournal {
  readonly pending?: PartnerReference;
  reserve(ref: PartnerReference): Promise<void>;
  resolve(ref: PartnerReference): Promise<void>;
  /** Only a recorded terminal refusal makes a fresh presentation safe. */
  acknowledgeRefusal?(ref: PartnerReference): Promise<boolean>;
}

export interface BrowserJournal extends BrowserJournalPort {
  /** Return only evidence from this review, after rechecking authority and the encrypted slot. */
  reviewWithProof?(options?: { deferImport?: boolean }): Promise<Review>;
  readonly portal: Pick<BrowserJournalPort, 'acknowledge' | 'review'> & {
    reserve(operation: CommandName): Promise<string>;
  };
  partner(): Promise<PartnerJournal>;
  close(): void;
}

const partnerCommands = new Set<CommandName>([
  'createPublication', 'schedulePublication', 'withdrawPublication', 'createCampusEvent',
  'cancelCampusEvent', 'validateEventTicket', 'redeemFoodPickup', 'requestReportExport',
]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type JournalStage = 'storage' | 'key' | 'authorization' | 'lookup';
export class JournalError extends ApiError {
  constructor(
    code: 'FORBIDDEN' | 'INVALID_INPUT' | 'UNAVAILABLE' | 'UNAUTHENTICATED' | 'UNKNOWN_OUTCOME',
    readonly stage: JournalStage = code === 'FORBIDDEN' || code === 'UNAUTHENTICATED' ? 'authorization'
      : code === 'UNKNOWN_OUTCOME' ? 'lookup' : 'storage',
  ) {
    super(code, 'journal');
  }
}

function command(operation: unknown): operation is CommandName {
  if (typeof operation !== 'string' || !Object.hasOwn(operations, operation)) return false;
  const spec = operations[operation as OperationName];
  return spec.method === 'POST' && spec.permission !== 'identity-and-tenancy.bootstrap';
}

function reference(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value);
}

function expired(now: number, createdAt: number, expiresAt: number) {
  return !Number.isSafeInteger(now) || now < createdAt || now >= expiresAt;
}

// Copy only validated scalar references. Never return the adapter object, even
// for a matching decision, since the adapter may also have read protected data.
function correlate(entry: PendingReference, proof: Resolution): Resolution | undefined {
  if (proof?.id !== entry.id || proof.operation !== entry.operation) return;
  const { status, caseId } = proof;
  const importRef = 'importRef' in proof ? proof.importRef : undefined;
  if (caseId !== undefined && (caseId === entry.id || !id.safeParse(caseId).success)) return;
  if (importRef !== undefined && (entry.operation !== 'importEmployees' ||
      (status !== 'TRANSFERRED' && status !== 'CONFIRMED') ||
      importRef === entry.id || !id.safeParse(importRef).success)) return;
  const ref = { id: entry.id, operation: entry.operation, ...(caseId && { caseId }) };
  const batch = importRef && { importRef };
  if (status === 'TRANSFERRED' && caseId) return { ...ref, status, caseId, ...batch };
  if (status === 'CONFIRMED') return { ...ref, status, ...batch };
  if (status === 'PENDING' || status === 'REJECTED') return { ...ref, status };
}

// No IndexedDB, WebCrypto or window access at module load. Only browser hosts
// opt into this submodule. One unresolved command per exact grant blocks writes.
export function openBrowserJournal(options: BrowserJournalOptions): BrowserJournal {
  let stage: JournalStage = 'storage';
  try {
    if (typeof window === 'undefined' || !window.isSecureContext || !window.indexedDB) throw new Error();
    const factory = window.indexedDB;
    stage = 'key';
    const crypto = window.crypto;
    const { key, installationId, ttlMs, api, authorize, lookup } = options;
    if (!crypto.subtle || !(key instanceof CryptoKey) || key.type !== 'secret' || key.extractable ||
        key.algorithm.name !== 'AES-GCM' || (key.algorithm as AesKeyAlgorithm).length !== 256 ||
        key.usages.length !== 2 || !key.usages.includes('encrypt') || !key.usages.includes('decrypt') ||
        !reference(installationId)) throw new Error();
    stage = 'authorization';
    const actor = authority.parse(options.authority);
    if (actor.role === 'bootstrap' || !actor.grantVersion || !api.matches(actor) ||
        typeof authorize !== 'function') throw new Error();
    stage = 'lookup';
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || typeof lookup !== 'function') throw new Error();
    const encoder = new TextEncoder();
    // The live session is deliberately absent. A newly verified session on the
    // same exact assignment can recover after restart. Scope is never stored raw.
    const additionalData = encoder.encode(JSON.stringify(['rmz:command:v1', installationId,
      actor.principal, actor.tenant, actor.campus, actor.role, actor.resource, actor.shiftId ?? null,
      actor.grantId, actor.grantVersion]));
    const controller = new AbortController();
    const { signal } = controller;
    const live = () => {
      try { return !signal.aborted && api.matches(actor); }
      catch { return false; }
    };
    const store = referenceStore(factory, signal, live);

    function check() {
      if (!live()) throw new JournalError('UNAUTHENTICATED');
    }
    async function guard<T>(task: () => Promise<T>, failure: JournalStage = 'storage'): Promise<T> {
      try {
        check();
        const result = await task();
        check();
        return result;
      } catch (error) {
        check();
        if (error instanceof JournalError) throw error;
        if (error instanceof ApiError && (error.code === 'FORBIDDEN' || error.code === 'UNAUTHENTICATED')) {
          throw new JournalError(error.code);
        }
        throw new JournalError('UNAVAILABLE', failure);
      }
    }
    async function requireAccess(action: Action, operation?: CommandName) {
      check();
      if (operation && !actor.permissions.includes(operations[operation].permission)) throw new JournalError('FORBIDDEN');
      const allowed = await guard(() =>
        authorize({ action, operation, authority: structuredClone(actor) }, signal), 'authorization');
      if (allowed !== true) throw new JournalError('FORBIDDEN');
    }
    async function slot() {
      const digest = await guard(() => crypto.subtle.digest('SHA-256', additionalData), 'key');
      return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    }
    async function reserve(id: string, operation: CommandName) {
      return guard(async () => {
        if (!reference(id) || !command(operation)) throw new JournalError('INVALID_INPUT');
        await requireAccess('reserve', operation);
        const createdAt = Date.now();
        const expiresAt = createdAt + ttlMs;
        if (!Number.isSafeInteger(expiresAt) || createdAt < 0) throw new JournalError('UNAVAILABLE');
        const bytes = await guard(async () => {
          const iv = crypto.getRandomValues(new Uint8Array(12));
          const payload = encoder.encode(JSON.stringify([operation, id, createdAt, expiresAt, 'UNCONFIRMED']));
          const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, payload);
          const bytes = new Uint8Array(12 + sealed.byteLength);
          bytes.set(iv);
          bytes.set(new Uint8Array(sealed), 12);
          return bytes;
        }, 'key');
        await store.reserve(await slot(), bytes);
        await requireAccess('reserve', operation);
        if (expired(Date.now(), createdAt, expiresAt)) throw new JournalError('UNKNOWN_OUTCOME');
      });
    }
    async function load(action: Action, expectedBytes?: Uint8Array) {
      await requireAccess(action);
      const address = await slot();
      const bytes = expectedBytes ? await store.verify(address, expectedBytes) : await store.read(address);
      if (!bytes) return;
      const row: unknown = await guard(async () => {
        if (bytes.length < 29 || bytes.length > 512) throw new Error();
        const clear = await crypto.subtle.decrypt({
          name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData,
        }, key, bytes.slice(12));
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(clear));
      }, 'key');
      if (!Array.isArray(row) || row.length !== 5 || !command(row[0]) || !reference(row[1]) ||
          !Number.isSafeInteger(row[2]) || !Number.isSafeInteger(row[3]) || row[2] < 0 || row[3] <= row[2] ||
          row[4] !== 'UNCONFIRMED') throw new JournalError('UNAVAILABLE', 'key');
      const [operation, id, createdAt, expiresAt] = row;
      await requireAccess(action, operation);
      const entry: PendingReference = Object.freeze({ operation, id, createdAt, expiresAt,
        state: expired(Date.now(), createdAt, expiresAt) ? 'EXPIRED' : 'UNCONFIRMED' });
      return { address, bytes, entry };
    }
    const pending = () => guard(async () => (await load('pending'))?.entry);

    // Every removal requires independent authoritative evidence. Possession of
    // a reference, a close event, clock expiry or a missing result never clears it.
    async function resolve(expected?: {
      id: string; operation?: CommandName; status?: 'CONFIRMED' | 'REJECTED' | 'TRANSFERRED';
      importRef?: string;
      held?: { bytes: Uint8Array; caseId?: string; importRef: string };
    }, deferImport = false): Promise<Review> {
      const action = expected ? 'acknowledge' : 'review';
      const found = await load(action, expected?.held?.bytes);
      if (!found) return { resolved: !expected };
      const { entry, address, bytes } = found;
      if (expected && (entry.id !== expected.id || (expected.operation && entry.operation !== expected.operation))) {
        return { resolved: false };
      }
      const proof = await guard(async () => correlate(entry, await lookup(entry, signal)), 'lookup');
      await requireAccess(action, entry.operation);
      // Acknowledging an outcome is distinct from confirming a physical handoff.
      // In particular a case transfer or a refusal cannot authorise admission.
      if (expected?.status && proof?.status !== expected.status) return { resolved: false };
      if (expected?.importRef !== undefined && (entry.operation !== 'importEmployees' ||
          proof?.status !== 'CONFIRMED' || (proof.importRef !== undefined && proof.importRef !== expected.importRef))) {
        return { resolved: false };
      }
      if (expected?.held && (!proof || !('importRef' in proof) ||
          proof.importRef !== expected.held.importRef || proof.caseId !== expected.held.caseId)) return { resolved: false };
      const fresh = () => entry.state !== 'EXPIRED' && !expired(Date.now(), entry.createdAt, entry.expiresAt);
      if (proof && proof.status !== 'PENDING' && (proof.status === 'TRANSFERRED' || fresh())) {
        if (deferImport && entry.operation === 'importEmployees' && proof.status !== 'REJECTED' &&
            (proof.status === 'CONFIRMED' || proof.importRef)) {
          // Keep the original slot until the consumer has loaded this batch.
          // Capture scalar evidence privately so callers cannot change what
          // the second, independently authorised lookup must match.
          await store.verify(address, bytes);
          if (!proof.importRef) return { resolved: false, entry };
          if (proof.status !== 'TRANSFERRED' && !fresh()) throw new JournalError('UNKNOWN_OUTCOME');
          const exact = { id: entry.id, operation: entry.operation, status: proof.status,
            held: { bytes, caseId: proof.caseId, importRef: proof.importRef } };
          const acknowledgeImport = () => guard(async () => {
            if (!(await resolve(exact)).resolved) throw new JournalError('UNKNOWN_OUTCOME');
          });
          return { resolved: true, entry, proof, acknowledgeImport };
        }
        await store.remove(address, bytes, () => proof.status === 'TRANSFERRED' || fresh());
        return { resolved: true, entry, proof };
      }
      // A different tab can resolve and replace this entry during lookup. Do
      // not surface a stale case or allow a stale result to retire a newer one.
      await store.verify(address, bytes);
      const current = fresh() ? entry : Object.freeze({ ...entry, state: 'EXPIRED' as const });
      if (!proof) return { resolved: false, entry: current };
      // Expired decisions need audited transfer. Reveal only the tracking case
      // until custody was accepted, even if the service also located a batch.
      return { resolved: false, entry: current, proof: {
        id: entry.id, operation: entry.operation, status: 'PENDING', ...(proof.caseId && { caseId: proof.caseId }),
      } };
    }

    async function acknowledge(id: string, status?: 'CONFIRMED' | 'REJECTED', importRef?: string) {
      return guard(async () => {
        if (!reference(id)) throw new JournalError('INVALID_INPUT');
        if (!(await resolve({ id, status, importRef })).resolved) throw new JournalError('UNKNOWN_OUTCOME');
      });
    }
    const reviewWithProof = (options?: { deferImport?: boolean }) => guard(() => resolve(undefined, options?.deferImport));
    const review: BrowserJournal['review'] = async () => (await reviewWithProof()).resolved ? 'RESOLVED' : 'PENDING';

    async function partner(): Promise<PartnerJournal> {
      const entry = await pending();
      check();
      if (entry && (!partnerCommands.has(entry.operation) || entry.state === 'EXPIRED')) {
        throw new JournalError('UNKNOWN_OUTCOME');
      }
      const restored = entry && Object.freeze({ operation: entry.operation as PartnerCommand, id: entry.id });
      const verify = ({ id, operation }: PartnerReference, status: 'CONFIRMED' | 'REJECTED') => guard(async () => {
        if (!partnerCommands.has(operation) || !reference(id)) throw new JournalError('INVALID_INPUT');
        return (await resolve({ id, operation, status })).resolved;
      });
      return {
        get pending() { check(); return restored; },
        reserve: async ({ id, operation }) => {
          if (!partnerCommands.has(operation)) throw new JournalError('INVALID_INPUT');
          await reserve(id, operation);
        },
        resolve: async ref => {
          if (!await verify(ref, 'CONFIRMED')) throw new JournalError('UNKNOWN_OUTCOME');
        },
        acknowledgeRefusal: ref => verify(ref, 'REJECTED'),
      };
    }

    return {
      reserve, acknowledge, pending, review, reviewWithProof, partner,
      portal: {
        reserve: async operation => {
          const id = crypto.randomUUID();
          await reserve(id, operation);
          check();
          return id;
        },
        acknowledge, review,
      },
      close: () => controller.abort(),
    };
  } catch {
    throw new JournalError('UNAVAILABLE', stage);
  }
}

/**
 * A08 supplies only a reserve callback. Pair it with the returned SDK so a
 * validated reply triggers the same proof check as an explicit acknowledgement.
 * No command input is retained. A dispatch consumes its local permit before the
 * first await, even when the transport fails or the outcome remains unknown.
 */
export function bindTenantJournal(options: BrowserJournalOptions & { api: ApiClient }) {
  if (options.authority.role !== 'tenant-admin') throw new JournalError('FORBIDDEN');
  const journal = openBrowserJournal(options);
  const { api: source } = options;
  let permit: Reference | undefined;
  async function reserve(id: string, operation: CommandName) {
    await journal.reserve(id, operation);
    permit = { id, operation };
  }
  async function acknowledge(id: string, status: 'CONFIRMED' | 'REJECTED', importRef?: string) {
    try { await journal.acknowledge(id, status, importRef); }
    catch (error) {
      throw new JournalError('UNKNOWN_OUTCOME', error instanceof JournalError ? error.stage : 'lookup');
    }
  }
  const api: ApiClient = {
    matches: actor => source.matches(actor),
    matchesBootstrap: () => false,
    close() {
      permit = undefined;
      journal.close();
      source.close();
    },
    async call(operation, input, request) {
      if (!command(operation)) return source.call(operation, input, request);
      const allowed = permit;
      if (!allowed || operation !== allowed.operation || request?.idempotencyKey !== allowed.id) {
        throw new JournalError('FORBIDDEN');
      }
      permit = undefined;
      const current = await journal.pending();
      if (current?.id !== allowed.id || current.operation !== operation || current.state !== 'UNCONFIRMED') {
        throw new JournalError('UNKNOWN_OUTCOME');
      }
      const output = await source.call(operation, input, { ...request, idempotencyKey: allowed.id }).catch(async error => {
        // Never infer a terminal refusal from a transport error or key conflict.
        // A correlated refusal must match the independent status record too.
        if (error instanceof ApiError && error.status < 500 &&
            error.code !== 'UNAUTHENTICATED' && error.code !== 'IDEMPOTENCY_CONFLICT') {
          await acknowledge(allowed.id, 'REJECTED');
        }
        throw error;
      });
      const importRef = operation === 'importEmployees' && 'importId' in output ? output.importId : undefined;
      if (operation === 'importEmployees' && !id.safeParse(importRef).success) throw new JournalError('UNKNOWN_OUTCOME');
      await acknowledge(allowed.id, 'CONFIRMED', importRef);
      return output;
    },
  };
  return { api, reserve, journal };
}
