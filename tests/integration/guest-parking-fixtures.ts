import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { envelope, operations as op, type Authority, type Output } from '@rmz/contracts';
import { domain as mobility } from '@rmz/contracts/mobility';
import { domain as finance } from '@rmz/contracts/payments-and-finance';
import { withScope } from '../../packages/db-core/src/index.ts';
import { ServiceError } from '../../packages/service-runtime/src/index.ts';
import {
  createPostgresService as createMobility, type Inventory, type ParkingFundingQuery, type Payment,
} from '../../services/mobility/src/index.ts';
import {
  createPostgresService as createFinance, type Source, type Verification,
} from '../../services/payments-and-finance/src/index.ts';
import { call } from './commerce-fixtures.ts';
import { site, tower, type Databases } from './guest-claim-owners.ts';
import { guestJourney, type GuestAccess } from './guest-order-fixtures.ts';
import { parkingAccount as accountId } from './guest-parking-provider.ts';
import { fee } from './parking-fixtures.ts';

type Visit = Awaited<ReturnType<typeof guestJourney>>['members'][number];
type Ticket = Output<'getParkingSession'>;
const lot = { ...site, resource: tower };
const work = 'mobility.worker';
const ownerLookup = 'mobility.resolveOutstandingParking';
const payerLookup = 'mobility.resolveParkingFunding';
const matches = (actor: Authority, access?: GuestAccess) => !!access && isDeepStrictEqual(actor, access.actor);

