import type { Authority } from '@rmz/contracts/core';
import { requireThat, type Packet, type Value } from './adapter.ts';

type Destinations = Value<'maps', 'destinations'>;
type Leg = Extract<Value<'maps', 'route'>, { state: 'FOUND' }>['legs'][number];
export type MapFixture = Destinations & {
  policies: { policyRef: string; role: 'employee' | 'visitor'; locations: string[] }[];
  edges: { edgeId: string; from: string; to: string; open: boolean; stepFree: boolean }[];
};

export function mapStore(site: MapFixture) {
  const nodes = new Map(site.locations.map(({ locationId, floorId, buildingId }) =>
    [locationId, { locationId, floorId, buildingId }]));
  requireThat(nodes.size === site.locations.length && site.edges.every(edge =>
    nodes.has(edge.from) && nodes.has(edge.to)), 'INVALID_INPUT');

  return (packet: Packet, actor: Authority) => {
    if (packet.action !== 'maps.destinations' && packet.action !== 'maps.route') return;
    requireThat(site.mapVersion === packet.input.mapVersion, 'VERSION_CONFLICT');
    const policy = site.policies.find(p => p.policyRef === packet.input.policyRef && p.role === actor.role);
    requireThat(policy, 'FORBIDDEN');
    const allowed = new Set(policy.locations);
    if (packet.action === 'maps.destinations') {
      return { mapVersion: site.mapVersion, locations: site.locations.filter(item => allowed.has(item.locationId)) };
    }
    const { fromLocationId: start, toLocationId: end, stepFree } = packet.input;
    const unavailable = { state: 'NO_ROUTE' };
    if (!allowed.has(start) || !allowed.has(end) || start === end) return unavailable;
    const queue = [start];
    const parents = new Map<string, Leg>();
    for (const current of queue) {
      if (current === end) {
        const legs: Leg[] = [];
        for (let loc = end; loc !== start;) {
          const leg = parents.get(loc)!;
          legs.push(leg);
          loc = leg.from.locationId;
        }
        return { state: 'FOUND', mapVersion: site.mapVersion, legs: legs.reverse() };
      }
      for (const { from, to, open, edgeId, stepFree: accessible } of site.edges) {
        if (from !== current || !open || (stepFree && !accessible) || to === start ||
          !allowed.has(to) || parents.has(to)) continue;
        parents.set(to, { edgeId, from: nodes.get(from)!, to: nodes.get(to)! });
        queue.push(to);
      }
    }
    return unavailable;
  };
}
