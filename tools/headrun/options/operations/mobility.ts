import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { envelope, operations, type Authority, type Output } from '@rmz/contracts';
import { domain as finance } from '@rmz/contracts/payments-and-finance';
import { z } from 'zod';
import { ServiceError } from '../../../../packages/service-runtime/src/index.ts';
import { createPostgresService, meteredCharge, type ActiveVisit, type Inventory } from '../../../../services/mobility/src/index.ts';
import type { Source } from '../../../../services/payments-and-finance/src/index.ts';
import type { CampusOptions, CampusPersistence, FixtureContext } from '../../runtime/types.ts';
import { paymentParkingAccess, visitForParking, visitForParkingEntry } from '../../visits/index.ts';
import { pilotGuestId } from '../../visits/guest-client.ts';
import { assignment, atPilot, employeeGrant, iso, scopedDuty, site } from './site.ts';
import { activeVehicle, guest, hostVehicle, labels, memberVehicleId, memberVehicles, ownsVehicle, parking as facility,
  testVehicles, vehicleOwner, visitVehicle, visitVehicleId } from './vehicles.ts';

type Options = CampusOptions['mobility'];
type Database = CampusPersistence['mobility'];
type Visit = Pick<ActiveVisit, 'tenant' | 'campus' | 'resource' | 'visitId' | 'memberId' | 'entitlementId' | 'holder'>;
type Intent = Output<'getPaymentIntent'>;
type Charge = Omit<Source, 'accountId' | 'methods'> & {
  automatic?: 'FASTAG' | 'TIMEOUT' | 'HOST_BILLING'; reverse?: boolean; expired?: boolean;
};
const contexts = new WeakMap<Options, FixtureContext>();
const published = new WeakMap<Options, Inventory['evSlots']>();

/** Install only in the isolated browser campus, before any S04 writer starts. */
export async function prepareMobility(options: Options) {
  const context = contexts.get(options);
  if (process.env.NODE_ENV !== 'test' || process.env.RMZ_E2E_FIXTURES !== '1' || !context?.testScenarios) return;
  const { installMobilityProviders } = await import('./mobility-providers.ts');
  published.set(options, await installMobilityProviders(options, context));
}
const valets = [
  assignment('valet', facility.resource, 'shift-valet'),
  { ...assignment('valet-b', facility.resource, 'shift-valet-b'), role: 'valet' },
];
const hour = 3_600_000;
const sessionId = z.uuid();
const scopeMatches = (scope: Pick<Authority, 'tenant' | 'campus' | 'resource'>) =>
  atPilot(scope) && scope.resource === facility.resource;

function ensure(ok: unknown): asserts ok {
  if (!ok) throw new ServiceError('FORBIDDEN');
}

// A rolling schedule includes the current window and future bookings. Windows
// are aligned to IST. Both the prepaid price and the metered rate come from this feed.
function schedule(now: number): Inventory['evSlots'] {
  const slots: Inventory['evSlots'] = [];
  const midnight = Math.floor((now + 5.5 * hour) / (24 * hour)) * 24 * hour - 5.5 * hour;
  for (const minutes of [30, 60, 90]) {
    const duration = minutes * 60_000;
    const first = midnight + Math.floor((now - midnight) / duration) * duration;
    const windows = new Set([first, first + duration, first + duration * 2]);
    for (let day = 0; day < 5; day++) {
      for (const time of [9, 12, 15]) {
        const start = midnight + (day * 24 + time) * hour;
        if (start >= first) windows.add(start);
      }
    }
    // Distinct units for each duration. A charger never publishes overlapping
    // reservations, even at the same time on different versions of this feed.
    for (const start of windows) {
      for (const [kind, connector, powerKw, hourly, ratePaisePerKwh] of [
        ['ac', 'Type-2', 7.4, 3000, 1800], ['dc', 'CCS2', 50, 5000, 2500],
      ] as const) {
        const unit = kind + (minutes === 60 ? '' : '-' + minutes);
        slots.push({
          id: 'pilot-' + unit + '-' + start, chargerId: 'charger-' + unit,
          version: 1, tariffId: 'pilot-hour-' + kind, feePaise: hourly * minutes / 60, benefitPaise: 0,
          connector, powerKw, ratePaisePerKwh, startsAt: iso(start), endsAt: iso(start + duration),
        });
      }
    }
  }
  return slots;
}

