import { id, revision, type Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/workplace-services';
import { ServiceError, type DurableContext } from '@rmz/service-runtime';
import { resourceMap } from './persistence.ts';
import { sameArea, type ApprovedMap, type Boundary, type Place } from './routing.ts';

export interface Destination extends Boundary {
  employeeId: string;
  destinationId: string;
  label: string;
  active: boolean;
}

type Edge = ApprovedMap['edges'][number];
const placeSchema = domain.operations.listWayfindingLocations.output.shape.locations.element;
const instruction = domain.operations.getIndoorRoute.output.shape.steps.element.shape.instruction;
const deskSchema = domain.operations.listDeliveryDestinations.output.shape.destinations.element;

// Optional private imports of approved, already audience-filtered snapshots.
// A configured live reader always takes precedence, even when unavailable.
export function catalogue(state: DurableContext) {
  const versions = resourceMap<number>(state, 'CatalogueVersions');
  const places = resourceMap<Place>(state, 'Places');
  const edges = resourceMap<Edge>(state, 'Edges');
  const destinations = resourceMap<Destination>(state, 'Desks');
  function checkVersion(kind: string, expected: number) {
    if ((versions.get(kind) ?? 0) !== expected) throw new ServiceError('VERSION_CONFLICT');
  }
  return {
    currentMap({ tenant, campus, resource }: Authority): ApprovedMap | undefined {
      const version = versions.get('map');
      if (!version) return undefined;
      return { tenant, campus, resource, version, locations: [...places.values()], edges: [...edges.values()] };
    },
    desks() {
      return versions.has('desks') ? [...destinations.values()] : undefined;
    },
    publishMap(actor: Authority, graph: ApprovedMap) {
      if (!sameArea(actor, graph)) throw new ServiceError('FORBIDDEN');
      if (!revision.safeParse(graph.version).success) throw new ServiceError('INVALID_INPUT');
      checkVersion('map', graph.version - 1);
      const nodes = new Map<string, Place>();
      const links = new Map<string, Edge>();
      for (const raw of graph.locations) {
        const value = placeSchema.safeParse(raw);
        if (!value.success || nodes.has(value.data.id)) throw new ServiceError('INVALID_INPUT');
        nodes.set(value.data.id, value.data);
      }
      for (const edge of graph.edges) {
        const { fromLocationId, toLocationId, stepFree, open } = edge;
        const key = JSON.stringify([fromLocationId, toLocationId]);
        if (!nodes.has(fromLocationId) || !nodes.has(toLocationId) || fromLocationId === toLocationId
          || links.has(key) || typeof stepFree !== 'boolean' || typeof open !== 'boolean'
          || !instruction.safeParse(edge.instruction).success) throw new ServiceError('INVALID_INPUT');
        links.set(key, { fromLocationId, toLocationId, stepFree, open, instruction: edge.instruction });
      }
      places.clear();
      edges.clear();
      for (const [key, value] of nodes) places.set(key, value);
      for (const [key, value] of links) edges.set(key, value);
      versions.set('map', graph.version);
      return graph.version;
    },
    publishDesks(actor: Authority, rows: readonly Destination[], expectedVersion: number) {
      if (!revision.safeParse(expectedVersion + 1).success) throw new ServiceError('INVALID_INPUT');
      checkVersion('desks', expectedVersion);
      const next = new Map<string, Destination>();
      for (const row of rows) {
        if (!sameArea(actor, row)) throw new ServiceError('FORBIDDEN');
        const { tenant, campus, resource, employeeId, label, destinationId, active } = row;
        if (!id.safeParse(employeeId).success || next.has(destinationId) || typeof active !== 'boolean'
          || !deskSchema.safeParse({ destinationId, label }).success) throw new ServiceError('INVALID_INPUT');
        next.set(destinationId, { tenant, campus, resource, employeeId, label, destinationId, active });
      }
      destinations.clear();
      for (const [key, value] of next) destinations.set(key, value);
      versions.set('desks', expectedVersion + 1);
      return expectedVersion + 1;
    },
  };
}
