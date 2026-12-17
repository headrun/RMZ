import { ApiError } from '@rmz/api-clients';
import type {
  BrowserJournal, BrowserJournalOptions, CommandName, PendingReference,
} from '../../../packages/api-clients/src/browser-journal';
import { authority, id, operations, type OperationName } from '@rmz/contracts';
import { uuid } from 'expo';
import { isOperationId, nativeUUID } from './storage';

type Options = Pick<BrowserJournalOptions, 'authority' | 'api' | 'ttlMs' | 'authorize' | 'lookup'> & {
  portal: string;
};
type Action = Parameters<Options['authorize']>[0]['action'];

class JournalError extends ApiError {
  constructor(code: 'INVALID_INPUT' | 'UNAUTHENTICATED' | 'FORBIDDEN' | 'UNAVAILABLE' | 'UNKNOWN_OUTCOME') {
    super(code, 'journal');
  }
}

function eligible(operation: unknown): operation is CommandName {
  if (typeof operation !== 'string' || !Object.hasOwn(operations, operation)) return false;
  const spec = operations[operation as OperationName];
  // Emergency dispatch, credential issuance and sign-in have dedicated flows.
  return spec.method === 'POST' && spec.permission !== 'identity-and-tenancy.bootstrap' &&
    !['createIncident', 'updateIncidentLocation', 'issueCampusCredential', 'issueLoginCode'].includes(operation);
}

function expired(created: number, expires: number) {
  const now = Date.now();
  return !Number.isSafeInteger(now) || now < created || now >= expires;
}

// Serialize only local comparisons and writes across every client in the app.
// A disconnected status request must never hold up a new session's storage.
let tail = Promise.resolve();
function ordered<T>(work: () => Promise<T>) {
  const result = tail.then(work);
  tail = result.then(() => undefined, () => undefined);
  return result;
}

