import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { ServiceError, type Context } from '@rmz/service-runtime';
import { bindVisit, guestOwns, visitorAccess } from './guest.ts';
import {
  at, businessKey, checkVersion, matches, requireThat,
  type Actions, type Facility, type Parking, type Result, type Store, type Ticket,
} from './model.ts';

function occupancy(site: Facility, now: number): Result<'getParkingAvailability'> {
  const levels = new Map<string, { level: string; fixedFree: number; flexibleFree: number }>();
  let fixedQuota = 0, fixedUsed = 0, flexibleUsed = 0;
  for (const bay of site.bays) {
    const counts = levels.get(bay.level) ?? { level: bay.level, fixedFree: 0, flexibleFree: 0 };
    if (bay.pool === 'FIXED') {
      fixedQuota++;
      if (bay.occupied) fixedUsed++;
      else counts.fixedFree++;
    } else if (bay.occupied) flexibleUsed++;
    else counts.flexibleFree++;
    levels.set(bay.level, counts);
  }
  return { id: site.scope.resource, version: site.version, fixedQuota, flexibleQuota: site.bays.length - fixedQuota,
    fixedUsed, flexibleUsed, asOf: at(now), levels: [...levels.values()] };
}

function canRead(ticket: Parking, { authority: actor }: Context) {
  if (actor.role === 'parking') return true;
  if (actor.role === 'valet') {
    const valet = ticket.valet;
    return !!valet && (matches(actor, valet.duty) || (!!valet.offer && matches(actor, valet.offer.duty)));
  }
  return actor.principal === ticket.vehicle.owner &&
    actor.role === (ticket.view.payer === 'EMPLOYEE' ? 'employee' : 'visitor');
}

function visible(ticket: Parking, ctx: Context) {
  requireThat(canRead(ticket, ctx), 'FORBIDDEN');
  const view = structuredClone(ticket.view);
  if (ctx.authority.role !== 'valet' && view.service.mode === 'VALET') delete view.service.custody.handoverId;
  return view;
}

