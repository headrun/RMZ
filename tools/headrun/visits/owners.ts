import { isDeepStrictEqual } from 'node:util';
import type { Authority } from '@rmz/contracts';
import { createPostgresService as dining } from '../../../services/food-ordering/src/index.ts';
import { createPostgresService as mobility } from '../../../services/mobility/src/index.ts';
import type { OutstandingOwnerQuery } from '../../../services/visitors-and-parcels/src/index.ts';
import { createPostgresService as workplace } from '../../../services/workplace-services/src/index.ts';
import { desk, outlet, privateDb, worker } from '../options/commerce/common.ts';
import { listVisitParking } from '../options/operations/mobility.ts';
import { atPilot, site } from '../options/operations/site.ts';
import type { CampusOptions, CampusPersistence } from '../runtime/types.ts';
import { pilotGuestId } from './guest-client.ts';
import { guest, ifEligible, type PilotVisit, type VisitResources } from './proof.ts';

type Owner = 'visitors-and-parcels' | 'workplace-services' | 'food-ordering' | 'mobility';
export type Options = Pick<CampusOptions, Owner>;
export type Stores = Pick<CampusPersistence, Owner>;
export type Member = Pick<PilotVisit, 'visitId' | 'memberId' | 'entitlementId' | 'guestId'>;
export const parking = 'parking-a';
const s05 = 'visitors-and-parcels';

export function memberScope({ visitId, memberId, entitlementId, guestId = guest }: Member) {
  return { ...site, resource: desk, guestId, visitId, memberId, entitlementId };
}

// The pilot has one explicit tower-to-facility mapping. The S05 and S08
// projections always retain the tower. Only S04 sees its parking resource.
export function parkingScope({ visitId, memberId, entitlementId, guestId = guest }: Member) {
  return { ...site, resource: parking, holder: guestId, visitId, memberId, entitlementId };
}

export function ownerReaders(options: Options, db: Stores) {
  function claims(permission: string) {
    const actor = worker(s05, desk, [permission]);
    const service = workplace({
      ...options['workplace-services'], isCurrent: candidate => isDeepStrictEqual(candidate, actor),
    }, privateDb(db['workplace-services'], actor));
    return { service, actor };
  }
  function orders(permission: string, member?: Authority, orderId?: string) {
    const actor = worker(member ? 'payments-and-finance' : s05, orderId ?? desk, [permission]);
    const config = options['food-ordering'];
    const service = dining({
      ...config, isCurrent: candidate => isDeepStrictEqual(candidate, actor) ||
        (!!member && isDeepStrictEqual(candidate, member) && config.isCurrent?.(candidate) === true),
    }, privateDb(db['food-ordering'], actor));
    return { service, actor };
  }
  function facility(role: string, permission: string) {
    const actor = worker(role, parking, [permission]);
    const service = mobility(options.mobility, privateDb(db.mobility, actor));
    return { service, actor };
  }

  async function candidates(member: Member) {
    const binding = memberScope(member);
    const permission = 'workplace-services.lookupVisitClaims';
    const claimReader = claims(permission);
    const orderReader = orders('food-ordering.listVisitOrders');
    const [{ claimIds }, { orderIds }, sessions] = await Promise.all([
      claimReader.service.run(claimReader.actor, permission, s => s.lookupVisitClaims(binding, claimReader.actor)),
      orderReader.service.listVisitOrders(binding, orderReader.actor),
      listVisitParking(parkingScope(member), options.mobility, db.mobility),
    ]);
    return { claimIds, orderIds, sessions };
  }

  async function activeResources(visit: PilotVisit): Promise<VisitResources> {
    const { claimIds, orderIds, sessions } = await candidates(visit);
    const parkingId = sessions.at(-1)?.id;
    let parkingPayer: VisitResources['parkingPayer'];
    if (parkingId) {
      const permission = 'mobility.resolveActiveParking';
      const { service, actor } = facility('identity-and-tenancy', permission);
      const request = { ...memberScope(visit), resource: parking, resourceId: parkingId };
      const pending = await ifEligible(() => service.run(actor, permission, s => s.resolveActiveParking(request)));
      if (pending && pending.resourceId === parkingId && pending.resource === parking) {
        parkingPayer = Object.freeze({
          resourceId: pending.resourceId, parkingVersion: pending.version, obligationId: pending.obligationId,
        });
      }
    }
    return {
      ...(claimIds.length && { claimId: claimIds[0] }),
      ...(orderIds.length && { orderIds: Object.freeze(orderIds) }),
      ...(parkingId && { parkingId }), ...(parkingPayer && { parkingPayer }),
    };
  }

  async function resolveOutstanding(request: Readonly<OutstandingOwnerQuery>) {
    if (!atPilot(request) || request.resource !== desk || !pilotGuestId.safeParse(request.guestId).success) return;
    switch (request.kind) {
      case 'CLAIM': {
        const permission = 'workplace-services.resolveOutstandingClaim';
        const { service, actor } = claims(permission);
        return service.run(actor, permission, s => s.resolveOutstandingClaim(request, actor));
      }
      case 'ORDER': {
        const { service, actor } = orders('food-ordering.resolveOutstanding');
        return service.resolveOutstanding(request, actor);
      }
      case 'RETURN':
      case 'PARKING_PAYMENT': {
        const permission = 'mobility.resolveOutstandingParking';
        const { service, actor } = facility(s05, permission);
        const proof = await ifEligible(() => service.run(actor, permission,
          s => s.resolveOutstandingParking({ ...request, resource: parking })));
        if (proof?.resource === parking) return { ...proof, resource: desk };
      }
    }
  }

  async function orderOwner(member: Authority, orderId: string, purpose: 'STATUS' | 'PAYMENT') {
    const { service, actor } = orders('food-ordering.lookupGuestOrder', member, orderId);
    const owner = await service.lookupGuestOrder({ authority: member, orderId, purpose }, actor);
    if (owner.outletId === outlet && owner.towerId === desk && owner.guestId === member.principal) return owner;
  }

  async function parkingOwner(member: Member, resourceId: string, obligationId: string) {
    const permission = 'mobility.resolveParkingFunding';
    const { service, actor } = facility('payments-and-finance', permission);
    const request = { ...memberScope(member), resource: parking, resourceId, obligationId };
    const owner = await service.run(actor, permission, s => s.resolveParkingFunding(request));
    if (owner.resource === parking) return { ...owner, resource: desk };
  }

  return { activeResources, candidates, resolveOutstanding, orderOwner, parkingOwner };
}

export type OwnerReaders = ReturnType<typeof ownerReaders>;
