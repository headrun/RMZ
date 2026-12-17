import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import type { Binding } from '../../../../packages/connectors/campus/src/index.ts';
import type { ApprovedMap } from '../../../../services/workplace-services/src/index.ts';
import type { TestScenarios } from '../../runtime/types.ts';
import { assignment, site } from './site.ts';

// S11 consumes a synchronous, approved snapshot. Resolve both directions
// before opening the fixture stack and never share a snapshot between stacks.
const snapshots = new WeakMap<TestScenarios, readonly ApprovedMap[]>();

async function publicWalkway(role: 'employee' | 'visitor', resource: 'tower-a' | 'desk-a'): Promise<ApprovedMap> {
  const { createCampusSimulator } = await import('../../../../packages/connectors/campus/src/index.ts');
  const { protocols } = await import('../../../../specs/integrations/campus/contract.ts');
  const binding: Binding = { tenantId: site.tenant, campusId: site.campus, accountId: 'walkway-' + resource,
    environment: 'SIMULATION', interfaceVersion: 'fixture-1' };
  const authority = { ...assignment(role, resource), sessionId: 'fixture-walkway-' + role,
    permissions: ['workplace-services.listWayfindingLocations', 'workplace-services.getIndoorRoute'] };
  const context = { authority, binding, correlationId: 'walkway-' + role };
  // The invitation's initial directions are pinned to the same pilot map.
  const audience = { mapVersion: 1, policyRef: 'public-' + role };
  const places = [
    ['room-a', resource, '2', 'Meeting room A'],
    ['atrium-a', resource, 'ground', 'Tower A east entrance'],
    ['link-b', 'building-b', 'ground', 'Building B atrium'],
    ['bridge-b', 'building-b', '2', 'Building B skybridge'],
  ];
  const approved = places.map(([locationId, buildingId, floorId]) => ({
    locationId, buildingId, floorId, kind: locationId === 'room-a' ? 'ROOM' as const : 'LANDMARK' as const,
  }));
  const directions = [
    ['atrium-a', 'link-b', 'Enter the public atrium in Building B.'],
    ['link-b', 'atrium-a', 'Return to the Tower A east entrance.'],
    ['link-b', 'bridge-b', 'Take the atrium lift to floor 2.'],
    ['bridge-b', 'link-b', 'Take the atrium lift to the ground floor.'],
    ['bridge-b', 'room-a', 'Cross the skybridge to Tower A and turn left.'],
    ['room-a', 'bridge-b', 'Take the skybridge to Building B.'],
  ];
  const edges = directions.map(([from, to]) => ({ from, to, edgeId: from + '-' + to, open: true, stepFree: true }));
  const { maps } = createCampusSimulator({
    now: Date.now,
    fixtures: [{ provider: 'maps', binding, maps: {
      mapVersion: audience.mapVersion,
      locations: [...approved, { locationId: 'staff-b', buildingId: 'building-b', floorId: '2', kind: 'ROOM' }],
      policies: [{ role, policyRef: audience.policyRef, locations: approved.map(node => node.locationId) }],
      // This shorter, open path must still be excluded by the audience policy.
      edges: [...edges,
        { from: 'atrium-a', to: 'staff-b', edgeId: 'staff-in', open: true, stepFree: true },
        { from: 'staff-b', to: 'room-a', edgeId: 'staff-out', open: true, stepFree: true }],
    } }],
    authorize(actor, request, output) {
      if (!isDeepStrictEqual(actor, authority) || !isDeepStrictEqual(request.binding, binding) ||
        (request.action !== 'maps.destinations' && request.action !== 'maps.route') ||
        request.input.policyRef !== audience.policyRef || request.input.mapVersion !== audience.mapVersion) return false;
      if (!output) return true;
      if (request.action === 'maps.destinations') {
        return isDeepStrictEqual(protocols.maps.destinations.output.parse(output).locations, approved);
      }
      const route = protocols.maps.route.output.parse(output);
      return route.state === 'NO_ROUTE' || route.legs.every(leg => edges.some(edge =>
        edge.edgeId === leg.edgeId && edge.from === leg.from.locationId && edge.to === leg.to.locationId));
    },
  });
  const catalogue = await maps.destinations(context, audience);
  assert(catalogue.ok);
  const route = (fromLocationId: string, toLocationId: string) =>
    maps.route(context, { ...audience, stepFree: true, fromLocationId, toLocationId });
  const blocked = await route('atrium-a', 'staff-b');
  assert(blocked.ok && blocked.value.state === 'NO_ROUTE');
  const paths = await Promise.all([route('atrium-a', 'room-a'), route('room-a', 'atrium-a')]);
  return {
    ...site, resource, version: catalogue.value.mapVersion,
    locations: catalogue.value.locations.map(({ locationId: id, ...node }) => ({
      ...node, id, label: places.find(([key]) => key === id)![3],
    })),
    edges: paths.flatMap(path => {
      assert(path.ok && path.value.state === 'FOUND');
      return path.value.legs.map(({ from, to, edgeId }) => {
        const index = edges.findIndex(edge => edge.edgeId === edgeId);
        return { fromLocationId: from.locationId, toLocationId: to.locationId,
          instruction: directions[index][2], stepFree: edges[index].stepFree, open: edges[index].open };
      });
    }),
  };
}

export async function seedWayfinding(scenarios: TestScenarios) {
  assert(process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1');
  snapshots.set(scenarios, await Promise.all([publicWalkway('employee', 'tower-a'), publicWalkway('visitor', 'desk-a')]));
}

export function walkway(scenarios: TestScenarios, resource: string) {
  return snapshots.get(scenarios)?.find(graph => graph.resource === resource);
}
