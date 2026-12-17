import { z } from 'zod';
import { id, instant, revision } from '@rmz/contracts/core';
import type { Domain } from '@rmz/contracts/core';

const channel = z.enum(['SMS', 'EMAIL', 'WHATSAPP']);
const invitee = z.strictObject({ guestId: id, channel });
const roster = z.array(invitee).min(1).max(250);
const groupLabel = z.string().min(1).max(80).optional();
const member = z.strictObject({
  memberId: id, guestId: id, version: revision, channel: channel.optional(),
  state: z.enum(['PENDING_APPROVAL', 'EXPECTED', 'ARRIVED', 'CHECKED_OUT', 'REVOKED', 'EXPIRED']),
  delivery: z.enum(['HELD', 'QUEUED', 'DELIVERED', 'FAILED', 'UNKNOWN']),
});
const schedule = z.strictObject({ startsAt: instant, endsAt: instant, meetingPlaceId: id });
const change = z.strictObject({ id, expectedVersion: revision });
const memberChange = change.extend({ memberId: id });
const changedMember = z.strictObject({ id, memberId: id, version: revision });
const outstandingKind = z.enum(['ORDER', 'PARKING_PAYMENT', 'RETURN', 'CLAIM']);
const vehicle = z.strictObject({
  id, gateId: id, kind: z.enum(['CAB', 'COURIER']), startsAt: instant, endsAt: instant,
  state: z.enum(['APPROVED', 'ADMITTED', 'REVOKED']), version: revision,
});
const parcel = z.strictObject({
  id, locationId: id, version: revision, state: z.enum(['DRAFT', 'HELD', 'COLLECTED']),
  release: z.enum(['PENDING', 'APPROVED', 'DECLINED']),
  custody: z.discriminatedUnion('state', [
    z.strictObject({ state: z.literal('UNASSIGNED') }),
    z.strictObject({ state: z.literal('ACCEPTED') }),
    z.strictObject({ state: z.literal('RELEASED') }),
    z.strictObject({ state: z.literal('OFFERED'), transferId: id }),
  ]),
});

// Synthetic fixture references only. No address, pass, link or session is returned.
const windowExample = { startsAt: '2027-01-05T04:00:00Z', endsAt: '2027-01-05T06:00:00Z' };
const meeting = { ...windowExample, meetingPlaceId: 'room-b6' };
const guests = [{ guestId: 'guest-a', channel: 'WHATSAPP' }, { guestId: 'guest-b', channel: 'EMAIL' }];
const expected = {
  memberId: 'member-a', guestId: 'guest-a', version: 1, state: 'EXPECTED', delivery: 'QUEUED',
};
const pending = {
  memberId: 'member-b', guestId: 'guest-b', version: 1, state: 'PENDING_APPROVAL', delivery: 'HELD',
};
const visit = { id: 'visit-1', memberId: 'member-a' };
const permit = { id: 'permit-1', gateId: 'gate-2', kind: 'COURIER', ...windowExample };
const held = {
  id: 'parcel-1', locationId: 'desk-b', version: 1, state: 'HELD', release: 'PENDING',
  custody: { state: 'ACCEPTED' },
};
const approved = { ...held, release: 'APPROVED', version: 2 };