export function mobility(context: FixtureContext): Options {
  const { current, assigned } = context;
  const visitorAccess = visitForParking(context);
  function linkedVehicle() {
    const visit = context.visitor?.guestId && visitForParkingEntry(context);
    return visit ? visitVehicle(visit, Date.now()) : undefined;
  }
  const options: Options = {
    inventory: [{
      ...facility, evQuota: 6, vehicles: structuredClone(testVehicles), evSlots: schedule(Date.now()),
      bays: labels.map((suffix, i) => ({
        id: 'bay-' + suffix, version: 1, pool: 'FLEXIBLE', level: i < 4 ? 'B1' : 'B2',
      })),
    }],
    supplement(scope) {
      if (!scopeMatches(scope)) return;
      const vehicles = [...testVehicles, ...memberVehicles(context)];
      const vehicle = linkedVehicle();
      if (vehicle) vehicles.push(vehicle);
      return { vehicles, evSlots: published.get(options) ?? schedule(Date.now()) };
    },
    current: (actor, operation) => atPilot(actor) && current(actor) &&
      actor.permissions.includes('mobility.' + operation) && (actor.role === 'visitor'
        ? !!visitorAccess?.(actor) : scopeMatches(actor) && assigned(actor, 'mobility.' + operation)),
    eligible(scope, id) {
      if (!scopeMatches(scope)) return false;
      if (!/^vehicle-guest-m[a-f0-9]{32}$/.test(id)) return activeVehicle(context, id);
      // S04 resolves only registered vehicles. Entry checks the live S05
      // projection below. Exit must match the original open session, even
      // after checkout. The visitor PIN path separately checks guestOwns.
      const actor = context.visitorAuthority?.();
      if (!actor) return !context.remaining && (!context.visitor || linkedVehicle()?.id === id);
      const binding = visitorAccess(actor);
      return !!binding && (binding.kind === 'VISITOR' || binding.kind === 'RETURN') &&
        Date.parse(binding.expiresAt) > Date.now() && visitVehicleId(binding.memberId) === id;
    },
    visitorAccess,
    async identifyPass(scope, actor, validationId) {
      if (!scopeMatches(scope) || !scopeMatches(actor) || actor.role !== 'parking' || !actor.shiftId ||
        !current(actor) || !assigned(actor, operations.validateCampusPass.permission)) return;
      const scan = await context.verifyParkingPass?.(actor, validationId);
      const owner = scan && vehicleOwner(context, scan.holder);
      if (!scan || !owner || owner.resource !== scan.employmentId || !current(actor) ||
        Date.parse(scan.expiresAt) <= Date.now()) return;
      // Only the designated primary test car is linked to the evaluator's pass.
      // Named members have a single employment-specific registered vehicle.
      const vehicleId = owner.principal === 'pilot-employee' ? 'vehicle-a'
        : memberVehicleId(owner.principal, owner.resource);
      if (!activeVehicle(context, vehicleId)) return;
      return { vehicleId, passageId: 'pilot-pass-' + validationId, direction: 'IN', expiresAt: scan.expiresAt };
    },
    identify(scope, proof) {
      if (!scopeMatches(scope) || proof.method === 'CAMPUS_PASS') return;
      // FASTag and plate share one synthetic observation. Additional passages
      // require the exact prior departure, waiting valet request or active exit.
      const observation = /^(entry|exit)-([a-h]|m[a-f0-9]{32}|guest(?:-late|-host|-m[a-f0-9]{32})?)(?:-([a-f0-9-]{36}))?$/.exec(proof.observationId);
      if (!observation) return;
      const [, direction, vehicle, linkedId] = observation;
      if (linkedId && !sessionId.safeParse(linkedId).success) return;
      const vehicleId = 'vehicle-' + vehicle;
      if (vehicle === 'guest-host' && !hostVehicle) return;
      const guestEntry = vehicle.startsWith('guest') && direction === 'entry';
      const visit = guestEntry ? visitForParkingEntry(context) : undefined;
      if (guestEntry && !visit) return;
      if (vehicle.startsWith('guest-m')) {
        if (guestEntry ? linkedVehicle()?.id !== vehicleId : !linkedId) return;
      } else if (guestEntry && context.visitor?.guestId) return;
      return {
        vehicleId, passageId: 'pilot-' + proof.observationId,
        direction: direction === 'entry' ? 'IN' : 'OUT', expiresAt: iso(Date.now() + 60_000),
        ...(visit && { visit }), ...(linkedId && { linkedId }),
      };
    },
    slotAvailable: (scope, id, version) => scopeMatches(scope) && version === 1 && /^pilot-(ac|dc)(?:-30|-90)?-\d{13}$/.test(id),
    walkIn: (scope, slot) => scopeMatches(scope) && Date.parse(slot.endsAt) - Date.now() > 60_000,
    quote(scope, _sessionId, mode) {
      ensure(scopeMatches(scope));
      return { feePaise: mode === 'VALET' ? 8000 : 5000, benefitPaise: 0 };
    },
    control(scope, action, reservation, slot) {
      const payment = reservation.settlement;
      if (!scopeMatches(scope) || !slot.powerKw || slot.id !== reservation.slotId ||
        (reservation.slot && !isDeepStrictEqual(slot, reservation.slot))) return;
      if (reservation.billing === 'METERED' ? payment.state !== 'UNPRICED' || !slot.ratePaisePerKwh :
        payment.state !== 'SETTLED' || slot.feePaise !== payment.feePaise) return;
      const prior = reservation.reading;
      const startWh = 10_000;
      const state = action === 'STOP' ? 'COMPLETED' : action === 'INTERRUPT' ? 'INTERRUPTED' : 'CHARGING';
      // Each pilot sample advances one minute of energy while connected.
      // Interrupted time adds no energy. The invoice follows the reserved terms.
      const sampleWh = reservation.state === 'CHARGING' ? Math.round(slot.powerKw * 1000 / 60) : 0;
      const duration = Date.parse(slot.endsAt) - Date.parse(slot.startsAt);
      const capacity = Math.round(slot.powerKw * 1000 * duration / hour);
      const latestWh = Math.min(startWh + capacity, (prior?.latestWh ?? startWh) + sampleWh);
      return {
        reservationId: reservation.id, slotId: slot.id, tariffId: slot.tariffId, state,
        reading: {
          meterId: 'meter-' + slot.chargerId, providerSessionId: 'pilot-' + reservation.id,
          startWh, latestWh, asOf: iso(Date.now()),
        },
        ...(state === 'COMPLETED' && { invoice: {
          obligationId: payment.obligationId, invoiceId: 'invoice-' + reservation.id,
          ...(payment.state === 'SETTLED' ? { receiptId: payment.receiptId, amountPaise: payment.feePaise } :
            { amountPaise: meteredCharge(slot.ratePaisePerKwh, startWh, latestWh) }),
        } }),
      };
    },
    inAppPin(scope, principal) {
      if (!scopeMatches(scope)) return false;
      if (principal === guest || linkedVehicle()?.owner === principal) return true;
      if (pilotGuestId.safeParse(principal).success) {
        const actor = context.visitorAuthority?.();
        const binding = actor && visitorAccess(actor);
        return binding?.kind === 'RETURN' && binding.guestId === principal && Date.parse(binding.expiresAt) > Date.now();
      }
      return !!employeeGrant(context, principal, facility.resource, operations.getValetPin.permission);
    },
    // There is no passive telemetry. Control above obtains a fresh pilot sample
    // only for an explicit command.
    meter: () => undefined,
    assignment(scope, shiftId) {
      if (!scopeMatches(scope)) return;
      const duty = valets.map(slot => scopedDuty(context, slot)).find(row => row?.shiftId === shiftId);
      if (duty && assigned(duty, operations.acceptValetCustody.permission)) return { principal: duty.principal, shiftId };
    },
    deliverPin() { throw new Error('Pilot PINs require the private PostgreSQL delivery queue'); },
    canRecover: () => false, verifiedMissing: () => false,
  };
  contexts.set(options, context);
  return options;
}