export function parkingHandlers(store: Store) {
  const { options } = store;
  const recipient = (ctx: Context, id: string) => store.mac('pin-recipient', id,
    ctx.authority.role, ctx.authority.principal, ctx.authority.sessionId).toString('hex');
  const staff = ['parking', 'valet'];
  const admins = ['tenant-admin', 'site-admin'];
  const owners = ['employee', 'visitor'];
  const observe = (site: Facility, proof: Parameters<Actions['identifyParkingVehicle']>[0]['proof'], ctx: Context) => {
    if (proof.method === 'CAMPUS_PASS' && options.identifyPass) {
      return options.identifyPass(site.scope, ctx.authority, proof.validationId);
    }
    if (proof.method !== 'CAMPUS_PASS' && options.identifyReading) {
      return options.identifyReading(site.scope, ctx.authority, proof, site.inventory.vehicles.map(vehicle => vehicle.id));
    }
    return options.identify?.(site.scope, proof);
  };
  // Resolve the business key and mutate the record without yielding in between.
  const resolve = (site: Facility, observed: Awaited<ReturnType<typeof observe>>) => {
    requireThat(observed, 'FORBIDDEN');
    requireThat(Date.parse(observed.expiresAt) > store.now(), 'EXPIRED');
    const passage = businessKey(site.scope.campus, observed.passageId);
    requireThat(!store.passages.has(passage));
    const vehicle = store.active(site, observed.vehicleId);
    const active = [...site.parking.values()].find(p => p.vehicle.id === vehicle.id && p.view.state !== 'EXITED');
    if (observed.linkedId) {
      const previous = site.parking.get(observed.linkedId);
      const request = site.dropoffs.get(observed.linkedId);
      requireThat(observed.direction === 'OUT' ? active?.view.id === observed.linkedId :
        (request?.vehicleId === vehicle.id && request.state === 'REQUESTED') ||
        (previous?.vehicle.id === vehicle.id && previous.view.state === 'EXITED'), 'FORBIDDEN');
    }
    return { vehicle, passage, active, direction: observed.direction, visit: observed.visit };
  };

  function find(ctx: Context, id: string, ...roles: string[]) {
    const site = store.site(ctx, roles, id);
    const ticket = site.parking.get(id);
    requireThat(ticket && canRead(ticket, ctx), 'NOT_FOUND');
    return { site, ticket, view: ticket.view };
  }

  function custody(ctx: Context, id: string, expectedVersion: number) {
    const { site, ticket, view } = find(ctx, id, 'valet');
    const { valet } = ticket;
    requireThat(valet && view.service.mode === 'VALET' && view.state === 'PARKED', 'FORBIDDEN');
    checkVersion(view, expectedVersion);
    return { site, view, valet, status: view.service.custody, ticket };
  }

  function finish(site: Facility, ctx: Context, ticket: Parking) {
    ticket.view.version++;
    site.remember(ctx, ticket.view);
    return visible(ticket, ctx);
  }

  return {
    getParkingAvailability(_, ctx) {
      return occupancy(store.site(ctx, [...staff, ...admins, 'employee']), store.now());
    },
    listParkingBays({ level, cursor }, ctx) {
      const site = store.site(ctx, [...staff, ...admins]);
      const rows = site.bays.filter(b => !level || b.level === level).map(b => {
        const row = { ...b };
        if (!admins.includes(ctx.authority.role)) delete row.fixedVehicleId;
        return row;
      });
      const { items, ...next } = store.page(ctx, rows, cursor);
      return { bays: items, ...next };
    },
    setParkingAllocation({ id, expectedVersion, fixedQuota, flexibleQuota }, ctx) {
      const site = store.site(ctx, admins, id);
      requireThat(id === site.scope.resource, 'FORBIDDEN');
      checkVersion(site, expectedVersion);
      requireThat(fixedQuota + flexibleQuota === site.bays.length);
      const current = occupancy(site, store.now()).fixedQuota;
      const pool = fixedQuota > current ? 'FIXED' : 'FLEXIBLE';
      const available = site.bays.filter(b => !b.occupied && !b.fixedVehicleId && b.pool !== pool);
      const count = Math.abs(fixedQuota - current);
      requireThat(available.length >= count);
      for (const bay of available.slice(0, count)) {
        bay.pool = pool;
        bay.version++;
      }
      site.version++;
      const result = occupancy(site, store.now());
      site.remember(ctx, result);
      return result;
    },
    assignParkingBay({ id, expectedVersion, fixedVehicleId }, ctx) {
      const site = store.site(ctx, admins, id);
      const bay = site.bays.find(b => b.id === id);
      requireThat(bay, 'NOT_FOUND');
      checkVersion(bay, expectedVersion);
      requireThat(!bay.occupied && bay.pool === 'FIXED');
      if (fixedVehicleId) {
        const vehicle = store.active(site, fixedVehicleId);
        requireThat(vehicle.payer === 'EMPLOYEE' &&
          !site.bays.some(b => b !== bay && b.fixedVehicleId === fixedVehicleId));
        bay.fixedVehicleId = fixedVehicleId;
      } else delete bay.fixedVehicleId;
      bay.version++;
      site.version++;
      site.remember(ctx, bay);
      return { id, version: bay.version, fixedVehicleId };
    },
    async identifyParkingVehicle({ proof }, ctx) {
      const site = store.site(ctx, staff);
      const reading = await observe(site, proof, ctx);
      const { active, vehicle } = resolve(store.site(ctx, staff), reading);
      site.remember(ctx, vehicle);
      return { vehicleId: vehicle.id, plateHint: vehicle.plateHint, identityHint: vehicle.identityHint,
        ...(active && { activeSessionId: active.view.id }) };
    },
    requestValetDropoff({ vehicleId }, ctx) {
      const site = store.site(ctx, ['employee']);
      const vehicle = store.active(site, vehicleId);
      requireThat(vehicle.owner === ctx.authority.principal && vehicle.payer === 'EMPLOYEE', 'FORBIDDEN');
      requireThat(!store.activeCars.has(businessKey(ctx.campus, vehicleId)) &&
        ![...site.dropoffs.values()].some(item => item.vehicleId === vehicleId && item.state === 'REQUESTED'));
      const request: Result<'requestValetDropoff'> = {
        id: randomUUID(), vehicleId, requestedAt: at(store.now()), state: 'REQUESTED', version: 1,
      };
      site.dropoffs.set(request.id, request);
      site.remember(ctx, request);
      return structuredClone(request);
    },
    listValetDropoffs({ cursor }, ctx) {
      const site = store.site(ctx, ['employee', 'valet']);
      const rows = [...site.dropoffs.values()].reverse().filter(row =>
        options.eligible?.(site.scope, row.vehicleId) && (ctx.authority.role === 'valet'
          ? row.state === 'REQUESTED'
          : site.inventory.vehicles.some(v => v.id === row.vehicleId && v.owner === ctx.authority.principal)));
      const { items, ...next } = store.page(ctx, rows, cursor);
      return { dropoffs: items, ...next };
    },
    async openParkingSession({ proof, vehicleId, bayId, mode }, ctx) {
      const site = store.site(ctx, [mode === 'VALET' ? 'valet' : 'parking']);
      const reading = await observe(site, proof, ctx);
      const { vehicle, passage, direction, visit } = resolve(store.site(ctx, [mode === 'VALET' ? 'valet' : 'parking']), reading);
      requireThat(direction === 'IN' && vehicle.id === vehicleId, 'FORBIDDEN');
      const bay = site.bays.find(b => b.id === bayId);
      const car = businessKey(ctx.campus, vehicleId);
      requireThat(bay && !bay.occupied && !store.activeCars.has(car));
      const dropoff = [...site.dropoffs.values()].find(item => item.vehicleId === vehicleId && item.state === 'REQUESTED');
      requireThat(!dropoff || mode === 'VALET');
      const assigned = site.bays.find(b => b.fixedVehicleId === vehicleId);
      requireThat(assigned ? assigned === bay : bay.pool === 'FLEXIBLE');
      const id = randomUUID();
      const view: Ticket = {
        id, vehicleId, version: 1, state: 'PARKED', enteredAt: at(store.now()), entryMethod: proof.method,
        payer: vehicle.payer, bayId, level: bay.level, settlement: store.obligation(),
        service: mode === 'VALET' ? { mode, custody: { state: 'PARKED' } } : { mode },
      };
      const ticket: Parking = { view, vehicle, poolAtEntry: bay.pool };
      bindVisit(ticket, site.scope, visit);
      if (mode === 'VALET') {
        requireThat(options.deliverPin, 'UNAVAILABLE');
        const pin = randomInt(1000000).toString().padStart(6, '0');
        ticket.valet = {
          duty: { principal: ctx.authority.principal, shiftId: ctx.authority.shiftId! },
          expires: store.now() + 12 * 3600000, mac: store.mac(id, pin), failures: 0,
        };
        options.deliverPin(site.scope, vehicle.owner, id, pin);
        if (dropoff) {
          dropoff.state = 'ACCEPTED';
          dropoff.sessionId = id;
          dropoff.version++;
        }
      }
      bay.occupied = true;
      bay.version++;
      site.version++;
      site.parking.set(id, ticket);
      store.activeCars.add(car);
      store.passages.add(passage);
      site.remember(ctx, view);
      return visible(ticket, ctx);
    },
    listParkingSessions({ cursor }, ctx) {
      const site = store.site(ctx, [...owners, ...staff]);
      const visit = ctx.authority.role === 'visitor' && visitorAccess(options, ctx.authority, store.now());
      const rows = [...site.parking.values()].filter(t => canRead(t, ctx) &&
        (!visit || guestOwns(t, visit, store.now())) &&
        options.current?.(ctx.authority, 'getParkingSession', t.view.id)).map(t => visible(t, ctx));
      const closed = (t: Ticket) => Number(t.state === 'EXITED' && t.settlement.state === 'SETTLED');
      rows.sort((a, b) => closed(a) - closed(b) || b.enteredAt.localeCompare(a.enteredAt));
      const { items, ...next } = store.page(ctx, rows, cursor);
      return { sessions: items, ...next };
    },
    getParkingSession({ id }, ctx) {
      return visible(find(ctx, id, ...owners, ...staff).ticket, ctx);
    },
    async requestParkingExit({ id, expectedVersion, proof }, ctx) {
      const reading = await observe(find(ctx, id, 'parking').site, proof, ctx);
      const { site, ticket, view } = find(ctx, id, 'parking');
      checkVersion(view, expectedVersion);
      requireThat(view.state === 'PARKED' && !ticket.valet);
      const result = resolve(site, reading);
      requireThat(result.active === ticket && result.direction === 'OUT', 'FORBIDDEN');
      const quote = options.quote?.(site.scope, id, view.service.mode);
      requireThat(quote, 'UNAVAILABLE');
      site.price(view, quote);
      if (ticket.visit && view.payer === 'VISITOR') ticket.paymentOpenedAt = at(store.now());
      view.state = 'EXIT_REQUESTED';
      store.passages.add(result.passage);
      return finish(site, ctx, ticket);
    },
    releaseParking({ id, expectedVersion, reason }, ctx) {
      const { site, ticket, view } = find(ctx, id, 'parking');
      checkVersion(view, expectedVersion);
      requireThat(view.settlement.state === 'PENDING' && !ticket.valet);
      site.authorise(view);
      site.releases.set(id, {
        duty: { principal: ctx.authority.principal, shiftId: ctx.authority.shiftId! }, reason,
      });
      return finish(site, ctx, ticket);
    },
    requestValetReturn({ id, expectedVersion }, ctx) {
      const { site, ticket, view } = find(ctx, id, ...owners);
      checkVersion(view, expectedVersion);
      requireThat(ticket.valet && view.service.mode === 'VALET' && view.service.custody.state === 'PARKED');
      ticket.valet.requestedAt = at(store.now());
      view.service.custody.state = 'REQUESTED';
      if (options.inAppPin?.(site.scope, ticket.vehicle.owner)) {
        ticket.valet.recipient = recipient(ctx, id);
        view.service.custody.requestedAt = ticket.valet.requestedAt;
      }
      return finish(site, ctx, ticket);
    },
    markValetReady({ id, expectedVersion }, ctx) {
      const { site, valet, status, ticket } = custody(ctx, id, expectedVersion);
      requireThat(matches(ctx.authority, valet.duty) && !valet.offer, 'FORBIDDEN');
      requireThat(status.state === 'REQUESTED' && valet.requestedAt && !status.readyAt);
      requireThat(store.now() < valet.expires, 'EXPIRED');
      status.readyAt = at(store.now());
      return finish(site, ctx, ticket);
    },
    getValetPin({ id }, ctx) {
      const { site, ticket, view } = find(ctx, id, ...owners);
      const { valet, vehicle } = ticket;
      requireThat(valet && view.state === 'PARKED' && view.service.mode === 'VALET' &&
        view.service.custody.state === 'REQUESTED' && view.service.custody.readyAt &&
        options.inAppPin?.(site.scope, vehicle.owner) &&
        valet.recipient === recipient(ctx, id), 'FORBIDDEN');
      store.active(site, vehicle.id);
      requireThat(store.now() < valet.expires, 'EXPIRED');
      requireThat(valet.failures < 5, 'RATE_LIMITED');
      const pin = options.readPin?.(vehicle.owner, id);
      requireThat(pin && timingSafeEqual(store.mac(id, pin), valet.mac), 'UNAVAILABLE');
      return { id, pin, expiresAt: at(valet.expires) };
    },
    listValetRequests({ cursor }, ctx) {
      const site = store.site(ctx, ['valet']);
      const rows: Result<'listValetRequests'>['requests'] = [];
      for (const { view, valet } of site.parking.values()) {
        if (!valet || view.service.mode !== 'VALET') continue;
        const { id, bayId, version } = view;
        if (valet.offer && matches(ctx.authority, valet.offer.duty)) {
          rows.push({ id, bayId, version, task: { kind: 'HANDOVER', handoverId: view.service.custody.handoverId! } });
        } else if (!valet.offer && valet.requestedAt && matches(ctx.authority, valet.duty)) {
          rows.push({ id, bayId, version, task: { kind: 'RETRIEVAL', requestedAt: valet.requestedAt } });
        }
      }
      const { items, ...next } = store.page(ctx, rows, cursor);
      return { requests: items, ...next };
    },
    offerValetCustody({ id, expectedVersion, assignmentId }, ctx) {
      const { site, valet, status, ticket } = custody(ctx, id, expectedVersion);
      requireThat(matches(ctx.authority, valet.duty) && !valet.offer, 'FORBIDDEN');
      const duty = options.assignment?.(site.scope, assignmentId);
      requireThat(duty?.shiftId && duty.principal !== valet.duty.principal, 'FORBIDDEN');
      valet.offer = { assignmentId, duty: { ...duty } };
      status.handoverId = randomUUID();
      return finish(site, ctx, ticket);
    },
    acceptValetCustody({ id, expectedVersion, handoverId }, ctx) {
      const { site, valet, status, ticket } = custody(ctx, id, expectedVersion);
      requireThat(valet.offer && status.handoverId === handoverId && matches(ctx.authority, valet.offer.duty), 'FORBIDDEN');
      const current = options.assignment?.(site.scope, valet.offer.assignmentId);
      requireThat(current && matches(ctx.authority, current), 'FORBIDDEN');
      valet.duty = valet.offer.duty;
      delete valet.offer;
      delete status.handoverId;
      return finish(site, ctx, ticket);
    },
    returnValetVehicle({ id, expectedVersion, pin }, ctx) {
      const { site, valet, status, ticket } = custody(ctx, id, expectedVersion);
      requireThat(matches(ctx.authority, valet.duty) && !valet.offer, 'FORBIDDEN');
      // In-app delivery has a separate, explicit ready signal. Existing external
      // delivery integrations continue to use their own pickup confirmation.
      requireThat(status.state === 'REQUESTED' && (!valet.recipient || status.readyAt));
      requireThat(store.now() < valet.expires, 'EXPIRED');
      requireThat(valet.failures < 5, 'RATE_LIMITED');
      if (!timingSafeEqual(store.mac(id, pin), valet.mac)) {
        valet.failures++;
        throw new ServiceError('FORBIDDEN');
      }
      status.state = 'RETURNED';
      delete ticket.valet;
      ticket.view.version++;
      site.remember(ctx, ticket.view);
      return structuredClone(ticket.view);
    },
  } satisfies Partial<Actions>;
}
