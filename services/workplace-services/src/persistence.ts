import { createHmac } from 'node:crypto';
import type { Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/workplace-services';
import { ServiceError, type DurableContext } from '@rmz/service-runtime';
import type { Boundary } from './routing.ts';

/** One repository entry per map member. A private resource suffix prevents
 * collisions across towers without storing raw tower IDs in collection names. */
export function resourceMap<T>(state: DurableContext | undefined, name: string): Map<string, T> {
  if (!state) return new Map();
  return collection(state, name, state.actor.resource);
}

function collection<T>(state: DurableContext, name: string, resource: string) {
  const scope = createHmac('sha256', state.secret('workplaceScope'))
    .update(resource).digest('hex').slice(0, 40);
  return state.map<string, T>('wp' + name + '_' + scope);
}

/** Read the configured tower under the same service/tenant/campus lock.
 * A desk never writes to that collection or changes the transaction actor. */
export function towerReports<T>(state: DurableContext, source: Boundary): ReadonlyMap<string, T> {
  const { actor, permission } = state;
  if (state.service !== domain.name || actor.role !== 'reception' || !actor.shiftId ||
    source.tenant !== actor.tenant || source.campus !== actor.campus ||
    (permission !== domain.operations.reportWorkplaceItem.permission &&
      permission !== domain.operations.listWorkplaceItems.permission)) throw new ServiceError('FORBIDDEN');
  return collection<T>(state, 'Reports', source.resource);
}

/** Worker arguments cannot substitute a second authority inside a transaction. */
export function bindActor(state: DurableContext | undefined, actor: Authority) {
  if (!state) return;
  const expected = state.actor;
  if (state.service !== 'workplace-services' ||
    actor.tenant !== expected.tenant || actor.campus !== expected.campus || actor.resource !== expected.resource ||
    actor.role !== expected.role || actor.principal !== expected.principal || actor.grantId !== expected.grantId ||
    actor.grantVersion !== expected.grantVersion || actor.shiftId !== expected.shiftId ||
    actor.sessionId !== expected.sessionId || actor.permissions.some(p => !expected.permissions.includes(p))) {
    throw new ServiceError('FORBIDDEN');
  }
}

export async function award(state: DurableContext, itemId: string, claimId: string) {
  const saved = await state.client.query(
    'INSERT INTO workplace_claim_awards (item_id,claim_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [itemId, claimId]);
  if (saved.rowCount !== 1) throw new ServiceError('CONFLICT');
}

export async function release(state: DurableContext, itemId: string, claimId: string, receipt: string) {
  const digest = createHmac('sha256', state.secret('workplaceReceipt')).update(receipt).digest('hex');
  const saved = await state.client.query(
    `UPDATE workplace_claim_awards SET receipt_digest = $3, returned_at = statement_timestamp()
      WHERE item_id = $1 AND claim_id = $2 AND returned_at IS NULL`, [itemId, claimId, digest]);
  if (saved.rowCount !== 1) throw new ServiceError('CONFLICT');
}