const permission = 'mobility.worker';
function observer(options: Options, db: Database, active: () => boolean) {
  const worker: Authority = {
    ...assignment('mobility-worker', facility.resource), sessionId: randomUUID(), permissions: [permission],
  };
  const service = createPostgresService(options, {
    ...db, verify: (actor, action) => action === permission && isDeepStrictEqual(actor, worker) && active(),
  });
  return { service, worker };
}

// Candidate discovery for the trusted S05 reader only. It must independently
// verify current membership and outstanding rights before issuing any grant.
export async function listVisitParking(visit: Visit, options: Options, db: Database) {
  const { service, worker } = observer(options, db, () => scopeMatches(visit) && pilotGuestId.safeParse(visit.holder).success);
  return service.run(worker, permission, s => s.visitParking(facility, visit));
}

function authorized(options: Options, actor: Authority, type: 'EV' | 'PARKING', id: string) {
  const context = contexts.get(options);
  if (!context || !atPilot(actor) || !context.current(actor)) return false;
  if (actor.role === 'visitor') {
    return type === 'PARKING' && actor.resource === id && pilotGuestId.safeParse(actor.principal).success &&
      actor.permissions.includes(operations.getPaymentIntent.permission) && !!paymentParkingAccess(context, actor, id);
  }
  if (type === 'PARKING' && actor.role === 'parking') {
    return !!actor.shiftId && !!options.current?.(actor, 'requestParkingExit', id);
  }
  return actor.role === 'employee' && !!vehicleOwner(context, actor.principal) &&
    !!options.current?.(actor, type === 'EV' ? 'getEvReservation' : 'getParkingSession', id);
}

