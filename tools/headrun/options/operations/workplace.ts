import type { CampusOptions, FixtureContext } from '../../runtime/types.ts';
import { pilotGuestId } from '../../visits/guest-client.ts';
import { visitorClaimAccess, visitorMatchedItem } from '../../visits/index.ts';
import { assignment, atPilot, deskAssignments, employeeGrant, scopedDuty, site } from './site.ts';
import { walkway } from './wayfinding.ts';

const tower = { ...site, resource: 'tower-a' };
const technician = assignment('facilities', tower.resource, 'shift-facilities');
const [desk] = deskAssignments;
const claim = 'workplace-services.createItemClaim';
const interval = { URGENT: 15, HIGH: 60, NORMAL: 240, LOW: 480 };
const amenities = [
  ['studio-a', 'Yoga studio'], ['gym-a', 'Fitness studio'], ['court-a', 'Badminton court'],
  ['locker-l12', 'Locker L12'], ['locker-l18', 'Locker L18'],
  ['shower-step-free', 'Step-free shower'], ['shower-standard', 'Standard shower'],
] as const;

function link(from: string, to: string, outward: string, returnTrip: string) {
  return [
    { fromLocationId: from, toLocationId: to, instruction: outward, stepFree: true, open: true },
    { fromLocationId: to, toLocationId: from, instruction: returnTrip, stepFree: true, open: true },
  ];
}

