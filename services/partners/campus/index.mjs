// Local provider interfaces for PRD integrations 2, 3, 9 and 10.
// All identifiers and operation names below are internal simulation contracts.
import { isDeepStrictEqual } from 'node:util';
import { createBilling } from './billing.mjs';

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function id(value) {
  check(typeof value === 'string' && value.length > 0 && value.trim() === value, 'Invalid identifier');
  return value;
}

function index(rows, key) {
  const result = new Map();
  for (const row of rows) {
    const k = key(row);
    check(!result.has(k), 'Duplicate configuration');
    result.set(k, row);
  }
  return result;
}

function replaySafe(checkScope, apply) {
  const seen = new Map();
  return (event) => {
    checkScope(event);
    const key = id(event.eventId);
    if (seen.has(key)) {
      check(isDeepStrictEqual(seen.get(key), event), 'Event ID conflict');
      return 'duplicate';
    }
    check(Number.isSafeInteger(event.sequence) && event.sequence > 0, 'Invalid sequence');
    const copy = structuredClone(event);
    apply(copy);
    seen.set(key, copy);
    return 'applied';
  };
}

function createAccess(checkScope) {
  const passes = new Map();
  const status = (passId) => passes.get(id(passId))?.status ?? 'unknown';

  return {
    status,
    issue({ passId, kind }) {
      check(['employee', 'visitor', 'cab', 'delivery'].includes(kind), 'Unknown pass kind');
      const prior = passes.get(id(passId));
      check(!prior || (prior.status === 'active' && prior.kind === kind), 'Pass ID conflict');
      if (!prior) passes.set(passId, { kind, status: 'active', entries: new Map() });
      return status(passId);
    },
    revoke(passId) {
      // Preserve a tombstone even if offboarding arrived before issuance.
      const pass = passes.get(id(passId)) ?? { entries: new Map() };
      pass.status = 'revoked';
      passes.set(passId, pass);
      return pass.status;
    },
    // These are observations. A delayed report cannot issue or reactivate a pass.
    syncEntry: replaySafe(checkScope, (event) => {
      const pass = passes.get(id(event.passId));
      check(pass?.kind, 'Unknown pass');
      check(['rotating_qr', 'nfc', 'apple_wallet', 'google_wallet'].includes(event.format), 'Unknown format');
      check(['gate', 'turnstile'].includes(event.checkpoint), 'Unknown checkpoint');
      check(!pass.entries.has(event.sequence), 'Entry sequence conflict');
      const { campusId, tenantId, passId, eventId, sequence, format, checkpoint } = event;
      pass.entries.set(sequence, { campusId, tenantId, passId, eventId, sequence, format, checkpoint,
        review: pass.status === 'revoked' });
    }),
    entries(passId) {
      const entries = passes.get(id(passId))?.entries;
      return entries ? structuredClone([...entries.values()].sort((a, b) => a.sequence - b.sequence)) : [];
    },
  };
}

function createParking({ bays, access, checkScope, billing }) {
  const sessions = new Map();
  const occupied = new Set();
  const methods = ['fastag', 'plate', 'pass'];
  function validateMethod(event) {
    check(methods.includes(event.method), 'Unknown parking method');
    if (event.method === 'pass') check(access.status(event.passId) === 'active', 'Inactive pass');
  }

  function sync(event) {
    const { sessionId, type, sequence } = event;
    const previous = sessions.get(id(sessionId));
    check(sequence === (previous?.sequence ?? 0) + 1, 'Unexpected parking sequence');
    const next = { ...previous, sessionId, sequence, state: type };
    switch (type) {
      case 'entered':
      case 'dropped':
        check(!previous, 'Session already started');
        if (type === 'entered') {
          validateMethod(event);
          next.entryMethod = event.method;
          if (event.method === 'pass') next.passId = event.passId;
        }
        next.mode = type === 'entered' ? 'self' : 'valet';
        next.vehicleId = id(event.vehicleId);
        break;
      case 'parked': {
        check(['entered', 'dropped'].includes(previous?.state), 'Unexpected parking state');
        const bay = bays.get(id(event.bayId));
        check(bay && !occupied.has(bay.bayId), 'Bay unavailable');
        check(bay.kind === 'flexible' || bay.vehicleId === previous.vehicleId, 'Fixed bay mismatch');
        next.bayId = bay.bayId;
        occupied.add(bay.bayId);
        break;
      }
      case 'return_requested':
        check(previous?.mode === 'valet' && previous.state === 'parked', 'Unexpected valet request');
        break;
      case 'returned':
      case 'exited':
        if (type === 'returned') {
          check(previous?.state === 'return_requested' && event.pinVerified === true, 'Unverified return');
        } else {
          check(previous?.mode === 'self' && ['entered', 'parked'].includes(previous.state), 'Unexpected exit');
          validateMethod(event);
          if (previous.passId && event.method === 'pass') check(previous.passId === event.passId, 'Pass mismatch');
          next.exitMethod = event.method;
        }
        check(['employee', 'visitor', 'host'].includes(event.payer), 'Unknown payer');
        billing.open(sessionId, event.amountPaise, event.payer);
        occupied.delete(previous.bayId);
        break;
      default:
        throw new Error('Unknown parking event');
    }
    sessions.set(sessionId, next);
  }

  return {
    sync: replaySafe(checkScope, sync),
    bays: () => [...bays.values()].map(({ bayId, kind }) => ({ bayId, kind, available: !occupied.has(bayId) })),
    session: (sessionId) => structuredClone(sessions.get(id(sessionId)) ?? null),
    bill: billing.get,
    bindOrder: billing.bindOrder,
    reconcile: billing.reconcile,
  };
}