export async function guestParkingFixture(db: Databases) {
  let clock = Math.floor(Date.now() / 1000) * 1000;
  const now = () => clock;
  const keys = { [mobility.name]: randomBytes(32), [finance.name]: randomBytes(32) };
  const grants: Authority[] = [];
  function issue(role: string, resource: string, permissions: string[]) {
    const actor: Authority = {
      ...site, role, principal: randomUUID(), resource, permissions, grantVersion: 1,
      grantId: randomUUID(), sessionId: randomUUID(), ...(['valet', 'parking'].includes(role) && { shiftId: randomUUID() }),
    };
    grants.push(structuredClone(actor));
    return actor;
  }
  const parking = issue('parking', tower, [
    op.openParkingSession.permission, op.getParkingSession.permission, op.requestParkingExit.permission,
    op.releaseParking.permission, op.getParkingAvailability.permission,
  ]);
  const valet = issue('valet', tower, [op.openParkingSession.permission, op.returnValetVehicle.permission]);
  const worker = issue('mobility-worker', tower, [work]);
  const visits = issue('visitors-and-parcels', tower, [ownerLookup]);
  const financeReader = issue('payments-and-finance', tower, [payerLookup]);
  const processor = issue('payments-worker', site.campus, [
    'payments-and-finance.parkingExit', 'payments-and-finance.pending', 'payments-and-finance.verifyAttempt',
  ]);
  const relay = issue('outbox-publisher', site.campus, ['events.publish']);
  const current = (actor: Authority, access?: GuestAccess) => grants.some(grant => isDeepStrictEqual(grant, actor)) ||
    (!!access && matches(actor, access) && access.grant.sessionExpiresAtMs > now() && Date.parse(access.proof.expiresAt) > now());
  function persistence(domain: keyof typeof keys, access?: GuestAccess) {
    return { pool: db[domain].pool, key: keys[domain], verify: (actor: Authority, permission: string) =>
      current(actor, access) && actor.permissions.includes(permission) };
  }

  let inventory: Inventory;
  const checks = { outstanding: 0, payment: 0 };
  // The synthetic plate reader identifies a vehicle. Only the authenticated S05
  // entitlement supplied at ingress can bind the session to that guest and visit.
  type Observation = { vehicleId: string; passageId: string; direction: 'IN' | 'OUT'; visit: Visit; expiresAt: string };
  function garage(access?: GuestAccess, sighting?: Observation) {
    return createMobility({
      now, inventory: [inventory], current: actor => current(actor, access),
      visitorAccess: actor => matches(actor, access) ? access?.proof : undefined,
      eligible: (where, id) => isDeepStrictEqual(where, lot) && inventory.vehicles.some(v => v.id === id),
      identify: (where, ref) => isDeepStrictEqual(where, lot) && ref.method === 'PLATE' &&
        ref.observationId === sighting?.passageId ? sighting : undefined,
      quote: () => ({ feePaise: fee, benefitPaise: 0 }),
    }, persistence(mobility.name, access));
  }
  const readPayer = (request: ParkingFundingQuery) => garage().run(financeReader, payerLookup, s => s.resolveParkingFunding(request));
  function bind(guest: Visit, ticket: Ticket): ParkingFundingQuery {
    return { ...lot, guestId: guest.holder, visitId: guest.visitId, memberId: guest.memberId,
      entitlementId: guest.entitlementId, resourceId: ticket.id, obligationId: ticket.settlement.obligationId };
  }
  type Evidence = Awaited<ReturnType<typeof readPayer>>;
  function payments(evidence?: Evidence, access?: GuestAccess) {
    const source: Source | undefined = evidence && {
      ...site, sourceType: 'PARKING', sourceId: evidence.resourceId, resourceId: evidence.resourceId,
      obligationId: evidence.obligationId, payerId: evidence.guestId, payerRole: 'visitor', accountId,
      grossPaise: evidence.feePaise, methods: ['UPI'], outstandingOnly: evidence.state === 'REQUESTED',
      visit: { towerId: evidence.resource, memberId: evidence.memberId, visitId: evidence.visitId, entitlementId: evidence.entitlementId },
    };
    return createFinance({
      clock: now,
      source: (area, ref) => area.tenant === site.tenant && area.campus === site.campus &&
        ref.sourceType === 'PARKING' && ref.sourceId === source?.sourceId ? source : undefined,
      checkoutHandle: (area, id, attempt) => area.tenant === site.tenant && area.campus === site.campus &&
        id === source?.obligationId && attempt.method === 'UPI' ? 'synthetic-' + attempt.attemptId : undefined,
      async visitorPayment(actor, request) {
        if (!access || !matches(actor, access) || request.sourceType !== 'PARKING' ||
            access.proof.kind !== 'PARKING_PAYMENT' || access.grant.kind !== 'PARKING_PAYMENT') return;
        const { sourceType: _source, purpose: _purpose, ...query } = request;
        checks.payment++;
        const owner = await readPayer(query);
        return { grant: access.grant, entitlement: access.proof, owner };
      },
    }, persistence(finance.name, access));
  }

  const h = await guestJourney(db, {
    now, services: ['PARKING'], domains: [mobility, finance],
    resolveOutstanding(request) {
      if (request.kind !== 'RETURN' && request.kind !== 'PARKING_PAYMENT') return;
      checks.outstanding++;
      return garage().run(visits, ownerLookup, s => s.resolveOutstandingParking(request));
    },
    authorize({ domain, input }, { proof }) {
      if (domain === mobility.name) return proof.kind === 'VISITOR' ||
        ((proof.kind === 'RETURN' || proof.kind === 'PARKING_PAYMENT') && input.id === proof.resourceId);
      return domain === finance.name && proof.kind === 'PARKING_PAYMENT';
    },
    async dispatch(request, access) {
      if (request.domain === mobility.name) return garage(access).dispatch(request);
      const { proof } = access;
      if (request.domain !== finance.name || proof.kind !== 'PARKING_PAYMENT') throw new ServiceError('FORBIDDEN');
      // Resolve the obligation from the writer's parking record, never from the finance URL.
      const ticket = await call(garage(access), access.actor, 'getParkingSession', { id: proof.resourceId });
      const evidence = await readPayer({ ...lot, guestId: proof.guestId, memberId: proof.memberId, visitId: proof.visitId,
        entitlementId: proof.entitlementId, resourceId: ticket.id, obligationId: ticket.settlement.obligationId });
      return payments(evidence, access).dispatch(request);
    },
  });
  inventory = {
    ...lot, evQuota: 0, evSlots: [],
    bays: h.members.map((_, i) => ({ id: 'bay-' + i, level: 'ground', pool: 'FLEXIBLE', version: 1 })),
    vehicles: h.members.map(({ holder }, i) => ({ id: 'vehicle-' + i, owner: holder, payer: 'VISITOR', version: 1,
      plateHint: '••0' + i, identityHint: 'synthetic-vehicle' })),
  };

  async function observe(guest: Visit, direction: Observation['direction']) {
    const index = h.members.findIndex(m => m.memberId === guest.memberId);
    const visit = await h.active(guest.memberId);
    assert.equal(visit.holder, guest.holder);
    const vehicleId = inventory.vehicles[index].id, bayId = inventory.bays[index].id;
    const proof = { method: 'PLATE', observationId: randomUUID() } as const;
    const service = garage(undefined, { vehicleId, direction, passageId: proof.observationId, visit,
      expiresAt: new Date(now() + 30_000).toISOString() });
    return { vehicleId, bayId, proof, service };
  }
  async function park(guest: Visit, mode: 'VALET' | 'SELF') {
    const { service, ...entry } = await observe(guest, 'IN');
    return call(service, mode === 'SELF' ? parking : valet, 'openParkingSession', { ...entry, mode });
  }
  const ticket = (id: string) => call(garage(), parking, 'getParkingSession', { id });
  const pin = (id: string) => garage().run(worker, work, s => s.claimValetPin(lot, id));
  const returnCar = (request: Ticket, pin: string) => call(garage(), valet, 'returnValetVehicle',
    { id: request.id, expectedVersion: request.version, pin });
  const apply = (payment: Payment) => garage().run(worker, work, s => s.applyFunding(lot, payment));
  const pending = () => payments().run(processor, 'payments-and-finance.pending', s => s.pending(site));
  async function openBill(guest: Visit, vehicle: Ticket) {
    const { service, proof } = await observe(guest, 'OUT');
    const requested = await call(service, parking, 'requestParkingExit', {
      id: vehicle.id, expectedVersion: vehicle.version, proof,
    });
    const binding = bind(guest, requested);
    const evidence = await readPayer(binding);
    assert.equal(evidence.state, 'PENDING');
    assert.equal(evidence.benefitPaise, 0);
    const { resourceId: sourceId, obligationId } = evidence;
    assert.deepEqual((await garage().run(worker, work, s => s.work(lot))).filter(item => item.type === 'visitor-checkout'),
      [{ type: 'visitor-checkout', sourceId, obligationId, cashPaise: evidence.cashPaise }]);
    const owner = issue('mobility', sourceId, [op.createPaymentIntent.permission, op.recordFundingDecision.permission]);
    const intent = await call(payments(evidence), owner, 'createPaymentIntent', { sourceType: 'PARKING', sourceId });
    assert.equal(intent.obligationId, obligationId);
    assert.equal(intent.cashDuePaise, fee);
    return { requested, intent, binding, owner };
  }
  type Bill = Awaited<ReturnType<typeof openBill>>;
  async function release({ requested, intent }: Bill) {
    const { sourceId: id, obligationId } = intent;
    const released = await call(garage(), parking, 'releaseParking', { id, expectedVersion: requested.version,
      reason: 'PENDING_CONFIRMATION' });
    assert.equal(released.state, 'EXIT_AUTHORISED');
    const exits = (await garage().run(worker, work, s => s.work(lot))).filter(item => item.type === 'parking.exit-authorised');
    assert.deepEqual(exits, [{ type: 'parking.exit-authorised', data: { sessionId: id, obligationId, settlement: 'PENDING' } }]);
    const exit = mobility.emits['parking.exit-authorised'].parse(exits[0].data);
    await garage().run(worker, work, s => s.confirmDeparture(lot, exit.sessionId));
    await payments().run(processor, 'payments-and-finance.parkingExit', s => s.parkingExit(site, exit.sessionId, exit.obligationId));
    assert.deepEqual((await pending()).recovery, [{ obligationId, action: 'REQUEST_PAYMENT' }]);
    await apply({ source: 'PARKING', id, obligationId, cashPaise: intent.cashDuePaise, state: 'UNPAID' });
    return ticket(id);
  }
  async function settle({ intent, owner, binding }: Bill, observation: Verification) {
    const verify = () => payments().run(processor, 'payments-and-finance.verifyAttempt', s => s.verifyAttempt(site, observation));
    const confirmed = await verify();
    assert.equal(confirmed.status, 'CONFIRMED');
    assert.deepEqual(await verify(), confirmed);
    assert.equal((await pending()).attempts.length, 0);
    const notice = await withScope(db[finance.name].pool, relay, async state => {
      const rows = await state.query("SELECT envelope FROM outbox_events WHERE event_type='funding.confirmed'");
      assert.equal(rows.rowCount, 1);
      return envelope.parse(rows.rows[0].envelope);
    });
    assert.equal(notice.source, '/services/payments-and-finance');
    const ref = finance.emits['funding.confirmed'].parse(notice.data);
    const { obligationId, sourceId, sourceType } = intent;
    assert.deepEqual(ref, { obligationId, sourceId, sourceType });
    const committed = await call(payments(await readPayer(binding)), owner, 'recordFundingDecision', {
      id: obligationId, expectedVersion: confirmed.version, decisionId: notice.id, decision: 'COMMITTED',
    });
    assert(committed.status === 'COMMITTED' && committed.receiptId);
    const payment = { source: 'PARKING', id: sourceId, obligationId, cashPaise: committed.cashDuePaise,
      state: 'SETTLED', receiptId: committed.receiptId } as const;
    await apply(payment);
    await apply(payment);
    return committed;
  }

  return { ...h, checks, ticket, park, pin, returnCar, openBill, release, settle, readPayer, pending,
    advance() { clock += 1000; } };
}
