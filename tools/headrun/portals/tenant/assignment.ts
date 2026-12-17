import { operations, type Authority } from '@rmz/contracts';
import { z } from 'zod';
import { pilotOffers, tenantOffers } from '../../options/commerce/benefits.ts';
import { memberVehicleId } from '../../options/operations/vehicles.ts';
import { tenantAdministrator } from './scope.ts';
import type { Assignment, Person } from '../../../../apps/web/tenant-portal/src/model';

// Server only. The caller verifies the current grant and supplies eligible
// employments from Identity. A missing roster never becomes a sample team.
export function tenantContext(
  actor: Authority,
  verified: { mfaVerified: boolean; level: number },
  people: readonly Person[] = [],
  authorities: readonly Authority[] = [],
  approvedDomain?: 'headrun.com',
): { level: 3; assignment: Assignment } | undefined {
  if (verified.mfaVerified !== true || verified.level !== 3 || !tenantAdministrator(actor, approvedDomain)) return;

  const mayReview = actor.permissions.includes(operations.offboardEmployee.permission)
    && actor.permissions.includes(operations.getEmployeeDeparture.permission);
  const has = (resource: string, permissions: string[]) => {
    const grants = authorities.filter(a => a.resource === resource);
    const [a] = grants;
    return grants.length === 1 && a.role === actor.role && a.principal === actor.principal && !a.shiftId
      && a.tenant === actor.tenant && a.campus === actor.campus && a.grantId !== actor.grantId
      && a.sessionId === actor.sessionId && !!a.grantVersion && permissions.every(p => a.permissions.includes(p));
  };
  const finance = has(actor.campus, [operations.issueVoucher.permission, operations.getFinanceOperation.permission]);
  const parking = has('parking-a', [operations.listParkingBays.permission, operations.assignParkingBay.permission]);
  const roster: Person[] = [];
  const principals = new Set<string>();
  const employments = new Set<string>();
  if (mayReview) for (const { id, label, expectedVersion, principal, codeEligible } of people) {
    if (id === 'employment-headrun') continue;
    if (!operations.offboardEmployee.input.safeParse({ id, expectedVersion }).success || employments.has(id)) return;
    employments.add(id);
    if (!principal) {
      if (/^Batch row [1-9][0-9]{0,3}$/.test(label)) roster.push({ id, label, expectedVersion });
      continue;
    }
    if (approvedDomain !== 'headrun.com') continue;
    if (!z.uuid().safeParse(id).success || !z.uuid().safeParse(principal).success || principals.has(principal)
        || label !== 'Employee ' + id.slice(0, 8).toUpperCase()) return;
    principals.add(principal);
    roster.push({ id, label, expectedVersion, principal, codeEligible: codeEligible === true,
      ...(parking && { vehicleId: memberVehicleId(principal, id) }) });
  }
  const evaluatorOffers = actor.principal === 'pilot-administrator' ? pilotOffers : [];
  const offers = finance ? [...evaluatorOffers, ...[...principals].flatMap(tenantOffers)] : [];
  return {
    level: verified.level,
    assignment: {
      tenant: actor.tenant, campus: actor.campus, resource: actor.resource,
      company: 'Headrun', location: 'Headrun pilot', team: 'Campus team',
      people: roster, ...(approvedDomain === 'headrun.com' && { approvedDomain }),
      vouchers: offers.map(offer => ({
        ...offer, label: offer.useFor === 'PARKING' ? 'Free parking' : offer.useFor === 'BOOKING'
          ? 'Free amenity booking' : offer.benefit.kind === 'FREE_USE' ? 'Free meal' : '20% off food',
        recurrence: 'One allocation per employee. Uses do not renew.',
      })),
      asOfDay: new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(),
    },
  };
}
