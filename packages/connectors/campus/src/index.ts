import type { Authority } from '@rmz/contracts/core';
import { protocols } from '../../../../specs/integrations/campus/contract.ts';
import {
  connect, digest, Rejection, requireThat, routeKey, type Authorize, type Binding, type Campus, type Packet, type Value,
} from './adapter.ts';
import { accessStore, type ReaderFixture } from './access.ts';
import { parkingStore, type ParkingFixture } from './parking.ts';
import { evStore, type CampusCapacity, type EvFixture } from './ev.ts';
import { mapStore, type MapFixture } from './maps.ts';

export { createCampusAdapter } from './adapter.ts';
export type { Authorize, Binding, Campus, Installation, LiveOptions, Packet } from './adapter.ts';
export type { Ports, Provider } from '../../../../specs/integrations/campus/contract.ts';

export type Fixture = { binding: Binding } & (
  | { provider: 'access'; readers: ReaderFixture[] }
  | { provider: 'parking'; parking: ParkingFixture }
  | { provider: 'ev'; ev: EvFixture }
  | { provider: 'maps'; maps: MapFixture }
);
export interface SimulatorOptions {
  fixtures: Fixture[];
  authorize: Authorize;
  now: () => number;
  // Fault injection is per instance, with no externally accessible controls.
  fault?: (packet: Packet) => 'BEFORE_RECEIPT' | 'AFTER_COMMIT' | undefined;
  waitForReply?: (packet: Packet) => Promise<void>;
}
type Handler = (packet: Packet, actor: Authority, clock: number) => unknown;

function makeStore(seed: Fixture, slots: CampusCapacity): Handler {
  switch (seed.provider) {
    case 'access': return accessStore(seed.readers);
    case 'parking':
      protocols.parking.inventory.output.parse(seed.parking.inventory);
      return parkingStore(seed.parking);
    case 'maps':
      protocols.maps.destinations.output.shape.locations.parse(seed.maps.locations);
      return mapStore(seed.maps);
    case 'ev':
      protocols.ev.availability.output.shape.slots.parse(seed.ev.slots);
      return evStore(seed.ev, slots);
  }
}

// Synthetic state is instance-local. Only the capacity for an EV slot is shared
// across tenants. Failures after a commit deliberately lose the response only.
export function createCampusSimulator(options: SimulatorOptions): Campus {
  requireThat(process.env.NODE_ENV !== 'production' && typeof options.authorize === 'function' &&
    typeof options.now === 'function', 'FORBIDDEN');
  const stores = new Map<string, Handler>();
  const sites = new Map<string, CampusCapacity>();
  const events = new Map<string, { fingerprint: string; result: unknown }>();
  const outcomes = new Map<string, { resource: string; result: Value<'parking', 'lookup'> }>();
  // Clone independently: reusing a seed object must never join two campus stores.
  const fixtures = options.fixtures.map(seed => structuredClone(seed));
  for (const seed of fixtures) {
    const { binding, provider } = seed;
    const capacity = sites.get(binding.campusId) ?? new Map();
    sites.set(binding.campusId, capacity);
    stores.set(provider + routeKey(binding), makeStore(seed, capacity));
  }
  return connect({ bindings: fixtures, authorize: options.authorize, verifyCallback: () => true }, true,
    async (packet, actor) => {
      const now = options.now();
      requireThat(Number.isFinite(now), 'UNAVAILABLE');
      const fault = options.fault?.(structuredClone(packet));
      if (fault === 'BEFORE_RECEIPT') throw new Error('Simulated interruption');
      const provider = packet.action.split('.')[0];
      const route = provider + routeKey(packet.binding);
      if ('operationId' in packet.input) {
        const row = outcomes.get(route + packet.input.operationId);
        requireThat(!row || row.resource === actor.resource, 'FORBIDDEN');
        return row?.result ?? { status: 'NOT_RECEIVED' };
      }
      const event = 'eventId' in packet.input ? packet.input : undefined;
      if (event) {
        requireThat(Date.parse(event.occurredAt) <= now, 'INVALID_INPUT');
        const prior = events.get(route + event.eventId);
        if (prior) {
          requireThat(prior.fingerprint === digest([packet.action, event]), 'IDEMPOTENCY_CONFLICT');
          // A scan is rechecked against revocation and expiry even on an exact replay.
          if (packet.action !== 'access.scan') {
            return { eventId: event.eventId, result: prior.result === 'REVIEW' ? 'REVIEW' : 'DUPLICATE' };
          }
        }
      }
      let response: unknown;
      try {
        response = stores.get(route)!(packet, actor, now);
      } catch (error) {
        if (packet.operationId && error instanceof Rejection) outcomes.set(route + packet.operationId,
          { resource: actor.resource, result: { status: 'REJECTED' } });
        throw error;
      }
      const output = protocols[provider as keyof typeof protocols];
      const schema = Object.entries(output).find(([key]) => packet.action === provider + '.' + key)![1];
      const value = schema.output.parse(response);
      if (event) events.set(route + event.eventId, {
        fingerprint: digest([packet.action, event]), result: 'result' in value ? value.result : undefined,
      });
      if (packet.operationId && 'version' in value) {
        const resourceId = 'credentialId' in value ? value.credentialId :
          'sessionId' in value ? value.sessionId : 'reservationId' in value ? value.reservationId : undefined;
        requireThat(resourceId, 'INTERNAL');
        outcomes.set(route + packet.operationId, {
          resource: actor.resource, result: { status: 'COMMITTED', resourceId, version: value.version },
        });
      }
      if (fault === 'AFTER_COMMIT') throw new Error('Simulated response loss');
      await options.waitForReply?.(structuredClone(packet));
      return value;
    });
}