export const domain = {
  name: 'visitors-and-parcels',
  operations: {
    reviewVisitRoster: {
      method: 'POST', path: '/api/v1/visit-roster-reviews',
      permission: 'visitors-and-parcels.reviewVisitRoster',
      input: z.strictObject({ guests: roster }),
      output: z.strictObject({
        issues: z.array(z.strictObject({
          row: z.int().positive(), reason: z.enum(['DUPLICATE', 'INELIGIBLE', 'CHANNEL_UNAVAILABLE']),
        })),
      }),
      example: { input: { guests: [...guests, guests[0]] }, output: { issues: [{ row: 3, reason: 'DUPLICATE' }] } },
    },
    createVisit: {
      method: 'POST', path: '/api/v1/visits', permission: 'visitors-and-parcels.createVisit',
      input: schedule.extend({ invitationId: id, guests: roster, groupLabel }),
      output: z.strictObject({ id, version: revision, members: z.array(member).min(1).max(250) }),
      example: {
        input: { ...meeting, invitationId: 'invite-1', groupLabel: 'Partner workshop', guests },
        output: { id: 'visit-1', version: 1, members: [expected, pending] },
      },
    },
    approveVisitMember: {
      method: 'POST', path: '/api/v1/visits/{id}/approvals',
      permission: 'visitors-and-parcels.approveVisitMember',
      input: memberChange, output: member,
      example: {
        input: { id: 'visit-1', memberId: 'member-b', expectedVersion: 1 },
        output: { ...pending, state: 'EXPECTED', delivery: 'QUEUED', version: 2 },
      },
    },
    reissueVisitMember: {
      method: 'POST', path: '/api/v1/visits/{id}/reissues',
      permission: 'visitors-and-parcels.reissueVisitMember',
      input: memberChange.extend({ channel }), output: member,
      example: {
        input: { id: 'visit-1', memberId: 'member-a', expectedVersion: 1, channel: 'EMAIL' },
        output: { ...expected, channel: 'EMAIL', version: 2 },
      },
    },
    listExpectedVisitors: {
      method: 'GET', path: '/api/v1/visits', permission: 'visitors-and-parcels.listExpectedVisitors',
      input: z.strictObject({ from: instant, until: instant, visitId: id.optional(), cursor: id.optional() }),
      output: z.strictObject({
        visits: z.array(schedule.extend({
          id, hostId: id, groupLabel, members: z.array(member).max(250),
          totalMembers: z.int().positive(), arrivalCount: z.int().nonnegative(), version: revision,
        })), nextCursor: id.optional(),
      }),
      example: {
        input: { from: meeting.startsAt, until: meeting.endsAt },
        output: { visits: [{
          ...meeting, id: 'visit-1', version: 1, hostId: 'host-1', groupLabel: 'Partner workshop',
          members: [expected, pending], totalMembers: 2, arrivalCount: 0,
        }] },
      },
    },
    getVisitorItinerary: {
      method: 'GET', path: '/api/v1/visits/{id}/itinerary',
      permission: 'visitors-and-parcels.getVisitorItinerary',
      input: z.strictObject({ id, memberId: id }),
      output: schedule.extend({ id, memberId: id, entitlementId: id, version: revision }),
      example: { input: visit, output: { ...visit, ...meeting, entitlementId: 'pass-ref-a', version: 1 } },
    },
    resolveVisitorScan: {
      method: 'GET', path: '/api/v1/visitor-scans/{id}',
      permission: 'visitors-and-parcels.resolveVisitorScan',
      input: z.strictObject({ id }),
      output: z.strictObject({
        target: z.discriminatedUnion('kind', [
          z.strictObject({ kind: z.literal('VISITOR'), id, memberId: id, version: revision }),
          z.strictObject({ kind: z.literal('VEHICLE'), id, version: revision }),
        ]),
      }),
      example: { input: { id: 'scan-desk-b' }, output: { target: { kind: 'VISITOR', ...visit, version: 1 } } },
    },
    checkInVisitor: {
      method: 'POST', path: '/api/v1/visits/{id}/check-ins',
      permission: 'visitors-and-parcels.checkInVisitor',
      input: memberChange.extend({ validationId: id }),
      output: changedMember.extend({ state: z.literal('ARRIVED'), arrivalId: id, confirmedAt: instant }),
      example: {
        input: { ...visit, validationId: 'scan-desk-b', expectedVersion: 1 },
        output: { ...visit, state: 'ARRIVED', arrivalId: 'arrival-a', confirmedAt: '2027-01-05T04:05:00Z', version: 2 },
      },
    },
    checkOutVisitor: {
      method: 'POST', path: '/api/v1/visits/{id}/checkout',
      permission: 'visitors-and-parcels.checkOutVisitor',
      input: memberChange, output: changedMember.extend({ state: z.literal('CHECKED_OUT'), checkedOutAt: instant }),
      example: {
        input: { ...visit, expectedVersion: 2 },
        output: { ...visit, state: 'CHECKED_OUT', checkedOutAt: '2027-01-05T05:50:00Z', version: 3 },
      },
    },
    revokeVisitMember: {
      method: 'POST', path: '/api/v1/visits/{id}/revocations',
      permission: 'visitors-and-parcels.revokeVisitMember',
      input: memberChange, output: changedMember.extend({ state: z.literal('REVOKED') }),
      example: {
        input: { id: 'visit-1', memberId: 'member-b', expectedVersion: 2 },
        output: { id: 'visit-1', memberId: 'member-b', state: 'REVOKED', version: 3 },
      },
    },
    getOutstandingVisitService: {
      method: 'GET', path: '/api/v1/visits/{id}/outstanding-service',
      permission: 'visitors-and-parcels.getOutstandingVisitService',
      input: z.strictObject({ id, memberId: id, kind: outstandingKind, resourceId: id }),
      output: z.strictObject({ kind: outstandingKind, resourceId: id, expiresAt: instant, version: revision }),
      example: {
        input: { ...visit, kind: 'ORDER', resourceId: 'order-a' },
        output: { kind: 'ORDER', resourceId: 'order-a', expiresAt: '2027-01-05T06:10:00Z', version: 1 },
      },
    },
    preapproveVehicleVisit: {
      method: 'POST', path: '/api/v1/vehicle-visits',
      permission: 'visitors-and-parcels.preapproveVehicleVisit',
      input: vehicle.pick({ kind: true, gateId: true, startsAt: true, endsAt: true })
        .extend({ bookingId: id, subjectRef: id }),
      output: vehicle,
      example: {
        input: { ...windowExample, kind: 'COURIER', gateId: 'gate-2', bookingId: 'booking-c', subjectRef: 'carrier-c' },
        output: { ...permit, state: 'APPROVED', version: 1 },
      },
    },
    listVehiclePreapprovals: {
      method: 'GET', path: '/api/v1/vehicle-visits',
      permission: 'visitors-and-parcels.listVehiclePreapprovals',
      input: z.strictObject({ cursor: id.optional() }),
      output: z.strictObject({ permits: z.array(vehicle), nextCursor: id.optional() }),
      example: { input: {}, output: { permits: [{ ...permit, state: 'APPROVED', version: 1 }] } },
    },
    admitPreapprovedVehicle: {
      method: 'POST', path: '/api/v1/vehicle-visits/{id}/admissions',
      permission: 'visitors-and-parcels.admitPreapprovedVehicle',
      input: change.extend({ validationId: id }), output: vehicle,
      example: {
        input: { id: 'permit-1', validationId: 'scan-gate-2', expectedVersion: 1 },
        output: { ...permit, state: 'ADMITTED', version: 2 },
      },
    },
    revokeVehiclePreapproval: {
      method: 'POST', path: '/api/v1/vehicle-visits/{id}/revocations',
      permission: 'visitors-and-parcels.revokeVehiclePreapproval',
      input: change, output: vehicle,
      example: {
        input: { id: 'permit-2', expectedVersion: 1 },
        output: { ...permit, id: 'permit-2', kind: 'CAB', state: 'REVOKED', version: 2 },
      },
    },
    logParcel: {
      method: 'POST', path: '/api/v1/parcels', permission: 'visitors-and-parcels.logParcel',
      input: z.strictObject({
        consignmentId: id, recipientId: id, locationId: id, action: z.enum(['SAVE_DRAFT', 'RECEIVE']),
      }),
      output: parcel,
      example: {
        input: { consignmentId: 'shipment-1', recipientId: 'employee-a', locationId: 'desk-b', action: 'RECEIVE' },
        output: held,
      },
    },
    receiveParcelDraft: {
      method: 'POST', path: '/api/v1/parcels/{id}/receipt',
      permission: 'visitors-and-parcels.receiveParcelDraft',
      input: change, output: parcel,
      example: {
        input: { id: 'parcel-2', expectedVersion: 1 }, output: { ...held, id: 'parcel-2', version: 2 },
      },
    },
    listParcels: {
      method: 'GET', path: '/api/v1/parcels', permission: 'visitors-and-parcels.listParcels',
      input: z.strictObject({ cursor: id.optional(), parcelId: id.optional() }),
      output: z.strictObject({ parcels: z.array(parcel.extend({
        mine: z.boolean().optional(), awaitingMe: z.boolean().optional(),
      })), nextCursor: id.optional() }),
      example: { input: { parcelId: 'parcel-1' }, output: { parcels: [held] } },
    },
    decideParcelRelease: {
      method: 'POST', path: '/api/v1/parcels/{id}/release-decisions',
      permission: 'visitors-and-parcels.decideParcelRelease',
      input: change.extend({ decision: z.enum(['APPROVED', 'DECLINED']) }), output: parcel,
      example: { input: { id: 'parcel-1', expectedVersion: 1, decision: 'APPROVED' }, output: approved },
    },
    requestParcelPickupCode: {
      method: 'POST', path: '/api/v1/parcels/{id}/pickup-codes',
      permission: 'visitors-and-parcels.requestParcelPickupCode',
      input: change.extend({ reason: z.enum(['INITIAL', 'LOST', 'EXPIRED']) }),
      output: z.strictObject({ id, version: revision, expiresAt: instant, intentId: id }),
      example: {
        input: { id: 'parcel-1', expectedVersion: 2, reason: 'INITIAL' },
        output: { id: 'parcel-1', version: 3, expiresAt: '2027-01-05T05:00:00Z', intentId: 'intent-code-1' },
      },
    },
    getParcelPickupCode: {
      method: 'GET', path: '/api/v1/parcels/{id}/pickup-code',
      permission: 'visitors-and-parcels.getParcelPickupCode',
      input: z.strictObject({ id }),
      output: z.strictObject({ id, version: revision, pickupCode: z.string().regex(/^[0-9]{6}$/), expiresAt: instant }),
      example: {
        input: { id: 'parcel-1' },
        output: { id: 'parcel-1', version: 3, pickupCode: '001234', expiresAt: '2027-01-05T05:00:00Z' },
      },
    },
    offerParcelHandover: {
      method: 'POST', path: '/api/v1/parcels/{id}/handover-offers',
      permission: 'visitors-and-parcels.offerParcelHandover',
      input: change.extend({ incomingAssignmentId: id }), output: parcel,
      example: {
        input: { id: 'parcel-1', expectedVersion: 3, incomingAssignmentId: 'duty-b' },
        output: { ...approved, version: 4, custody: { state: 'OFFERED', transferId: 'transfer-1' } },
      },
    },
    acceptParcelHandover: {
      method: 'POST', path: '/api/v1/parcels/{id}/handover-acceptances',
      permission: 'visitors-and-parcels.acceptParcelHandover',
      input: change.extend({ transferId: id }), output: parcel,
      example: {
        input: { id: 'parcel-1', expectedVersion: 4, transferId: 'transfer-1' },
        output: { ...approved, version: 5 },
      },
    },
    collectParcel: {
      method: 'POST', path: '/api/v1/parcels/{id}/collections',
      permission: 'visitors-and-parcels.collectParcel',
      input: change.extend({
        locationId: id, recipientProofId: id, pickupCode: z.string().regex(/^[0-9]{6,10}$/),
      }),
      output: z.strictObject({ id, version: revision, state: z.literal('COLLECTED'), collectionId: id, collectedAt: instant }),
      example: {
        input: { id: 'parcel-1', expectedVersion: 5, locationId: 'desk-b', recipientProofId: 'proof-a', pickupCode: '001234' },
        output: { id: 'parcel-1', version: 6, state: 'COLLECTED', collectionId: 'collection-1', collectedAt: '2027-01-05T04:45:00Z' },
      },
    },
    getVisitorOperationStatus: {
      method: 'GET', path: '/api/v1/visitor-operations/{id}',
      permission: 'visitors-and-parcels.getVisitorOperationStatus',
      input: z.strictObject({ id }),
      output: z.strictObject({
        outcome: z.discriminatedUnion('state', [
          z.strictObject({ state: z.literal('COMMITTED'), resultId: id, version: revision }),
          z.strictObject({ state: z.literal('NOT_RECEIVED') }),
          z.strictObject({ state: z.literal('REVIEW'), caseId: id }),
        ]),
      }),
      example: {
        input: { id: 'operation-f' },
        output: { outcome: { state: 'COMMITTED', resultId: 'collection-1', version: 6 } },
      },
    },
  },
  emits: {
    'visitor.arrival-confirmed': z.strictObject({ visitId: id, memberId: id, hostId: id, arrivalId: id }),
  },
  consumes: ['identity.employee.offboarded', 'identity.grant.revoked'],
} as const satisfies Domain;