export function workplace(context: FixtureContext): CampusOptions['workplace-services'] {
  const { current, assigned } = context;
  const browserFixture = context.testScenarios && process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1';
  return {
    isCurrent: actor => atPilot(actor) && current(actor),
    approvedMap(actor) {
      // The service rechecks isCurrent before reaching this scoped catalogue,
      // including the private seed operation performed by reception.
      if (!atPilot(actor)) return;
      if (actor.resource === site.campus) {
        return {
          ...site, resource: site.campus, version: 1, edges: [],
          locations: [
            { id: 'stop-a', label: 'Tower A stop', kind: 'STOP', buildingId: tower.resource, floorId: 'ground' },
            { id: 'stop-b', label: 'North gate stop', kind: 'STOP', buildingId: 'gate-a', floorId: 'ground' },
          ],
        };
      }
      const publicArea = actor.resource === 'desk-a' && ['reception', 'visitor'].includes(actor.role);
      if (!publicArea && actor.resource !== tower.resource) return;
      const buildingId = actor.resource;
      const route = browserFixture && context.testScenarios &&
        (publicArea ? actor.role === 'visitor' : actor.role === 'employee')
        ? walkway(context.testScenarios, buildingId) : undefined;
      return {
        ...site, resource: buildingId, version: route?.version ?? 1,
        locations: [
          { id: 'lobby-a', label: 'Tower A lobby', kind: 'LANDMARK', buildingId, floorId: 'ground' },
          { id: 'lift-a', label: 'Tower A lifts', kind: 'LANDMARK', buildingId, floorId: 'ground' },
          ...route?.locations ?? [{ id: 'room-a', label: 'Meeting room A', kind: 'ROOM' as const, buildingId, floorId: '2' }],
          { id: 'cafe-a', label: 'Courtyard café', kind: 'OUTLET', buildingId, floorId: 'ground' },
          ...publicArea ? [] : [
            { id: 'desk-a', label: 'Tower A · Desk A', kind: 'LANDMARK' as const, buildingId, floorId: '2' },
            { id: 'stop-a', label: 'Tower A stop', kind: 'STOP' as const, buildingId, floorId: 'ground' },
            { id: 'stop-b', label: 'North gate stop', kind: 'STOP' as const, buildingId, floorId: 'ground' },
            { id: 'courtyard', label: 'Courtyard event entrance', kind: 'LANDMARK' as const, buildingId, floorId: 'ground' },
            { id: 'parking-b1', label: 'B1 parking', kind: 'LANDMARK' as const, buildingId, floorId: 'B1' },
            { id: 'parking-b2', label: 'B2 parking', kind: 'LANDMARK' as const, buildingId, floorId: 'B2' },
            { id: 'room-b', label: 'Gulmohar · Meeting room B', kind: 'ROOM' as const, buildingId, floorId: '2' },
            { id: 'room-c', label: 'Amaltas · Meeting room C', kind: 'ROOM' as const, buildingId, floorId: '2' },
            { id: 'shared-space-a', label: 'Garden terrace', kind: 'AMENITY' as const, buildingId, floorId: '2' },
            { id: 'sports-hall', label: 'Sports reception', kind: 'LANDMARK' as const, buildingId, floorId: '1' },
            ...amenities.map(([id, label]) => ({ id, label, kind: 'AMENITY' as const, buildingId, floorId: '1' })),
          ],
        ],
        edges: [
          ...route?.edges ?? [],
          ...link('lobby-a', 'lift-a', 'Follow the lift signs past reception.', 'Follow the lobby signs to reception.'),
          ...link('lobby-a', 'cafe-a', 'Take the courtyard corridor to the café.', 'Follow the corridor back to reception.'),
          ...link('lift-a', 'room-a', 'Take the lift to floor 2 and turn left.', 'Take the lift down to the ground floor.'),
          ...publicArea ? [] : link('room-a', 'desk-a', 'Continue to the desk beside the windows.', 'Follow the aisle to the meeting room.'),
          ...publicArea ? [] : [
            ...link('lobby-a', 'stop-a', 'Use the level entrance beside reception for Tower A stop.', 'Follow the covered path to the lobby.'),
            ...link('stop-a', 'stop-b', 'Follow the accessible campus path to North gate stop.', 'Follow the campus path to Tower A stop.'),
            ...link('cafe-a', 'courtyard', 'Take the café ramp to the courtyard event entrance.', 'Return by the ramp to the café.'),
            ...link('lift-a', 'parking-b1', 'Take the lift to B1 and follow the parking signs.', 'Take the lift to the ground floor.'),
            ...link('lift-a', 'parking-b2', 'Take the lift to B2 and follow the parking signs.', 'Take the lift to the ground floor.'),
            ...link('room-a', 'room-b', 'Continue along the corridor to Gulmohar.', 'Go back to room A.'),
            ...link('room-b', 'room-c', 'Follow the signs to Amaltas.', 'Go back to Gulmohar.'),
            ...link('room-c', 'shared-space-a', 'Take the level exit to the garden terrace.', 'Return through the doors by Amaltas.'),
            ...link('lift-a', 'sports-hall', 'Take the lift to floor 1 for sports reception.', 'Take the lift back to the ground floor.'),
            ...amenities.flatMap(([id, label]) => link('sports-hall', id,
              'Follow the signs for ' + label + '.', 'Follow the signs back to sports reception.')),
          ],
        ],
      };
    },
    deliveryDestinations: actor => atPilot(actor) && current(actor) && actor.resource === tower.resource
      && actor.role === 'employee' && assigned(actor, 'workplace-services.listDeliveryDestinations')
      ? [{ ...tower, employeeId: actor.principal, destinationId: 'desk-a', label: 'Tower A · Desk A', active: true }]
      : [],
    targetMinutes: (actor, priority) => browserFixture && process.env.RMZ_E2E_SHORT_HOLDS === '1'
      && atPilot(actor) && actor.resource === tower.resource && priority === 'NORMAL' ? 0.1 : interval[priority],
    eligibleStaff(actor, id, duty) {
      if (!atPilot(actor) || !current(actor) || !assigned(actor)) return false;
      if (duty === 'CUSTODY') return actor.role === desk.role && actor.resource === desk.resource
        && actor.principal !== id && deskAssignments.some(slot => {
          const next = scopedDuty(context, slot);
          return !!next && id === next.principal && assigned(next, 'workplace-services.acceptItemCustody');
        });
      const assignee = scopedDuty(context, technician);
      return actor.role === 'lobby-manager' && actor.resource === tower.resource
        && duty === 'FACILITIES' && !!assignee && id === assignee.principal
        && assigned(assignee, 'workplace-services.updateRepairProgress');
    },
    evidence(actor, proof) {
      if (!atPilot(actor) || !current(actor) || !assigned(actor)) return false;
      if (actor.role === 'employee' && actor.resource === tower.resource) {
        return (proof.purpose === 'REQUEST_PHOTO' && proof.reference === 'pilot-request-photo')
          || (proof.purpose === 'ITEM_PHOTO' && proof.reference === 'pilot-item-photo');
      }
      if (actor.role === technician.role && actor.resource === tower.resource) {
        const assignee = scopedDuty(context, technician);
        if (!assignee || actor.principal !== assignee.principal || actor.shiftId !== assignee.shiftId) return false;
        return (proof.purpose === 'REPAIR' && proof.reference === 'pilot-repair-' + proof.recordId)
          || (proof.purpose === 'REPAIR_PHOTO' && proof.reference === 'pilot-repair-photo');
      }
      return actor.role === desk.role && actor.resource === desk.resource
        && deskAssignments.some(slot => {
          const row = scopedDuty(context, slot);
          return row?.principal === actor.principal && row.shiftId === actor.shiftId;
        })
        // S10 supplies the claimant from the visit-bound filing. A sample
        // guest label alone never grants access to a claim or to custody.
        && (pilotGuestId.safeParse(proof.claimantId).success || !!proof.claimantId &&
          !!employeeGrant(context, proof.claimantId, desk.resource, claim))
        && ['VERIFY', 'DENY', 'RETURN'].includes(proof.purpose)
        && proof.reference === 'pilot-' + proof.purpose.toLowerCase() + '-' + proof.recordId;
    },
    visitorAccess: actor => visitorClaimAccess(context.visitor, current, context.remaining)(actor),
    lostReportSource(actor, permission) {
      if (!atPilot(actor) || !current(actor) || actor.role !== desk.role || actor.resource !== desk.resource ||
        !actor.permissions.includes(permission) || !context.currentDuty?.(actor, permission)) return;
      const active = deskAssignments.some(slot => {
        const row = scopedDuty(context, slot);
        return row?.principal === actor.principal && row.shiftId === actor.shiftId &&
          row.grantId === actor.grantId && row.grantVersion === actor.grantVersion;
      });
      if (active) return tower;
    },
    employeeItemGrant(actor, principal, resource, permission) {
      if (!atPilot(actor) || !current(actor) || !assigned(actor) || actor.resource !== desk.resource ||
        !(actor.role === desk.role || actor.role === 'employee' && actor.principal === principal) ||
        !context.employee || (resource !== tower.resource && resource !== desk.resource)) return;
      return employeeGrant(context, principal, resource, permission);
    },
    matchedItem(actor, itemId, recipient) {
      if (actor.role === 'visitor') return visitorMatchedItem(context.visitor, current)(actor, itemId);
      return atPilot(actor) && current(actor) && actor.role === 'employee' && actor.resource === desk.resource
        && recipient === actor.principal && actor.permissions.includes(claim) && assigned(actor, claim);
    },
    offboardedGrants() { throw new Error('No pilot offboarding feed'); },
  };
}
