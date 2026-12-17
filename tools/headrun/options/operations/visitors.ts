import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority } from '@rmz/contracts';
import type { CampusOptions, CampusPersistence, FixtureContext } from '../../runtime/types.ts';
import { assignment, atPilot, deskAssignments, employeeGrant, scopedDuty } from './site.ts';

const host = assignment('employee', 'tower-a');
const driver = assignment('employee', 'gate-a');
const recipient = assignment('employee', 'desk-a');

// Synthetic drivers are available exclusively in the isolated browser stack.
// Only a current, assigned gate operator can prepare this request-local lookup.
export function vehicleReader(options: CampusOptions, persistence: CampusPersistence, context: FixtureContext) {
  const permission = 'visitors-and-parcels.vehiclePresentations';
  const worker: Authority = {
    ...assignment('visit-worker', driver.resource), sessionId: randomUUID(), permissions: [permission],
  };
  return async (actor: Authority) => {
    const valid = () => process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1' && atPilot(actor) &&
      actor.role === 'guard' && !!actor.shiftId && actor.resource === worker.resource && context.current(actor) &&
      context.assigned(actor, operations.validateCampusPass.permission) &&
      context.assigned(actor, operations.admitPreapprovedVehicle.permission);
    if (!valid()) return;
    const { createPostgresService } = await import('../../../../services/visitors-and-parcels/src/index.ts');
    const source = createPostgresService(options['visitors-and-parcels'], {
      ...persistence['visitors-and-parcels'],
      verify: (candidate, action) => action === permission && isDeepStrictEqual(candidate, worker) && valid(),
    });
    return source.run(worker, permission, service => service.vehiclePresentations());
  };
}
const sample = (id: string, prefix: string) => {
  const number = id.slice(prefix.length);
  return id.startsWith(prefix) && /^\d{3}$/.test(number) && Number(number) >= 1 && Number(number) <= 250;
};

export function visitors(context: FixtureContext): CampusOptions['visitors-and-parcels'] {
  const { current, assigned } = context;
  return {
    active: (actor, action) => atPilot(actor) && current(actor)
      && actor.permissions.includes('visitors-and-parcels.' + action),
    // S01 grants the employee a tower for invitations and a separate desk
    // grant for parcels. S05 owns check-in at that tower's reception desk.
    assignedResource(actor, resource) {
      if (!atPilot(actor) || resource !== recipient.resource) return false;
      if (actor.role === 'tenant-admin') return actor.resource === actor.tenant && assigned(actor);
      const grant = employeeGrant(context, actor.principal, host.resource, 'visitors-and-parcels.createVisit');
      return !!grant && actor.role === host.role && actor.resource === host.resource && !actor.shiftId
        && actor.grantId === grant.grantId && actor.grantVersion === grant.grantVersion;
    },
    isHostActive(origin) {
      if (!atPilot(origin)) return false;
      const gate = origin.resource === driver.resource;
      if (!gate && origin.resource !== recipient.resource && origin.resource !== host.resource) return false;
      const source = employeeGrant(context, origin.hostId, gate ? driver.resource : host.resource,
        gate ? 'visitors-and-parcels.preapproveVehicleVisit' : 'visitors-and-parcels.createVisit');
      return !!source && origin.grantId === source.grantId && origin.grantVersion === source.grantVersion;
    },
    resolveMeetingPlace: request => atPilot(request) && ['lobby-a', 'cafe-a'].includes(request.meetingPlaceId)
      ? recipient.resource : undefined,
    resolveGuest(request) {
      if (!atPilot(request)) return 'INELIGIBLE';
      if (request.guestId === 'pilot-visitor' || sample(request.guestId, 'guest-')) return 'ELIGIBLE';
      return request.guestId === 'guest-b' ? 'NEEDS_APPROVAL' : 'INELIGIBLE';
    },
    // The local simulator exercises both terminal outcomes. No addresses,
    // messaging provider or external notification transport are configured.
    invitationDelivery: request => !atPilot(request) ? 'UNKNOWN' : request.channel === 'SMS' ? 'FAILED' : 'DELIVERED',
    resolveVisitorValidation: request => atPilot(request) && current(request.authority)
      ? context.resolveVisitorValidation?.(request) : undefined,
    verifyBooking(request) {
      const prefix = request.kind === 'CAB' ? 'cab-' : 'courier-';
      const ref = request.subjectRef;
      const duration = Date.parse(request.endsAt) - Date.parse(request.startsAt);
      return atPilot(request) && request.resource === driver.resource && request.gateId === driver.resource
        && (ref === prefix + 'a' || sample(ref, prefix)) && request.bookingId === 'booking-' + ref
        && duration > 0 && duration <= 86_400_000;
    },
    resolveLocation(request) {
      if (!atPilot(request)) return;
      if (request.locationId === 'desk-a') return { resource: 'desk-a', role: 'reception' };
      if (request.locationId === 'gate-a') return { resource: 'gate-a', role: 'guard' };
    },
    isRecipientActive: request => atPilot(request) && request.resource === recipient.resource
      && !!employeeGrant(context, request.recipientId, recipient.resource, 'visitors-and-parcels.listParcels'),
    // A queued intent is not evidence of delivery, attendance or release.
    verifyRecipient: request => atPilot(request) && current(request.authority)
      && (context.verifyRecipient?.(request) ?? false),
    resolveAssignment(request) {
      if (!atPilot(request) || request.resource !== recipient.resource) return;
      return deskAssignments.map(slot => scopedDuty(context, slot)).find(duty =>
        duty && duty.shiftId === request.incomingAssignmentId && assigned(duty, 'visitors-and-parcels.acceptParcelHandover'));
    },
    // Only a status reference is transferable this way. Custody still needs a
    // persisted offer and acceptance by the named incoming operator.
    successor(actor, previous, operation) {
      const permission = 'visitors-and-parcels.' + operation;
      return atPilot(actor) && current(actor) && actor.role === 'reception' && actor.resource === recipient.resource
        && previous.role === actor.role && previous.resource === actor.resource && previous.principal !== actor.principal
        && assigned(actor, permission) && deskAssignments.some(slot => {
          const duty = scopedDuty(context, slot);
          return !!duty && duty.principal === previous.principal && duty.shiftId === previous.shiftId && assigned(duty, permission);
        });
    },
    resolveOutstanding: request => atPilot(request) ? context.resolveOutstanding?.(request) : undefined,
    revokedGrants: () => undefined,
    reconcileMissing: (_, operationId) => ({ state: 'REVIEW', caseId: operationId }),
    sealPickupCode() { throw new Error('Pilot pickup codes require the private PostgreSQL delivery queue'); },
  };
}
