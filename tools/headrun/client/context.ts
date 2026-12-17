import { authority, id, instant, operations, type Authority, type OperationName } from '@rmz/contracts';
import { z } from 'zod';
import { ApiError } from '../../../packages/api-clients/src/index.ts';
import { isNamedStaff } from '../mobile/duty/grants.ts';
import { staffSlots } from '../staff/contracts.ts';
import { pilotGuestId } from '../visits/guest-client.ts';

const roles: Readonly<Record<string, readonly string[]>> = {
  customer: ['employee'], security: ['guard'], 'parking-valet': ['parking', 'valet'],
  facilities: ['facilities'], 'front-office': ['reception', 'lobby-manager'], 'delivery-runner': ['runner'],
  admin: ['site-admin', 'supervisor', 'content', 'lobby-manager', 'reception', 'finance'],
  tenant: ['tenant-admin'], partner: ['outlet', 'organiser'], visitor: ['visitor'],
};

export function portalSlug(slug: string) {
  if (!Object.hasOwn(roles, slug)) throw new ApiError('FORBIDDEN', 'pilot');
  return slug;
}

// This is the pilot host's private session envelope. All public operation
// inputs, grants and outputs are parsed by the shared domain schemas.
const label = z.string().trim().min(1).max(512);
// Only the site's pseudonymous membership label belongs on the shared surface.
const member = z.strictObject({ displayName: z.string().regex(/^Employee [A-F0-9]{8}$/) });
const employeeId = z.uuid().lowercase();
const shift = id.regex(/^staff-shift-[a-f0-9]{64}$/);
const duty = z.strictObject({ slotId: id, principal: employeeId, shiftId: shift });
const windowScope = z.object({
  grantId: id, visitId: id, memberId: id, entitlementId: id, invitationId: id, towerId: id,
  guestId: pilotGuestId.optional(),
  version: z.int().positive(), grantStartsAtMs: z.int(), grantEndsAtMs: z.int(),
  grantActive: z.boolean(), sessionActive: z.boolean(), sessionExpiresAtMs: z.int(),
});
const visitor = windowScope.extend({
  state: z.enum(['EXPECTED', 'ARRIVED']).optional(),
  campusLabel: label, destinationLabel: label, staffedContact: label,
  services: z.array(z.enum(['FOOD', 'FOOD_PAYMENT', 'PARKING', 'PARKING_PAYMENT'])),
  outletIds: z.array(id), eligibilityVersion: z.int().positive(),
  eligibilityExpiresAtMs: z.int(), matchedItemId: id.optional(), route: operations.getIndoorRoute.input.optional(),
  orderIds: z.array(id).optional(), claimId: id.optional(), parkingId: id.optional(),
  parkingPayer: z.object({
    grantId: id, parentGrantId: id, resourceId: id, obligationId: id, parkingVersion: z.int().positive(),
  }).optional(),
  towerGrantId: id, parentGrantId: id,
});
const outstanding = windowScope.extend({
  kind: operations.getOutstandingVisitService.input.shape.kind, resourceId: id, towerGrantId: id.optional(),
});
const tenant = z.object({
  level: z.literal(3),
  assignment: z.object({
    tenant: id, campus: id, resource: id, company: label, location: label, team: label,
    people: z.array(operations.offboardEmployee.input.extend({
      label, principal: employeeId.optional(), vehicleId: id.optional(), codeEligible: z.boolean().optional(),
    })),
    approvedDomain: z.literal('headrun.com').optional(),
    vouchers: z.array(operations.issueVoucher.input.partial({ issuanceId: true, beneficiaryId: true })
      .extend({ label, recurrence: label })),
    asOfDay: z.iso.date(), importRef: id.optional(),
  }),
});
const envelope = z.object({
  portal: id, authorities: z.array(authority).min(1), expiresAt: instant, sessionId: id,
  mfaVerified: z.boolean().default(false), visitor: visitor.optional(), tenant: tenant.optional(), member: member.optional(),
  outstandingVisitor: z.array(outstanding).min(1).optional(),
  admin: z.object({
    publicationId: id.optional(), staffEnabled: z.boolean().optional(), exercisesDisabled: z.boolean().optional(),
    registration: operations.registerTenant.input.optional(),
  }).optional(),
  duties: z.array(duty).max(1).optional(),
  eventEntrance: z.enum(['door-a', 'door-b']).optional(),
});