export async function mobilitySource(actor: Authority, type: 'EV' | 'PARKING', id: string,
  options: Options, db: Database): Promise<Charge> {
  const active = () => authorized(options, actor, type, id);
  ensure(active());
  function employeeCharge(principal: string, vehicleId?: string) {
    const owner = vehicleOwner(contexts.get(options)!, principal);
    ensure(owner && ownsVehicle(principal, owner.resource, vehicleId));
    return { ...site, payerId: owner.principal, payerRole: 'employee' as const, resourceId: facility.resource,
      sourceType: type, sourceId: id, employmentId: owner.resource };
  }
  if (type === 'EV') {
    const service = createPostgresService(options, {
      ...db, verify: (candidate, action) => action === operations.getEvReservation.permission &&
        isDeepStrictEqual(candidate, actor) && active(),
    });
    const ticket = operations.getEvReservation.output.parse(await service.dispatch({
      ...site, domain: 'mobility', authority: actor, operation: 'getEvReservation', input: { id }, correlationId: randomUUID(),
    }));
    const base = employeeCharge(actor.principal, ticket.vehicleId);
    const { settlement, state, holdExpiresAt } = ticket;
    if (ticket.billing === 'METERED') {
      const { slot, reading } = ticket;
      ensure(slot?.ratePaisePerKwh);
      const source = { ...base, obligationId: settlement.obligationId };
      if (state !== 'COMPLETED') {
        ensure(settlement.state === 'UNPRICED');
        return { ...source, grossPaise: 0, outstandingOnly: true };
      }
      ensure(reading && settlement.state !== 'UNPRICED' && settlement.benefitPaise === 0 &&
        reading.runningPaise === settlement.feePaise && settlement.feePaise === settlement.cashPaise &&
        meteredCharge(slot.ratePaisePerKwh, reading.startWh, reading.latestWh) === settlement.feePaise);
      const { providerSessionId, meterId, startWh, latestWh, asOf } = reading;
      return {
        ...source, grossPaise: settlement.feePaise, outstandingOnly: settlement.state !== 'PENDING',
        evMeter: { providerSessionId, meterId, startWh, latestWh, asOf,
          tariffId: slot.tariffId, ratePaisePerKwh: slot.ratePaisePerKwh },
      };
    }
    ensure(settlement.state !== 'UNPRICED' && settlement.benefitPaise === 0);
    return {
      ...base, obligationId: settlement.obligationId, grossPaise: settlement.feePaise,
      outstandingOnly: state !== 'HELD' || settlement.state !== 'PENDING',
      ...(state === 'HELD' && { expiresAt: holdExpiresAt }),
      reverse: state === 'CANCELLED' || state === 'EXPIRED', expired: state === 'EXPIRED',
    };
  }
  const { service, worker } = observer(options, db, active);
  const { view, visit, owner: principal } = await service.run(worker, permission, s => s.parkingCharge(facility, id));
  const { settlement } = view;
  ensure(settlement.state !== 'UNPRICED' && settlement.benefitPaise === 0);
  const due = settlement.state === 'UNPAID' || settlement.state === 'REQUESTED' ||
    (actor.role === 'parking' && settlement.state === 'PENDING');
  const charge = { obligationId: settlement.obligationId, grossPaise: settlement.feePaise, outstandingOnly: !due };
  if (view.payer === 'HOST') {
    const host = vehicleOwner(contexts.get(options)!, 'pilot-employee');
    ensure(actor.role === 'parking' && hostVehicle && view.vehicleId === hostVehicle.id &&
      principal === guest && visit?.holder === guest && scopeMatches(visit) &&
      host?.resource === 'employment-headrun');
    return { ...site, ...charge, sourceType: type, sourceId: id, resourceId: facility.resource,
      payerId: host.principal, payerRole: 'employee', employmentId: host.resource, automatic: 'HOST_BILLING' };
  }
  if (view.payer === 'VISITOR') {
    ensure(visit && pilotGuestId.safeParse(principal).success && visit.holder === principal && scopeMatches(visit) &&
      (view.vehicleId && view.vehicleId === visitVehicleId(visit.memberId) ||
        principal === guest && (!view.vehicleId || ['vehicle-guest', 'vehicle-guest-late'].includes(view.vehicleId))));
    if (actor.role !== 'parking') {
      const binding = paymentParkingAccess(contexts.get(options)!, actor, id);
      ensure(actor.role === 'visitor' && binding && scopeMatches(binding) && binding.holder === visit.holder &&
        binding.memberId === visit.memberId && binding.visitId === visit.visitId && binding.entitlementId === visit.entitlementId);
    }
    return {
      ...site, ...charge, sourceType: type, sourceId: id, payerId: principal, payerRole: 'visitor', resourceId: id,
      visit: { towerId: 'desk-a', visitId: visit.visitId, memberId: visit.memberId, entitlementId: visit.entitlementId },
    };
  }
  ensure(view.payer === 'EMPLOYEE' && (actor.role === 'parking' ||
    actor.role === 'employee' && actor.principal === principal));
  return { ...employeeCharge(principal, view.vehicleId), ...charge,
    automatic: /^vehicle-[bdfh]$/.test(view.vehicleId ?? '') ? 'TIMEOUT' : 'FASTAG' };
}

