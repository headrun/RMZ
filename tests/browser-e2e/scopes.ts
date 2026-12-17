import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority } from '@rmz/contracts';
import type { CampusPersistence } from '../../tools/headrun/runtime/types.ts';
import { createPostgresService as workplace } from '../../services/workplace-services/src/index.ts';
import { createPostgresService as bookings } from '../../services/bookings/src/index.ts';

type Scope = Pick<Authority, 'tenant' | 'campus' | 'resource'>;
type RecordSeed = Scope & { requestId: string; title: string; slotId: string };
export type Scopes = Record<'alpha' | 'beta' | 'remote', RecordSeed>;

// Plant records outside the signed-in tower, including one in the same campus
// under a different employer. Use the owning services and their RLS writers.
export async function seedScopes(db: Pick<CampusPersistence, 'workplace-services' | 'bookings'>): Promise<Scopes> {
  assert.equal(process.env.NODE_ENV, 'test');
  async function seed(scope: Scope, label: string) {
    const actor = (role: string, permission: string): Authority => ({
      ...scope, role, principal: randomUUID(), grantId: randomUUID(), grantVersion: 1,
      sessionId: randomUUID(), permissions: [permission],
    });
    const employee = actor('employee', operations.createServiceRequest.permission);
    const current = (a: Authority) => isDeepStrictEqual(a, employee);
    const service = workplace({
      isCurrent: current, targetMinutes: () => 240,
      approvedMap: () => ({ ...scope, version: 1, edges: [], locations: [
        { id: 'lobby', label, kind: 'LANDMARK', buildingId: scope.resource, floorId: 'ground' },
      ] }),
    }, { ...db['workplace-services'], verify: (a, p) => current(a) && employee.permissions.includes(p) });
    const title = label + ' lighting repair';
    const request = operations.createServiceRequest.output.parse(await service.dispatch({
      ...scope, domain: 'workplace-services', operation: 'createServiceRequest', authority: employee,
      input: { locationId: 'lobby', requestRef: randomUUID(), title, details: 'Replace fixture at reception' },
      operationId: randomUUID(), correlationId: randomUUID(),
    }));
    const inventory = actor('booking-inventory', 'bookings.inventory');
    const stock = bookings({ checkGrant: () => ({ active: false }) }, {
      ...db.bookings, verify: (a, p) => isDeepStrictEqual(a, inventory) && inventory.permissions.includes(p),
    });
    const iso = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
    const slotId = randomUUID();
    await stock.run(inventory, 'bookings.inventory', s => s.installInventory([{
      ...scope, firstUnit: 1, quota: 1, capacity: 1, evidenceId: randomUUID(), verifiedUntil: iso(50),
      allocation: 'DEDICATED', blockedInLegacy: true, slot: { slotId, kind: 'MEETING_ROOM',
        resourceId: randomUUID(), label: label + ' meeting room', startsAt: iso(24), endsAt: iso(25),
        availability: 'PUBLISHED', pricePaise: 0, version: 1 },
    }]));
    return { ...scope, requestId: request.id, title, slotId };
  }
  const alpha = await seed({ tenant: 'headrun', campus: 'headrun-pilot', resource: 'tower-b' }, 'Tenant Alpha');
  const beta = await seed({ tenant: 'tenant-beta', campus: 'headrun-pilot', resource: 'tower-b' }, 'Tenant Beta');
  const remote = await seed({ tenant: 'headrun', campus: 'campus-two', resource: 'tower-a' }, 'Second campus');
  return { alpha, beta, remote };
}