export interface PilotContext {
  readonly portal: string;
  readonly authorities: readonly Authority[];
  readonly expiresAt: string;
  readonly sessionId: string;
  readonly mfaVerified: boolean;
  readonly member?: Readonly<z.output<typeof member>>;
  readonly visitor?: z.output<typeof visitor>;
  readonly outstandingVisitor?: readonly z.output<typeof outstanding>[];
  readonly tenantAssignment?: z.output<typeof tenant>;
  readonly publicationId?: string;
  readonly staffEnabled?: true;
  readonly exercisesDisabled?: true;
  readonly registration?: Readonly<z.output<typeof operations.registerTenant.input>>;
  readonly duties?: readonly z.output<typeof duty>[];
  readonly eventEntrance?: 'door-a' | 'door-b';
}

// Private signal between the session and its page owner. A network hint or
// failed authorization can never masquerade as a verified revision.
export const visitorRevision = Symbol('visitor-revision');
export const visitorUnavailable = Symbol('visitor-unavailable');

export function sameBinding(actor: PilotContext, current: PilotContext): boolean {
  function binding(scope: PilotContext) {
    if (scope.portal === 'tenant' && scope.tenantAssignment) {
      // A roster edit changes the displayed employees and voucher recipients.
      // These rows confer no authority. Keep the grant, tenant, site, employer
      // policy and every other session precondition in the comparison.
      const { people: _people, vouchers: _vouchers, ...assignment } = scope.tenantAssignment.assignment;
      return { ...scope, tenantAssignment: { ...scope.tenantAssignment, assignment } };
    }
    if (!scope.visitor) return scope;
    // A recorded order or claim may already appear in the next host read.
    // Neither identifier supplies a grant or changes write eligibility.
    const { orderIds: _orders, claimId: _claim, ...visitor } = scope.visitor;
    return { ...scope, visitor };
  }
  return JSON.stringify(binding(actor)) === JSON.stringify(binding(current));
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

const payerRights = ['getPaymentMethods', 'getPaymentIntent', 'startPaymentAttempt', 'getFinanceOperation'] as const;
const limitedRights: Record<z.output<typeof outstanding>['kind'], readonly OperationName[]> = {
  CLAIM: [], ORDER: ['getFoodOrder'], RETURN: ['getParkingSession', 'getValetPin'],
  PARKING_PAYMENT: ['getParkingSession', ...payerRights],
};

function validVisit({ portal, visitor, outstandingVisitor, authorities }: z.output<typeof envelope>) {
  if (portal !== 'visitor') return !visitor && !outstandingVisitor;
  const principal = visitor?.guestId ?? outstandingVisitor?.[0].guestId ?? 'pilot-visitor';
  if (!!visitor === !!outstandingVisitor || authorities.some(a => a.shiftId || a.principal !== principal)) return false;
  const grants = new Map(authorities.map(a => [a.grantId, a]));
  // Consume each separately verified grant once. No ambient visitor access
  // survives checkout, including through a spare member or tower binding.
  function take(grantId: string, resource: string, version: number, allowed?: readonly OperationName[]) {
    const actor = grants.get(grantId);
    if (!actor || actor.resource !== resource || actor.grantVersion !== version) return false;
    if (allowed && (actor.permissions.length !== allowed.length ||
      !allowed.every(key => actor.permissions.includes(operations[key].permission)))) return false;
    return grants.delete(grantId);
  }
  function live(visit: z.output<typeof windowScope>) {
    return visit.grantActive && visit.sessionActive && visit.memberId !== visit.towerId &&
      visit.grantStartsAtMs <= Date.now() && Date.now() < Math.min(visit.grantEndsAtMs, visit.sessionExpiresAtMs);
  }
  if (visitor) {
    const payer = visitor.parkingPayer;
    return live(visitor) && visitor.parentGrantId === visitor.grantId &&
      take(visitor.grantId, visitor.memberId, visitor.version) &&
      take(visitor.towerGrantId, visitor.towerId, visitor.version) &&
      (!payer || (payer.parentGrantId === visitor.grantId && payer.resourceId === visitor.parkingId &&
        ![visitor.memberId, visitor.towerId, 'headrun', 'headrun-pilot'].includes(payer.resourceId) &&
        visitor.services.includes('PARKING') && visitor.services.includes('PARKING_PAYMENT') &&
        take(payer.grantId, payer.resourceId, payer.parkingVersion, payerRights))) && !grants.size;
  }
  if (!outstandingVisitor) return false;
  const [first] = outstandingVisitor;
  return outstandingVisitor.every(item => live(item) && (item.guestId ?? 'pilot-visitor') === principal &&
    item.visitId === first.visitId && item.memberId === first.memberId && item.invitationId === first.invitationId &&
    item.entitlementId === first.entitlementId && item.towerId === first.towerId &&
    ![item.memberId, item.towerId, 'headrun', 'headrun-pilot'].includes(item.resourceId) &&
    take(item.grantId, item.resourceId, item.version, ['getOutstandingVisitService', ...limitedRights[item.kind]]) &&
    (item.kind === 'CLAIM'
      ? !!item.towerGrantId && take(item.towerGrantId, item.towerId, item.version, ['getItemClaim'])
      : !item.towerGrantId)) && !grants.size;
}

function validDuties({ portal, authorities, duties }: z.output<typeof envelope>) {
  if (!duties) return true;
  const [actor] = authorities;
  if (portal !== 'front-office' || authorities.length !== 1 || !isNamedStaff(actor)) return false;
  const manager = actor.role === 'lobby-manager';
  const expected = manager ? 'facilities' : 'reception';
  const action = manager ? operations.assignServiceRequest : operations.offerParcelHandover;
  return actor.permissions.includes(action.permission) && duties.every(target =>
    target.principal !== actor.principal && target.shiftId !== actor.shiftId &&
    staffSlots.some(slot => slot.slotId === target.slotId && slot.role === expected && slot.resource === actor.resource));
}

export function parseContext(portal: string, body: unknown): PilotContext {
  const parsed = envelope.safeParse(body);
  if (!parsed.success) throw new ApiError('FORBIDDEN', 'pilot');
  const { portal: scope, sessionId, expiresAt, mfaVerified, authorities, tenant, admin, visitor, outstandingVisitor,
    member, duties, eventEntrance } = parsed.data;
  if (portalSlug(portal) !== scope || Date.parse(expiresAt) <= Date.now() ||
      (['tenant', 'admin'].includes(portal) && !mfaVerified) ||
      new Set(authorities.map(a => a.grantId)).size !== authorities.length ||
      authorities.some(a => a.tenant !== 'headrun' || a.campus !== 'headrun-pilot' ||
        a.sessionId !== sessionId || !roles[portal].includes(a.role) || !a.grantVersion)) {
    throw new ApiError('FORBIDDEN', 'pilot');
  }
  if (portal === 'tenant' && authorities.some(a => a.principal !== authorities[0].principal || a.shiftId)) {
    throw new ApiError('FORBIDDEN', 'pilot');
  }
  if (tenant && (portal !== 'tenant' || !authorities.some(a => a.tenant === tenant.assignment.tenant &&
      a.campus === tenant.assignment.campus && a.resource === tenant.assignment.resource))) {
    throw new ApiError('FORBIDDEN', 'pilot');
  }
  if (member && (portal !== 'customer' || !employeeId.safeParse(authorities[0].principal).success ||
    authorities.some(a => a.principal !== authorities[0].principal || a.shiftId) ||
    !authorities.some(a => a.permissions.includes(operations.getIdentitySession.permission) &&
      employeeId.safeParse(a.resource).success && member.displayName === 'Employee ' + a.resource.slice(0, 8).toUpperCase()))) {
    throw new ApiError('FORBIDDEN', 'pilot');
  }
  if (!validVisit(parsed.data) || !validDuties(parsed.data)) throw new ApiError('FORBIDDEN', 'pilot');
  if (eventEntrance && (portal !== 'partner' || !authorities.some(a => a.role === 'organiser' &&
    a.resource === 'organiser-a' && a.permissions.includes(operations.validateEventTicket.permission) &&
    (eventEntrance === 'door-b' ? isNamedStaff(a) : a.shiftId === 'shift-organiser')))) {
    throw new ApiError('FORBIDDEN', 'pilot');
  }
  return freeze({
    portal, sessionId, expiresAt, mfaVerified, authorities, member, visitor, outstandingVisitor, tenantAssignment: tenant,
    publicationId: portal === 'admin' ? admin?.publicationId : undefined,
    ...(portal === 'admin' && admin?.staffEnabled && { staffEnabled: true as const }),
    ...(portal === 'admin' && admin?.exercisesDisabled && { exercisesDisabled: true as const }),
    ...(portal === 'admin' && admin?.registration && { registration: admin.registration }),
    duties, ...(eventEntrance && { eventEntrance }),
  });
}