async function validatedCharge(actor: Authority, intent: Intent, options: Options, db: Database) {
  const { sourceType, sourceId: id, cashDuePaise: cashPaise, obligationId } = intent;
  ensure(sourceType === 'EV' || sourceType === 'PARKING');
  const charge = await mobilitySource(actor, sourceType, id, options, db);
  ensure(charge.obligationId === obligationId && charge.grossPaise === cashPaise && intent.grossPaise === cashPaise &&
    !intent.discountPaise && !intent.benefitPaise);
  const { service, worker } = observer(options, db, () => authorized(options, actor, sourceType, id));
  return { service, worker, charge, payment: { id, source: sourceType, cashPaise, obligationId } };
}

// S08 supplies its verified intent and persisted CloudEvent. No client callback,
// client-selected rates, raw card data or physical provider calls in this host.
export async function applyMobilityPayment(actor: Authority, intent: Intent, notice: typeof envelope._output,
  options: Options, db: Database) {
  const event = envelope.parse(notice);
  ensure(event.tenantid === facility.tenant && event.campusid === facility.campus &&
    event.source === '/services/payments-and-finance' && event.subject === intent.obligationId &&
    (event.type === 'funding.confirmed' || event.type === 'funding.reversed'));
  const data = finance.emits[event.type].parse(event.data);
  ensure(data.sourceType === intent.sourceType && data.sourceId === intent.sourceId &&
    data.obligationId === intent.obligationId);
  const { service, worker, payment, charge } = await validatedCharge(actor, intent, options, db);
  await service.run(worker, permission, s => {
    if ('extent' in data) {
      ensure(data.extent === 'FULL' && intent.status === 'REVERSED');
      s.applyFunding(facility, { ...payment, state: 'REVERSED' });
      return;
    }
    ensure((intent.status === 'CONFIRMED' || intent.status === 'COMMITTED') && intent.receiptId &&
      (payment.cashPaise === 0 || (intent.latestAttempt?.amountPaise === payment.cashPaise &&
        (charge.automatic === 'HOST_BILLING'
          ? intent.latestAttempt.method === 'HOST_BILLING' && intent.latestAttempt.status === 'BILLED'
          : intent.latestAttempt.status === 'CAPTURED'))));
    s.applyFunding(facility, { ...payment, state: 'SETTLED', receiptId: intent.receiptId });
    // The pilot exit sensor is independent of payment. The service still
    // requires an authorised exit and no remaining physical custody.
    if (payment.source === 'PARKING') s.confirmDeparture(facility, payment.id);
  });
}

