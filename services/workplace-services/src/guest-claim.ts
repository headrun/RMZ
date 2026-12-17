import { id, instant, type Authority } from '@rmz/contracts/core';
import { ServiceError } from '@rmz/service-runtime';
import type { Boundary, Result } from './routing.ts';

interface Visit {
  id: string;
  memberId: string;
  guestId: string;
  entitlementId: string;
}

export type VisitorAccess = Visit & { expiresAt: string } &
  ({ kind: 'ACTIVE' } | { kind: 'CLAIM'; claimId: string; version: number });

export interface OutstandingClaimRequest extends Boundary, Visit {
  kind: string;
  resourceId: string;
  checkedOutAt: string;
}

export interface Filing {
  record: Result<'getItemClaim'>;
  claimant: string;
  // Never infer a visit from a principal, a later review time or a new grant.
  visit?: Visit & { expiresAt: string; openedAt: string };
  decision?: { actor: string; ref: string };
  receipt?: { actor: string; ref: string };
}

export function validVisitor(actor: Authority, value: VisitorAccess | undefined, time: number): VisitorAccess {
  if (!value || value.guestId !== actor.principal ||
      ![value.id, value.memberId, value.entitlementId].every(field => id.safeParse(field).success) ||
      !(value.kind === 'ACTIVE' || (value.kind === 'CLAIM' && id.safeParse(value.claimId).success &&
        Number.isSafeInteger(value.version) && value.version > 0)) ||
      !instant.safeParse(value.expiresAt).success || !(Date.parse(value.expiresAt) > time)) {
    throw new ServiceError('FORBIDDEN');
  }
  return value;
}

export function openedVisit(actor: Authority, value: VisitorAccess, openedAt: string) {
  const { id, memberId, guestId, entitlementId, expiresAt, kind } = validVisitor(actor, value, Date.parse(openedAt));
  if (kind !== 'ACTIVE') throw new ServiceError('FORBIDDEN');
  return { id, memberId, guestId, entitlementId, openedAt, expiresAt };
}

export function sameVisit(filing: Filing, current: Visit) {
  const visit = filing.visit;
  return visit !== undefined && filing.claimant === current.guestId && visit.guestId === current.guestId &&
    visit.id === current.id && visit.memberId === current.memberId && visit.entitlementId === current.entitlementId;
}

// Check the item as well. Return to a competing claimant ends outstanding
// access even if the remaining submitted claim has not been reviewed yet.
export function openGuestClaim(filing: Filing, item: Result<'reportWorkplaceItem'> | undefined,
  current: Visit, claimId: string, time: number) {
  const { record, visit } = filing;
  if (!visit || !sameVisit(filing, current) || record.id !== claimId ||
      (record.state !== 'SUBMITTED' && record.state !== 'VERIFIED') ||
      !Number.isSafeInteger(record.version) || record.version <= 0 ||
      item?.id !== record.itemId || item.kind !== 'FOUND' ||
      (item.state !== 'HELD' && item.state !== 'TRANSFER_PENDING') ||
      !(Date.parse(visit.openedAt) <= time && time < Date.parse(visit.expiresAt))) return undefined;
  return visit;
}

export function outstandingProof(owner: Authority, request: OutstandingClaimRequest, filing: Filing,
  item: Result<'reportWorkplaceItem'> | undefined, time: number) {
  const visit = openGuestClaim(filing, item, request, request.resourceId, time);
  const checkout = Date.parse(request.checkedOutAt);
  if (!visit || !instant.safeParse(request.checkedOutAt).success ||
      !(Date.parse(visit.openedAt) <= checkout && checkout <= time)) return undefined;
  return {
    tenant: owner.tenant, campus: owner.campus, resource: owner.resource,
    id: visit.id, memberId: visit.memberId, guestId: visit.guestId, entitlementId: visit.entitlementId,
    kind: 'CLAIM' as const, resourceId: filing.record.id, version: filing.record.version, open: true as const,
    checkedOutAt: request.checkedOutAt, openedAt: visit.openedAt, expiresAt: visit.expiresAt,
  };
}
