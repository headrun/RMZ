import type { Authority } from '@rmz/contracts/core';
import type { domain } from '@rmz/contracts/workplace-services';
import { ServiceError } from '@rmz/service-runtime';

type Operations = typeof domain.operations;
export type Result<K extends keyof Operations> = ReturnType<Operations[K]['output']['parse']>;
export type Place = Result<'listWayfindingLocations'>['locations'][number];

export interface Boundary {
  tenant: string;
  campus: string;
  resource: string;
}

interface Edge {
  fromLocationId: string;
  toLocationId: string;
  instruction: string;
  stepFree: boolean;
  open: boolean;
}

export interface ApprovedMap extends Boundary {
  version: number;
  locations: readonly Place[];
  edges: readonly Edge[];
}

export function sameArea(actor: Authority, target: Boundary): boolean {
  return actor.tenant === target.tenant && actor.campus === target.campus && actor.resource === target.resource;
}

export function findRoute(map: ApprovedMap, input: ReturnType<Operations['getIndoorRoute']['input']['parse']>) {
  const { fromLocationId: start, toLocationId: end, mapVersion, stepFree } = input;
  if (map.version !== mapVersion) throw new ServiceError('VERSION_CONFLICT');
  if (start === end) throw new ServiceError('INVALID_INPUT');
  const nodes = new Map(map.locations.map(location => [location.id, location]));
  if (!nodes.has(start) || !nodes.has(end)) throw new ServiceError('NOT_FOUND');
  if (nodes.size !== map.locations.length) throw new ServiceError('UNAVAILABLE');

  // Use only approved, directed edges. A missing floor or inaccessible link
  // must never become a straight line between the two requested landmarks.
  const neighbours = new Map<string, Edge[]>();
  for (const edge of map.edges) {
    if (edge.open !== true || (stepFree && edge.stepFree !== true)) continue;
    if (!nodes.has(edge.fromLocationId) || !nodes.has(edge.toLocationId)) continue;
    const edges = neighbours.get(edge.fromLocationId) ?? [];
    edges.push(edge);
    neighbours.set(edge.fromLocationId, edges);
  }
  const queue = [start];
  const previous = new Map<string, Edge>();
  for (let i = 0; i < queue.length && !previous.has(end); i++) {
    for (const edge of neighbours.get(queue[i]) ?? []) {
      if (edge.toLocationId === start || previous.has(edge.toLocationId)) continue;
      previous.set(edge.toLocationId, edge);
      queue.push(edge.toLocationId);
    }
  }
  if (!previous.has(end)) throw new ServiceError('UNAVAILABLE');
  const destination = nodes.get(end)!;
  const steps = [{ location: destination, instruction: 'You have arrived.' }];
  for (let at = end; at !== start;) {
    const edge = previous.get(at)!;
    at = edge.fromLocationId;
    steps.push({ location: nodes.get(at)!, instruction: edge.instruction });
  }
  return { mapVersion, steps: steps.reverse() };
}
