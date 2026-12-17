import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { version } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/mobility';
import type { Records } from '@rmz/db-core';
import type { DurableContext, GatewayCall } from '@rmz/service-runtime';
import { claims, reconcileClaims, unavailableSlots } from './claims.ts';
import { proofReader, visitorAccess } from './guest.ts';
import {
  at, businessKey, key, requireThat, Store, type Ev, type Facility, type Inventory, type Options,
  type Parking, type Scope, type Work,
} from './model.ts';

type Row<T> = T extends Map<string, infer R> ? R : never;
type StoredSession = Omit<Parking, 'vehicle'> & { vehicleId: string };
type StoredEv = Omit<Ev, 'vehicle' | 'slot'> & { vehicleId: string };
type Catalog = {
  version: number; evQuota: number; vehicles: number; slots: number; bays: number;
  sessions: number; reservations: number; passages: number; dropoffs?: number;
};
type Delivery = { state: 'PENDING' | 'IN_APP'; sealed: string } | { state: 'CLAIMED' };
type Context = Pick<GatewayCall, 'operationId' | 'correlationId'>;

function replace<T>(target: Map<string, T>, values: Iterable<[string, T]>) {
  target.clear();
  for (const [id, value] of values) target.set(id, value);
}

function facilityRecords(state: Records, resource: string) {
  const suffix = createHash('sha256').update(resource).digest('hex').slice(0, 32);
  const map = <T>(name: string) => state.map<string, T>('mobility_' + name + '_' + suffix);
  return { suffix, map, bays: map<Inventory['bays'][number]>('bays'), parking: map<StoredSession>('parking') };
}

export function parkingHistory(state: Records) {
  requireThat(state.service === 'mobility' && state.actor.role === 'mobility-worker' &&
    state.actor.permissions.includes('mobility.worker'), 'FORBIDDEN');
  const { resource } = state.actor;
  const { parking, bays } = facilityRecords(state, resource);
  const catalog = state.map<string, Catalog>('mobilityFacilities').get(resource);
  requireThat((catalog?.sessions ?? 0) === parking.size && (catalog?.bays ?? 0) === bays.size, 'UNAVAILABLE');
  return { parking, bays };
}

