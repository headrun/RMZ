import { operations as op, type Authority } from '@rmz/contracts';
import { expect, it, vi } from 'vitest';
import { actor, binding, identity, provision } from './fixture.ts';

const worker: Authority = {
  ...actor, permissions: [op.getIdentitySession.permission, op.resolveGuestContacts.permission, op.listRecentGuests.permission],
};
const tower: Authority = {
  ...actor, resource: 'tower-north', grantId: 'tower-host', grantVersion: 3, permissions: [
    op.reviewVisitRoster.permission, op.listExpectedVisitors.permission, op.createVisit.permission,
    op.getVisitorOperationStatus.permission, op.listWayfindingLocations.permission,
  ],
};
const order: Authority = {
  ...actor, resource: 'meal-42', grantId: 'order-grant', permissions: [op.getDeliveryProgress.permission],
};
const outlet: Authority = {
  ...actor, resource: 'cafe-a', grantId: 'cafe-grant', permissions: [op.getFoodOrder.permission],
};
function session(...secondary: Authority[]) {
  return binding(() => ({
    ...identity, grants: [worker, ...secondary].map(row => ({
      ...identity.grants[0], grantId: row.grantId, version: row.grantVersion, resourceId: row.resource,
    })),
  }), worker);
}

it('W-04 uses an issued tower host grant for the reviewed roster and restricts an unlisted operation', async () => {
  const permitted = vi.fn((path: string) => {
    if (path.endsWith('/visit-roster-reviews')) return { issues: [] };
    if (path.endsWith('/visits')) return op.createVisit.example.output;
    if (path.includes('locations')) return op.listWayfindingLocations.example.output;
    throw new Error('Unexpected operation');
  });
  const host = binding(req => permitted(req.path), tower);
  const f = provision(vi.fn(), { identity: session(tower),
    domains: { 'visitors-and-parcels': host, 'workplace-services': host } });
  const employee = await f.start();
  await employee.visitors.locations();
  const visit = op.createVisit.input.parse(op.createVisit.example.input);
  const result = await employee.visitors.review(visit);
  if (result.state !== 'REVIEWED') throw new Error();
  const receipt = await result.send();
  expect(receipt.members).toHaveLength(2);
  await expect(employee.visitors.revoke({ id: receipt.id, memberId: receipt.members[0].memberId, expectedVersion: 1 }))
    .rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(permitted).toHaveBeenCalledTimes(3);
  await employee.close();
});

it.each(['parentGrantId', 'employmentId'] as const)('rejects a different %s even within the same user session', async field => {
  const host = { ...binding(vi.fn(), tower), [field]: 'other' };
  const f = provision(vi.fn(), { identity: session(tower), domains: { 'visitors-and-parcels': host } });
  await expect(f.start()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(host.api.matches(tower)).toBe(false);
  expect(f.onLock).toHaveBeenCalledOnce();
});

it('rejects a mismatched order and a stale order grant on same-employment rebind', async () => {
  const delivery = vi.fn(() => op.getDeliveryProgress.example.output);
  const domains = () => ({
    'runner-delivery': binding(delivery, order),
    'food-ordering': binding(r => ({ ...op.getFoodOrder.example.output, orderId: r.path.split('/').at(-1), fulfilment: 'DESK' }), outlet),
  });
  const f = provision(vi.fn(), { identity: session(outlet, order), domains: domains() });
  const e = await f.start();
  await expect(e.cafeteria.delivery('meal-2')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(delivery).not.toHaveBeenCalled();
  expect((await e.cafeteria.delivery(order.resource)).state).toBe('PICKED_UP');
  const fresh = provision(vi.fn(), { identity: session(outlet), domains: domains() });
  await expect(e.rebind(fresh.options)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(e.signal.aborted).toBe(true);
  expect(delivery).toHaveBeenCalledOnce();
  expect(fresh.onLock).toHaveBeenCalledOnce();
});

it('does not transfer an active generation to a different employment on refresh', async () => {
  const e = await provision(vi.fn()).start();
  const other = { ...worker, resource: 'employment-b', grantId: 'grant-b' };
  const fresh = provision(vi.fn(), { identity: binding(() => identity, other) });
  await expect(e.rebind(fresh.options)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(e.signal.aborted).toBe(true);
  expect(fresh.options.identity.api.matches(other)).toBe(false);
});