function createEV({ slots, claimed, billing }) {
  const reservations = new Map();
  const available = (slot) => slot.available && !claimed.has(slot.slotId);
  const reservation = (reservationId) => structuredClone(reservations.get(id(reservationId)) ?? null);

  return {
    availability: () => [...slots.values()].map((slot) => ({
      slotId: slot.slotId, chargerId: slot.chargerId, amountPaise: slot.amountPaise, available: available(slot),
    })),
    reserve({ slotId, reservationId }) {
      const prior = reservation(reservationId);
      if (prior) {
        check(prior.slotId === slotId, 'Reservation ID conflict');
        return prior;
      }
      const slot = slots.get(id(slotId));
      check(slot && available(slot), 'Slot unavailable');
      // Synchronous claim in this simulation. The real operator must arbitrate contention.
      billing.open(reservationId, slot.amountPaise, 'employee');
      claimed.add(slotId);
      reservations.set(reservationId, { reservationId, slotId, chargerId: slot.chargerId, state: 'reserved' });
      return reservation(reservationId);
    },
    reservation,
    bill: billing.get,
    bindOrder: billing.bindOrder,
    reconcile: billing.reconcile,
  };
}

function createGraph(places = [], links = []) {
  const nodes = index(places, (place) => id(place.destinationId));
  const edges = new Map();
  for (const place of nodes.values()) {
    id(place.buildingId);
    id(place.floorId);
    if (place.tenantId !== undefined) id(place.tenantId);
    check(typeof place.visitors === 'boolean', 'Missing visitor policy');
    edges.set(place.destinationId, []);
  }
  for (const [from, to] of links) {
    check(nodes.has(from) && nodes.has(to), 'Unknown route endpoint');
    edges.get(from).push(to);
  }
  return { nodes, edges };
}

function createMaps({ nodes, edges }, tenantId) {
  function visibleTo(actor) {
    check(['employee', 'visitor'].includes(actor), 'Unknown audience');
    return (place) => place && (!place.tenantId || place.tenantId === tenantId) &&
      (actor === 'employee' || place.visitors);
  }
  return {
    destinations(actor) {
      return structuredClone([...nodes.values()].filter(visibleTo(actor)));
    },
    route({ actor, from, to }) {
      const visible = visibleTo(actor);
      if (!visible(nodes.get(id(from))) || !visible(nodes.get(id(to)))) return null;
      const parents = new Map([[from, null]]);
      const queue = [from];
      for (const current of queue) {
        if (current === to) {
          const path = [];
          for (let p = to; p !== null; p = parents.get(p)) path.push(nodes.get(p));
          return structuredClone(path.reverse());
        }
        for (const next of edges.get(current)) {
          if (parents.has(next) || !visible(nodes.get(next))) continue;
          parents.set(next, current);
          queue.push(next);
        }
      }
      return null;
    },
  };
}

/** Bind trusted simulation context once. Each scope shares only campus-level resources. */
export function createCampusSimulator({ campuses = [] } = {}) {
  const sites = index(structuredClone(campuses), (site) => id(site.campusId));
  const paymentOwners = new Map();
  const scopes = new Map();
  for (const site of sites.values()) {
    site.bays = index(site.bays ?? [], (bay) => {
      id(bay.tenantId);
      check(['fixed', 'flexible'].includes(bay.kind), 'Unknown bay type');
      if (bay.kind === 'fixed') id(bay.vehicleId);
      return id(bay.bayId);
    });
    site.slots = index(site.slots ?? [], (slot) => {
      id(slot.chargerId);
      check(typeof slot.available === 'boolean', 'Missing slot availability');
      check(Number.isSafeInteger(slot.amountPaise) && slot.amountPaise >= 0, 'Invalid slot price');
      return id(slot.slotId);
    });
    site.claimed = new Set();
    site.graph = createGraph(site.places, site.links);
  }

  function scope({ campusId, tenantId }) {
    const key = JSON.stringify([id(campusId), id(tenantId)]);
    if (scopes.has(key)) return scopes.get(key);
    const site = sites.get(campusId);
    check(site, 'Unknown campus');
    function checkScope(record) {
      check(record.campusId === campusId && record.tenantId === tenantId, 'Scope mismatch');
    }
    const billing = (service) => createBilling({ campusId, tenantId, service, checkScope, paymentOwners });
    const bays = new Map([...site.bays].filter(([, bay]) => bay.tenantId === tenantId));
    const access = createAccess(checkScope);
    const providers = {
      access,
      parking: createParking({ bays, access, checkScope, billing: billing('parking') }),
      ev: createEV({ slots: site.slots, claimed: site.claimed, billing: billing('ev') }),
      maps: createMaps(site.graph, tenantId),
    };
    scopes.set(key, providers);
    return providers;
  }
  return { scope };
}