/** Employee only. Duty submissions use the shared shift controller's custody journal. */
export async function openNativeJournal(options: Options): Promise<BrowserJournal> {
  const { api, authorize, lookup, ttlMs } = options;
  const parsed = authority.safeParse(options.authority);
  if (!parsed.success || options.portal !== 'customer' || parsed.data.role !== 'employee' ||
      parsed.data.tenant !== 'headrun' || parsed.data.campus !== 'headrun-pilot' ||
      parsed.data.shiftId || !parsed.data.grantVersion) throw new JournalError('FORBIDDEN');
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || typeof authorize !== 'function' ||
      typeof lookup !== 'function') throw new JournalError('UNAVAILABLE');
  const actor = Object.freeze(parsed.data);
  Object.freeze(actor.permissions);
  const controller = new AbortController();
  const { signal } = controller;

  function check() {
    if (signal.aborted || !api.matches(actor)) throw new JournalError('UNAUTHENTICATED');
  }
  async function guard<T>(work: () => Promise<T>): Promise<T> {
    check();
    try {
      const value = await work();
      check();
      return value;
    } catch (error) {
      check();
      if (error instanceof JournalError) throw error;
      throw new JournalError('UNAVAILABLE');
    }
  }
  async function access(action: Action, operation?: CommandName) {
    check();
    if (operation && !actor.permissions.includes(operations[operation].permission)) throw new JournalError('FORBIDDEN');
    const allowed = await authorize({ authority: actor, operation, action }, signal);
    check();
    if (allowed !== true) throw new JournalError('FORBIDDEN');
  }

  // No session, credential, command body or user input. UUIDv5 only names a
  // slot. The protected value repeats the exact binding and is checked on read.
  const binding = JSON.stringify([actor.principal, actor.tenant, actor.campus, actor.role,
    actor.resource, actor.grantId, actor.grantVersion]);
  const { secure, slot } = await guard(async () => {
    const secure = await import('expo-secure-store');
    if (!await secure.isAvailableAsync()) throw new JournalError('UNAVAILABLE');
    return { secure, slot: uuid.v5(binding, uuid.namespace.url) };
  });
  const service = { keychainService: 'rmz.headrun.employee.reconciliation.v1',
    keychainAccessible: secure.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
  const read = () => secure.getItemAsync(slot, service);

  async function reserve(operationId: string, operation: CommandName) {
    return guard(async () => {
      if (!isOperationId(operationId) || !eligible(operation)) throw new JournalError('INVALID_INPUT');
      await access('reserve', operation);
      const createdAt = Date.now();
      const expiresAt = createdAt + ttlMs;
      if (!Number.isSafeInteger(createdAt) || createdAt < 0 || !Number.isSafeInteger(expiresAt)) {
        throw new JournalError('UNAVAILABLE');
      }
      const row = JSON.stringify([binding, operation, operationId, createdAt, expiresAt, 'UNCONFIRMED']);
      await ordered(async () => {
        check();
        if (await read() !== null) throw new JournalError('UNKNOWN_OUTCOME');
        check();
        await secure.setItemAsync(slot, row, service);
        if (await read() !== row) throw new JournalError('UNAVAILABLE');
      });
      await access('reserve', operation);
      if (expired(createdAt, expiresAt)) throw new JournalError('UNKNOWN_OUTCOME');
    });
  }

  async function load(action: Action) {
    await access(action);
    const row = await ordered(async () => { check(); return read(); });
    check();
    if (row === null) return;
    const data: unknown = JSON.parse(row);
    if (!Array.isArray(data) || data.length !== 6 || data[0] !== binding ||
        !eligible(data[1]) || !isOperationId(data[2]) || !Number.isSafeInteger(data[3]) ||
        !Number.isSafeInteger(data[4]) || data[3] < 0 || data[4] <= data[3] ||
        data[5] !== 'UNCONFIRMED') throw new JournalError('UNAVAILABLE');
    const [, operation, id, createdAt, expiresAt] = data;
    await access(action, operation);
    const entry: PendingReference = Object.freeze({ operation, id, createdAt, expiresAt,
      state: expired(createdAt, expiresAt) ? 'EXPIRED' : 'UNCONFIRMED' });
    return { row, entry };
  }

  async function resolve(expected?: { id: string; status?: 'CONFIRMED' | 'REJECTED' }): Promise<'RESOLVED' | 'PENDING'> {
    const action = expected ? 'acknowledge' : 'review';
    const found = await load(action);
    if (!found) return expected ? 'PENDING' : 'RESOLVED';
    const { row, entry } = found;
    if (expected && expected.id !== entry.id) return 'PENDING';
    check();
    const proof = await lookup(entry, signal);
    await access(action, entry.operation);
    if (proof?.operation !== entry.operation || proof.id !== entry.id ||
        (expected?.status && proof.status !== expected.status)) return 'PENDING';
    const transfer = proof.status === 'TRANSFERRED' && id.safeParse(proof.caseId).success;
    if (!transfer && proof.status !== 'CONFIRMED' && proof.status !== 'REJECTED') return 'PENDING';
    return ordered(async () => {
      check();
      if (await read() !== row) throw new JournalError('UNKNOWN_OUTCOME');
      check();
      if (!transfer && (entry.state === 'EXPIRED' || expired(entry.createdAt, entry.expiresAt))) return 'PENDING';
      await secure.deleteItemAsync(slot, service);
      if (await read() !== null) throw new JournalError('UNAVAILABLE');
      return 'RESOLVED';
    });
  }

  const review = () => guard(() => resolve());
  const acknowledge = (id: string, status?: 'CONFIRMED' | 'REJECTED') => guard(async () => {
    if (!isOperationId(id)) throw new JournalError('INVALID_INPUT');
    if (await resolve({ id, status }) !== 'RESOLVED') throw new JournalError('UNKNOWN_OUTCOME');
  });
  return {
    reserve, review, acknowledge, pending: () => guard(async () => (await load('pending'))?.entry),
    portal: {
      reserve: operation => guard(async () => {
        const id = nativeUUID();
        await reserve(id, operation);
        return id;
      }),
      review, acknowledge,
    },
    async partner() { throw new JournalError('FORBIDDEN'); },
    close: () => controller.abort(),
  };
}
