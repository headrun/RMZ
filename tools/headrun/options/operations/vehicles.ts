import { createHash } from 'node:crypto';
import { operations } from '@rmz/contracts';
import { z } from 'zod';
import type { ActiveVisit, Inventory } from '../../../../services/mobility/src/index.ts';
import type { FixtureContext } from '../../runtime/types.ts';
import { pilotGuestId } from '../../visits/guest-client.ts';
import { assignment, atPilot, employeeGrant, site } from './site.ts';

export const parking = { ...site, resource: 'parking-a' };
export const labels = [...'abcdefgh'];
export const guest = 'pilot-visitor';
const tester = assignment('employee', parking.resource);
const uuid = z.uuid();
// The daily exercise visit has one additional car under explicit host terms.
// Invitations issued to named guests never acquire this entitlement.
export const hostVehicle = process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1'
  ? { id: 'vehicle-guest-host', plateHint: '••92', version: 1, owner: guest,
    payer: 'HOST' as const, identityHint: 'pilot-visitor-host' } : undefined;

// The pilot has no vehicle-registration integration. Keep the original eight
// test cars with their owner and provision a distinct synthetic car per employment.
export function memberVehicleId(principal: string, employmentId: string) {
  const key = JSON.stringify([parking.tenant, parking.campus, parking.resource, principal, employmentId]);
  return 'vehicle-m' + createHash('sha256').update(key).digest('hex').slice(0, 32);
}

export const testVehicles: Inventory['vehicles'] = [
  ...labels.map((suffix, i) => ({
    id: 'vehicle-' + suffix, plateHint: '••' + (21 + i), version: 1, owner: tester.principal,
    payer: 'EMPLOYEE' as const, identityHint: 'pilot-badge-' + suffix,
  })),
  { id: 'vehicle-guest', plateHint: '••90', version: 1, owner: guest,
    payer: 'VISITOR', identityHint: 'pilot-visitor-badge' },
  { id: 'vehicle-guest-late', plateHint: '••91', version: 1, owner: guest,
    payer: 'VISITOR', identityHint: 'pilot-visitor-delayed' },
  ...(hostVehicle ? [hostVehicle] : []),
];

// Repeated sample guest names are common across unrelated invitations. Only
// the server-projected S05 member can add its own vehicle to S04's inventory.
export function visitVehicleId(memberId: string) {
  if (uuid.safeParse(memberId).success) return 'vehicle-guest-m' + memberId.replaceAll('-', '').toLowerCase();
}

export function visitVehicle(visit: ActiveVisit, now: number): Inventory['vehicles'][number] | undefined {
  if (!atPilot(visit) || visit.resource !== parking.resource || visit.kind !== 'VISITOR' ||
    !pilotGuestId.safeParse(visit.holder).success || !uuid.safeParse(visit.visitId).success ||
    !uuid.safeParse(visit.entitlementId).success || !(Date.parse(visit.startsAt) <= now && now < Date.parse(visit.expiresAt))) return;
  const id = visitVehicleId(visit.memberId);
  if (!id) return;
  const hint = id.slice(-6).toUpperCase();
  return { id, owner: visit.holder, plateHint: '••' + hint, identityHint: 'pilot-guest-' + hint,
    payer: 'VISITOR', version: 1 };
}

export function vehicleOwner(context: FixtureContext, principal: string) {
  if (!employeeGrant(context, principal, parking.resource, operations.listMobilityVehicles.permission)) return;
  return employeeGrant(context, principal, undefined, operations.getIdentitySession.permission);
}

export function memberVehicles(context: FixtureContext): Inventory['vehicles'] {
  const cars: Inventory['vehicles'] = [];
  for (const member of context.employees?.() ?? []) {
    if (member.principal === tester.principal) continue;
    const owner = vehicleOwner(context, member.principal);
    if (!owner || owner.resource !== member.resource || owner.grantId !== member.grantId ||
      owner.grantVersion !== member.grantVersion) continue;
    const id = memberVehicleId(owner.principal, owner.resource);
    const hint = id.slice(-6).toUpperCase();
    cars.push({ id, owner: owner.principal, plateHint: '••' + hint, version: 1,
      payer: 'EMPLOYEE', identityHint: 'pilot-badge-' + hint });
  }
  return cars;
}

export function activeVehicle(context: FixtureContext, id: string) {
  const test = testVehicles.find(vehicle => vehicle.id === id);
  return test ? test.owner === guest || !!vehicleOwner(context, test.owner)
    : memberVehicles(context).some(vehicle => vehicle.id === id);
}

export function ownsVehicle(principal: string, employmentId: string, id?: string) {
  // Historical tester sessions can predate the optional vehicleId field.
  return principal === tester.principal
    ? !id || testVehicles.some(vehicle => vehicle.owner === principal && vehicle.id === id)
    : id === memberVehicleId(principal, employmentId);
}
