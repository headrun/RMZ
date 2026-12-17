import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority } from '@rmz/contracts';
import { createCampusSimulator, type Binding, type Fixture } from '../../../../packages/connectors/campus/src/index.ts';
import { ServiceError } from '../../../../packages/service-runtime/src/index.ts';
import type { Inventory } from '../../../../services/mobility/src/index.ts';
import type { CampusOptions, FixtureContext } from '../../runtime/types.ts';
import { assignment, atPilot, iso } from './site.ts';
import { parking as facility } from './vehicles.ts';

type Options = CampusOptions['mobility'];
type Parking = Extract<Fixture, { provider: 'parking' }>['parking'];
type Ev = Extract<Fixture, { provider: 'ev' }>['ev'];
const route = (accountId: string): Binding => ({
  accountId, tenantId: facility.tenant, campusId: facility.campus, interfaceVersion: 'v1', environment: 'SIMULATION',
});
const lanes = route('headrun-parking');
const chargers = route('headrun-charging');
const scoped = (scope: Pick<Authority, 'tenant' | 'campus' | 'resource'>) =>
  atPilot(scope) && scope.resource === facility.resource;

function requireFeed(ok: unknown): asserts ok {
  if (!ok) throw new ServiceError('UNAVAILABLE');
}

function parkingFeed(bays: Inventory['bays'], asOf: string, readings: Parking['readings']): Parking {
  const fixedQuota = bays.filter(bay => bay.pool === 'FIXED').length;
  return {
    poolId: facility.resource, fixed: [], validations: [], readings, handovers: [], returns: [], bills: [],
    inventory: { asOf, version: 1, fixedUsed: 0, flexibleUsed: 0, fixedQuota, flexibleQuota: bays.length - fixedQuota,
      bays: bays.map(({ id, level, pool, version }) => ({ bayId: id, levelId: level, pool, version, free: true })) },
  };
}

// The parking provider owns the synthetic sensor directory. Build the complete
// directory from S04's registered identifiers, never from the submitted read.
// Plate and tag see the same physical passage. A linked repeat still requires
// the service's own pending drop-off or previously completed parking session.
function sensorDirectory(registered: readonly string[], expiresAt: string): Parking['readings'] {
  const readings: Parking['readings'] = [];
  for (const vehicleId of registered) {
    if (!vehicleId.startsWith('vehicle-')) continue;
    for (const action of ['entry', 'exit']) {
      const readRef = action + '-' + vehicleId.slice('vehicle-'.length);
      for (const method of ['PLATE', 'FASTAG'] as const) {
        readings.push({ laneId: facility.resource, readRef, method, expiresAt,
          result: { result: 'MATCH', observationId: 'sensor-' + readRef, vehicleId } });
      }
    }
  }
  return readings;
}

function laneReader(context: FixtureContext, identify: NonNullable<Options['identify']>,
  bays: Inventory['bays']): NonNullable<Options['identifyReading']> {
  return async (scope, actor, proof, registered) => {
    const permitted = (user: Authority) => scoped(user) && !!user.shiftId &&
      (user.role === 'parking' || user.role === 'valet') && context.current(user) &&
      user.permissions.includes(operations.identifyParkingVehicle.permission) &&
      context.assigned(user, operations.identifyParkingVehicle.permission);
    if (!scoped(scope) || !permitted(actor)) return;
    // Resolve guest eligibility, direction and any linked passage separately
    // from the provider match. Neither check can substitute for the other.
    const candidate = identify(scope, proof);
    if (!candidate) return;
    const link = candidate.linkedId ? '-' + candidate.linkedId : '';
    const readRef = link ? proof.observationId.slice(0, -link.length) : proof.observationId;
    const input = { laneId: scope.resource, method: proof.method, readRef };
    const readings = sensorDirectory(registered, candidate.expiresAt);
    const provider = createCampusSimulator({
      now: Date.now,
      fixtures: [{ binding: lanes, provider: 'parking', parking: parkingFeed(bays, iso(Date.now()), readings) }],
      authorize: (user, packet) => permitted(user) && isDeepStrictEqual(user, actor) &&
        packet.action === 'parking.identify' && isDeepStrictEqual(packet.binding, lanes) &&
        isDeepStrictEqual(packet.input, input),
    });
    const reply = await provider.parking.identify({ binding: lanes, authority: actor, correlationId: randomUUID() }, input);
    if (!reply.ok || reply.value.result !== 'MATCH' || reply.value.vehicleId !== candidate.vehicleId) return;
    return { ...candidate, vehicleId: reply.value.vehicleId, passageId: reply.value.observationId + link };
  };
}