export async function applyMobilityUnpaid(actor: Authority, intent: Intent, options: Options, db: Database) {
  ensure(actor.role === 'parking' && intent.sourceType === 'PARKING' && intent.status === 'OPEN');
  const { service, worker, payment, charge } = await validatedCharge(actor, intent, options, db);
  const attempt = intent.latestAttempt;
  ensure(charge.payerRole === 'visitor' ? !attempt :
    charge.automatic === 'TIMEOUT' && attempt?.method === 'FASTAG' && attempt.status === 'FAILED' &&
    attempt.amountPaise === payment.cashPaise);
  await service.run(worker, permission, s => {
    const { view } = s.parkingCharge(facility, payment.id);
    // The lane chooses the simulation at entry. A delayed FASTag response
    // stays pending until a parking operator records a release. Only then
    // can S08 request a payment that survives visitor checkout.
    const delayed = view.vehicleId === 'vehicle-guest-late' || (charge.payerRole === 'visitor' && charge.visit &&
      view.entryMethod === 'FASTAG' && view.vehicleId === visitVehicleId(charge.visit.memberId));
    if (delayed && view.state === 'EXIT_REQUESTED') return;
    if (charge.payerRole === 'employee') ensure(view.state === 'EXIT_AUTHORISED' || view.state === 'EXITED');
    s.applyFunding(facility, { ...payment, state: 'UNPAID' });
    if (view.state === 'EXIT_AUTHORISED') s.confirmDeparture(facility, payment.id);
  });
}
