import assert from 'node:assert/strict';
import type { GatewayCall } from '../../packages/service-runtime/src/index.ts';
import type { VisitorService } from '../../services/identity-and-tenancy/src/index.ts';
import type { Options as Visits } from '../../services/visitors-and-parcels/src/index.ts';
import { site, type Databases } from './guest-claim-owners.ts';
import { guestShared, type GuestAccess, type GuestBindings, type Link, type Visit } from './guest-shared.ts';

export type { GuestAccess } from './guest-shared.ts';
export type GuestOptions = Pick<GuestBindings, 'domains' | 'authorize'> & {
  now: () => number;
  services: VisitorService[];
  outletIds?: string[];
  resolveOutstanding: NonNullable<Visits['resolveOutstanding']>;
  dispatch: (call: GatewayCall, access: GuestAccess) => Promise<unknown>;
};
type Purpose = 'VISIT' | 'ORDER' | 'RETURN' | 'PARKING_PAYMENT';

export async function guestJourney(db: Databases, options: GuestOptions) {
  const h = await guestShared(db, options.now, {
    ...options, dispatch: (call, access) => options.dispatch(call, access),
    proof: async (row, services) => {
      const a = row.assignment;
      assert(a);
      if (a.kind === 'CLAIM') return false;
      if (a.kind !== 'VISIT') {
        return services.outstanding({
          ...site, guestId: row.uid, id: a.visitId, memberId: a.memberId, kind: a.kind, resourceId: a.resourceId,
        });
      }
      const visit = await services.active(a.memberId);
      // The synthetic eligibility policy is supplied by the tenant, independently of the invitation.
      return { ...visit, eligibility: {
        ...site, guestId: visit.holder, visitId: visit.visitId, memberId: visit.memberId,
        entitlementId: visit.entitlementId, towerId: visit.resource, expiresAt: visit.expiresAt,
        version: 1, services: options.services, ...(options.outletIds && { outletIds: options.outletIds }),
      } };
    },
  });
  function link(guest: Visit, kind: Purpose = 'VISIT', resourceId?: string) {
    const member = { visitId: guest.visitId, memberId: guest.memberId, entitlementId: guest.entitlementId, towerId: guest.resource };
    if (kind === 'VISIT') return h.link(guest, { ...member, kind, services: options.services });
    assert(resourceId);
    return h.link(guest, { ...member, kind, resourceId });
  }
  async function exchange(row: Link) {
    const { assignment, bind } = await h.exchange(row);
    assert(assignment.kind !== 'CLAIM');
    const client = bind(assignment.kind === 'VISIT' ? assignment.memberId : assignment.resourceId);
    assert.equal(client.grant.kind, assignment.kind);
    return client;
  }
  const { active, outstanding, arrive, checkout, scan } = h.services;
  return { ...h, link, exchange, active, outstanding, arrive, checkout, scan };
}
