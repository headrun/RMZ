import { authority, commandHeaders, domains, type Authority, type Domain, type OperationName } from '@rmz/contracts';
import { discardChanges, UnknownCommitError, withRecords } from '@rmz/db-core';
import type { PersistenceOptions } from './durable.ts';
import { ServiceError } from './index.ts';
import { committedReceipt, type ReceiptStatus } from './transactions.ts';

/**
 * Confirm only a successful, non-credential command on the same assignment.
 * False leaves the reference unresolved. It never authorizes resubmission.
 */
export function lookupCommittedReceipt(
  persistence: PersistenceOptions, actor: Authority, operation: OperationName, id: string,
): Promise<boolean>;
/** Return only the status of this attempt, never its input, response or refusal reason. */
export function lookupCommittedReceipt(
  persistence: PersistenceOptions, actor: Authority, operation: OperationName, id: string, mode: 'status',
): Promise<ReceiptStatus>;
export async function lookupCommittedReceipt(
  persistence: PersistenceOptions, actor: Authority, operation: OperationName, id: string, mode?: 'status',
): Promise<boolean | ReceiptStatus> {
  if (typeof operation !== 'string' || !commandHeaders.shape['idempotency-key'].safeParse(id).success) {
    throw new ServiceError('INVALID_INPUT');
  }
  const domain: Domain | undefined = domains.find(candidate => Object.hasOwn(candidate.operations, operation));
  if (!domain) throw new ServiceError('NOT_FOUND');
  const op = domain.operations[operation];
  const parsed = authority.safeParse(actor);
  if (!parsed.success) throw new ServiceError('UNAUTHENTICATED');
  const current = parsed.data;
  if (op.method !== 'POST' || op.permission !== `${domain.name}.${operation}` ||
    current.role === 'bootstrap' || current.grantVersion === 0 || current.tenant === 'identity-vault' ||
    current.campus === 'identity-vault' || !current.permissions.includes(op.permission)) {
    throw new ServiceError('FORBIDDEN');
  }

  const { pool, key, verify } = persistence;
  if (!(key instanceof Uint8Array) || key.byteLength !== 32 ||
    typeof verify !== 'function' || typeof pool?.connect !== 'function') {
    throw new ServiceError('UNAVAILABLE');
  }
  async function check() {
    if (await verify(structuredClone(current), op.permission) !== true) throw new ServiceError('FORBIDDEN');
  }
  const root = Buffer.from(key);
  try {
    await check();
    const status = await withRecords(pool, current, domain.name, root, async records => {
      await check();
      // No handler, replay hook, audit insertion, outbox or domain flush.
      discardChanges(records);
      return committedReceipt(records, operation, id, op);
    }, check);
    return mode === 'status' ? status : status === 'CONFIRMED';
  } catch (error) {
    if (error instanceof UnknownCommitError) throw new ServiceError('UNKNOWN_OUTCOME');
    if (error instanceof ServiceError && error.code === 'FORBIDDEN') throw new ServiceError('FORBIDDEN');
    throw new ServiceError('UNAVAILABLE');
  } finally {
    root.fill(0);
  }
}