export async function installMobilityProviders(options: Options, context: FixtureContext) {
  const inventory = options.inventory?.[0];
  requireFeed(process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1' && context.testScenarios &&
    inventory && scoped(inventory) && options.inventory?.length === 1 && inventory.evSlots.length && options.identify);
  // Import the provider's published schedule, including intervals that become
  // walk-ins. Its booking feed closes each slot at its start. Use the snapshot
  // from publication, before the first interval. S04 alone issues live claims.
  const records = new Map(inventory.evSlots.map(slot => ['campus-' + slot.id, slot]));
  const slots: Ev['slots'] = [...records].map(([slotId, slot]) => ({
    slotId, chargerId: slot.chargerId, startsAt: slot.startsAt, endsAt: slot.endsAt, version: slot.version,
    tariffId: slot.tariffId, amountPaise: slot.feePaise, available: true,
  }));
  const publication = Math.min(...slots.map(slot => Date.parse(slot.startsAt))) - 60_000;
  const window = { from: iso(publication), until: iso(Math.max(...slots.map(slot => Date.parse(slot.endsAt)))) };
  const reader: Authority = { ...assignment('mobility-worker', facility.resource), sessionId: randomUUID(),
    permissions: ['parking.inventory', 'ev.availability'] };
  const provider = createCampusSimulator({
    now: () => publication,
    fixtures: [
      { binding: lanes, provider: 'parking', parking: parkingFeed(inventory.bays, window.from, []) },
      { binding: chargers, provider: 'ev', ev: { slots, holdMs: 300_000, settlements: [] } },
    ],
    authorize: (user, packet) => isDeepStrictEqual(reader, user) && reader.permissions.includes(packet.action) &&
      ((packet.action === 'parking.inventory' && isDeepStrictEqual(packet.binding, lanes) &&
        packet.input.poolId === facility.resource) || (packet.action === 'ev.availability' &&
        isDeepStrictEqual(packet.binding, chargers) && isDeepStrictEqual(packet.input, window))),
  });
  const [lot, offers] = await Promise.all([
    provider.parking.inventory({ binding: lanes, authority: reader, correlationId: randomUUID() }, { poolId: facility.resource }),
    provider.ev.availability({ binding: chargers, authority: reader, correlationId: randomUUID() }, window),
  ]);
  requireFeed(lot.ok && offers.ok && lot.value.asOf === window.from && offers.value.asOf === window.from &&
    lot.value.fixedQuota + lot.value.flexibleQuota === lot.value.bays.length && lot.value.bays.every(bay => bay.free));
  const feed = offers.value.slots.filter(slot => slot.available).map(slot => {
    const publicationSlot = records.get(slot.slotId);
    requireFeed(publicationSlot && slot.chargerId === publicationSlot.chargerId && slot.tariffId === publicationSlot.tariffId &&
      slot.startsAt === publicationSlot.startsAt && slot.endsAt === publicationSlot.endsAt);
    return { ...publicationSlot, id: slot.slotId, version: slot.version, feePaise: slot.amountPaise };
  });
  requireFeed(feed.length > 0);
  const available = new Map(feed.map(slot => [slot.id, slot.version]));
  inventory.bays = lot.value.bays.map(({ bayId, levelId, pool, version }) => ({ id: bayId, level: levelId, pool, version }));
  inventory.evSlots = feed;
  options.slotAvailable = (scope, id, version) => scoped(scope) && available.get(id) === version;
  options.identifyReading = laneReader(context, options.identify, inventory.bays);
  return feed;
}
