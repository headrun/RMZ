import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority, type Input } from '@rmz/contracts';
import { createPostgresService } from '../../../services/workplace-services/src/index.ts';
import { assignment, site } from '../options/operations/site.ts';
import type { CampusOptions, CampusPersistence, FixtureContext } from '../runtime/types.ts';

/** A synthetic match is created through S10. Only reception can take custody.
 * Never attach an arbitrary report from the desk's list to a visitor. */
export async function seedMatchedItem(
  invitationId: string, options: CampusOptions['workplace-services'],
  persistence: CampusPersistence['workplace-services'], assigned: FixtureContext['assigned'],
) {
  const reception = assignment('reception', 'desk-a', 'shift-reception');
  const permissions: string[] = [
    operations.reportWorkplaceItem.permission, operations.getWorkplaceItem.permission, operations.acceptItemCustody.permission,
  ];
  const actor: Authority = { ...reception, permissions, sessionId: 'seed-desk-' + invitationId };
  const current = (candidate: Authority) => isDeepStrictEqual(candidate, actor)
    && permissions.every(p => assigned(reception, p));
  if (!current(actor)) return;
  const workplace = createPostgresService({ ...options, isCurrent: current }, {
    ...persistence, verify: (candidate, permission) => permissions.includes(permission) && current(candidate),
  });
  const input: Input<'reportWorkplaceItem'> = {
    reportRef: 'found-' + invitationId, locationId: 'lobby-a', kind: 'FOUND',
    category: 'Umbrella', description: 'Synthetic visitor exercise · umbrella at reception',
  };
  const scope = { ...site, authority: actor, domain: 'workplace-services' };
  const report = operations.reportWorkplaceItem.output.parse(await workplace.dispatch({
    ...scope, operation: 'reportWorkplaceItem', input, operationId: 'report-' + invitationId, correlationId: randomUUID(),
  }));
  // A replayed report is the original receipt. Never reclaim the item from
  // another operator or restore a returned match during a cold start.
  const latest = operations.getWorkplaceItem.output.parse(await workplace.dispatch({
    ...scope, operation: 'getWorkplaceItem', input: { id: report.id }, correlationId: randomUUID(),
  }));
  if (latest.id !== report.id || latest.kind !== 'FOUND') return;
  if (latest.state === 'HELD') return latest.id;
  if (latest.state !== 'REPORTED') return;
  const held = operations.acceptItemCustody.output.parse(await workplace.dispatch({
    ...scope, operation: 'acceptItemCustody', input: { id: latest.id, expectedVersion: latest.version },
    operationId: 'custody-' + invitationId, correlationId: randomUUID(),
  }));
  if (held.id === report.id && held.state === 'HELD' && held.kind === 'FOUND') return held.id;
}