// Each map entry occupies its own encrypted row. The collection suffix separates
// facilities sharing the same tenant and campus. Never persist dependency objects.
export function loadFacility(options: Options, state: DurableContext) {
  const { actor } = state;
  const { tenant, campus } = actor;
  const now = options.now ?? Date.now;
  const visitor = actor.role === 'visitor' ? structuredClone(visitorAccess(options, actor, now())) : undefined;
  const resource = visitor?.resource ?? actor.resource;
  if (visitor) state.beforeCommit(async () => {
    requireThat(isDeepStrictEqual(visitorAccess(options, actor, now()), visitor), 'FORBIDDEN');
  });
  const scope = { tenant, campus, resource };
  const { suffix, map, bays, parking } = facilityRecords(state, resource);
  const facilities = state.map<string, Catalog>('mobilityFacilities');
  const catalog = facilities.get(resource);
  const vehicles = map<Inventory['vehicles'][number]>('vehicles');
  const slots = map<Inventory['evSlots'][number]>('slots');
  const dropoffs = map<Row<Facility['dropoffs']>>('dropoffs');
  const reservations = map<StoredEv>('ev');
  const operations = map<Row<Facility['operations']>>('operations');
  const work = map<Work>('work');
  const releases = map<Row<Facility['releases']>>('releases');
  const passages = state.set<string>('mobility_passages_' + suffix);
  const deliveries = map<Delivery>('pin');
  const pending = new Map<string, Delivery>(deliveries);

  let inventory: Inventory;
  if (catalog) {
    requireThat(bays.size === catalog.bays && slots.size === catalog.slots &&
      vehicles.size === catalog.vehicles && parking.size === catalog.sessions &&
      dropoffs.size === (catalog.dropoffs ?? 0) &&
      reservations.size === catalog.reservations && passages.size === catalog.passages, 'UNAVAILABLE');
    inventory = { ...scope, bays: [...bays.values()], vehicles: [...vehicles.values()],
      evSlots: [...slots.values()], evQuota: catalog.evQuota };
  } else {
    requireThat(!visitor && !proofReader(actor, state.permission ?? ''), 'FORBIDDEN');
    requireThat(![bays, vehicles, slots, parking, dropoffs, reservations, operations, work, releases, passages, deliveries]
      .some(collection => collection.size), 'UNAVAILABLE');
    const seeds = options.inventory?.filter(seed => key(seed) === key(scope));
    requireThat(seeds?.length === 1, 'FORBIDDEN');
    inventory = structuredClone(seeds[0]);
  }

  // Rolling schedules may add new canonical intervals. Never change price or
  // identity on an existing reservation, even if the provider changes its feed.
  const supplement = options.supplement?.(scope);
  if (supplement) {
    const booked = new Set([...reservations.values()].map(row => row.view.slotId));
    inventory.evSlots = inventory.evSlots.filter(slot => booked.has(slot.id) || Date.parse(slot.endsAt) > now());
    // Add the new payment option to never-booked legacy inventory only when
    // every existing term (including the prepaid rate and version) agrees.
    const feed = new Map(supplement.evSlots.map(slot => [slot.id, slot]));
    inventory.evSlots = inventory.evSlots.map(slot => {
      const offer = feed.get(slot.id);
      const rate = offer?.ratePaisePerKwh;
      if (!booked.has(slot.id) && slot.ratePaisePerKwh === undefined && rate && Number.isSafeInteger(rate) &&
        rate > 0 && isDeepStrictEqual(offer, { ...slot, ratePaisePerKwh: rate })) return { ...slot, ratePaisePerKwh: rate };
      return slot;
    });
    const known = new Set(inventory.evSlots.map(slot => slot.id));
    inventory.evSlots.push(...supplement.evSlots.filter(slot => !known.has(slot.id)));
    const registered = new Set(inventory.vehicles.map(vehicle => vehicle.id));
    inventory.vehicles.push(...supplement.vehicles.filter(vehicle => !registered.has(vehicle.id)));
  }

  const blocked = new Set<string>();
  const pinPurpose = (id: string) => 'valet-' + id;
  const local: Options = {
    ...options, inventory: [inventory],
    ...(visitor && { visitorAccess: () => visitor }),
    slotAvailable: (site, id, revision) => !blocked.has(id) && options.slotAvailable?.(site, id, revision) === true,
    deliverPin: (site, owner, id, pin) => {
      // A provider may only obtain this once the claim and challenge have committed.
      pending.set(id, {
        state: options.inAppPin?.(site, owner) ? 'IN_APP' : 'PENDING',
        sealed: state.seal(pinPurpose(id), { owner, pin }),
      });
    },
    readPin: (owner, id) => {
      const item = pending.get(id);
      if (item?.state !== 'IN_APP') return;
      const payload = state.open<{ owner: string; pin: string }>(pinPurpose(id), item.sealed);
      if (payload.owner === owner) return payload.pin;
    },
  };
  const store = new Store(local, state.secret('mobility-v1'));
  const site = store.facility(scope);
  const cars = new Map(site.inventory.vehicles.map(car => [car.id, car]));
  const schedule = new Map(site.inventory.evSlots.map(slot => [slot.id, slot]));
  const levels = new Map(site.bays.map(bay => [bay.id, bay]));
  site.version = catalog?.version ?? 1;

  for (const [id, row] of parking) {
    const { view, vehicleId, valet, visit, paymentOpenedAt, poolAtEntry } = structuredClone(row);
    const vehicle = cars.get(vehicleId);
    const bay = levels.get(view.bayId);
    requireThat(vehicle && bay && id === view.id && view.payer === vehicle.payer &&
      domain.operations.getParkingSession.output.safeParse(view).success, 'UNAVAILABLE');
    const inCustody = view.service.mode === 'VALET' && view.service.custody.state !== 'RETURNED';
    requireThat(inCustody === !!valet, 'UNAVAILABLE');
    if (valet) {
      valet.mac = Buffer.from(valet.mac);
      requireThat(valet.mac.length === 32 && Number.isSafeInteger(valet.failures) && valet.failures >= 0, 'UNAVAILABLE');
    }
    if (view.state !== 'EXITED') {
      const active = businessKey(campus, vehicle.id);
      requireThat(!bay.occupied && !store.activeCars.has(active), 'UNAVAILABLE');
      bay.occupied = true;
      store.activeCars.add(active);
    }
    site.parking.set(id, { view, vehicle, valet, visit, paymentOpenedAt,
      poolAtEntry: poolAtEntry ?? (view.state !== 'EXITED' ? bay.pool : undefined) });
  }
  for (const [id, row] of reservations) {
    const { vehicleId, ...data } = structuredClone(row);
    const vehicle = cars.get(vehicleId);
    const slot = schedule.get(data.view.slotId);
    requireThat(vehicle && slot && id === data.view.id && (!data.view.slot || isDeepStrictEqual(data.view.slot, slot)) &&
      domain.operations.getEvReservation.output.safeParse(data.view).success, 'UNAVAILABLE');
    const record = { ...data, slot, vehicle };
    site.ev.set(id, record);
    if (!['CANCELLED', 'EXPIRED'].includes(data.view.state)) {
      const claim = businessKey(campus, slot.id);
      requireThat(!store.claims.has(claim), 'UNAVAILABLE');
      store.claims.set(claim, record);
    }
    if (record.view.reading) store.providerSessions.set(businessKey(campus, record.view.reading.providerSessionId), id);
  }
  for (const passage of passages) store.passages.add(passage);
  for (const [id, row] of dropoffs) {
    requireThat(row.id === id && cars.has(row.vehicleId) &&
      domain.operations.requestValetDropoff.output.safeParse(row).success, 'UNAVAILABLE');
    if (row.state === 'ACCEPTED') {
      const ticket = row.sessionId && site.parking.get(row.sessionId);
      requireThat(ticket && ticket.vehicle.id === row.vehicleId && ticket.view.service.mode === 'VALET', 'UNAVAILABLE');
    }
    site.dropoffs.set(id, structuredClone(row));
  }
  replace(site.operations, structuredClone(operations));
  replace(site.work, structuredClone(work));
  replace(site.releases, structuredClone(releases));
  const previous = claims(store, site);

  async function prepareAvailability() {
    // Local expiry is evaluated in listEvSlots. Only probe keys that are not
    // already owned by the facility, including those held by other tenants.
    const ids = [...schedule.keys()].filter(id => !store.claims.has(businessKey(campus, id)));
    for (const id of await unavailableSlots(state.client, ids)) blocked.add(id);
  }

  function verifiedWorker(requested: Scope) {
    requireThat(state.permission === 'mobility.worker' && state.actor.role === 'mobility-worker' && key(requested) === key(scope) &&
      state.actor.permissions.includes('mobility.worker'), 'FORBIDDEN');
  }

  function claimPin(requested: Scope, sessionId: string) {
    verifiedWorker(requested);
    const item = pending.get(sessionId);
    const valet = site.parking.get(sessionId)?.valet;
    requireThat(valet && item, 'NOT_FOUND');
    requireThat(store.now() < valet.expires, 'EXPIRED');
    requireThat(item.state === 'PENDING', 'UNKNOWN_OUTCOME');
    const payload = state.open<{ owner: string; pin: string }>(pinPurpose(sessionId), item.sealed);
    pending.set(sessionId, { state: 'CLAIMED' });
    return { deliveryId: sessionId, ...payload };
  }

  async function save(call?: Context) {
    // Private worker callbacks do not pass through the public response parser.
    // Check their projections before storing an unusable receipt or meter state.
    for (const { view } of site.parking.values()) domain.operations.getParkingSession.output.parse(view);
    for (const { view } of site.ev.values()) domain.operations.getEvReservation.output.parse(view);
    await reconcileClaims(state.client, previous, claims(store, site));
    for (const [id, item] of site.work) {
      if (item.type !== 'parking.exit-authorised' || work.has(id)) continue;
      const record = site.parking.get(id)!;
      state.publish({
        specversion: '1.0', id: randomUUID(), source: '/services/mobility', type: item.type,
        subject: id, tenantid: tenant, campusid: campus, schemaversion: version,
        datacontenttype: 'application/json', time: at(store.now()), entityversion: record.view.version,
        correlationid: call?.correlationId ?? item.data.obligationId,
        causationid: call?.operationId ?? item.data.obligationId, data: item.data,
      }, id);
    }
    if (!catalog || supplement) {
      replace(vehicles, cars);
      replace(slots, schedule);
    }
    facilities.set(resource, { version: site.version, evQuota: site.inventory.evQuota,
      bays: site.bays.length, vehicles: cars.size, slots: schedule.size,
      sessions: site.parking.size, reservations: site.ev.size, passages: store.passages.size,
      dropoffs: site.dropoffs.size });
    for (const row of site.bays) {
      const { id, pool, level, fixedVehicleId, version } = row;
      bays.set(id, { id, pool, level, version, ...(fixedVehicleId && { fixedVehicleId }) });
    }
    for (const [id, { view, vehicle, valet, visit, paymentOpenedAt, poolAtEntry }] of site.parking) {
      parking.set(id, { view, vehicleId: vehicle.id, ...(poolAtEntry && { poolAtEntry }), ...(valet && { valet }),
        ...(visit && { visit }), ...(paymentOpenedAt && { paymentOpenedAt }) });
      if (!valet || valet.expires <= store.now()) pending.delete(id);
    }
    for (const [id, { vehicle, view, invoiceId }] of site.ev) {
      reservations.set(id, { vehicleId: vehicle.id, view, ...(invoiceId && { invoiceId }) });
    }
    for (const item of store.passages) passages.add(item);
    replace(operations, site.operations);
    replace(dropoffs, site.dropoffs);
    replace(work, site.work);
    replace(releases, site.releases);
    replace(deliveries, pending);
  }

  return { store, site, local, save, initialized: !!catalog, prepareAvailability, verifiedWorker, claimPin,
    queuedPins: () => [...pending].filter(([, item]) => item.state === 'PENDING').map(([id]) => id) };
}
