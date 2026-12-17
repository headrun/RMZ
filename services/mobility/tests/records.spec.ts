import { randomUUID } from 'node:crypto';
import type { PoolClient } from '@rmz/db-core';
import type { Context, DurableContext } from '@rmz/service-runtime';
import { describe, expect, it } from 'vitest';
import { type Inventory, type Options } from '../src/index.ts';
import { evHandlers, expire } from '../src/ev.ts';
import { guestProofs } from '../src/guest.ts';
import { parkingHandlers } from '../src/parking.ts';
import { loadFacility } from '../src/records.ts';

const scope = { tenant: 'tenant', campus: 'north', resource: 'basement' };
const inventory: Inventory = {
  ...scope, evQuota: 1,
  bays: [{ id: 'b1', pool: 'FLEXIBLE', version: 1, level: 'lower' }],
  vehicles: [{ id: 'v1', version: 1, payer: 'EMPLOYEE', owner: 'employee', identityHint: 'badge', plateHint: 'xx' }],
  evSlots: [{ id: 's1', version: 1, tariffId: 'tariff', chargerId: 'power', startsAt: '2027-03-01T07:00:00Z',
    endsAt: '2027-03-01T08:00:00Z', benefitPaise: 0, feePaise: 1200 }],
};

function context(role: string, operation: string): Context {
  return { ...scope, domain: 'mobility', operation, operationId: randomUUID(), correlationId: 'trace',
    authority: { ...scope, principal: role, role, shiftId: 'shift', grantId: 'grant', sessionId: 'session',
      grantVersion: 1, permissions: ['mobility.worker'] } };
}

// In-memory transaction records exercise the domain projection independently of
// pg. The private cluster suite exercises the actual codec, SQL, locks and RLS.
function fixture() {
  const rows = new Map<string, Map<unknown, unknown> | Set<unknown>>();
  const secrets = new Map<string, unknown>();
  const events: unknown[] = [];
  const statements: string[] = [];
  const config = { conflict: false, now: Date.parse('2027-03-01T06:50:00Z') };
  const client = { async query(sql: string, params?: string[]) {
    statements.push(sql);
    const requested = params ? JSON.parse(params[0]) as { claim_id: string }[] : [];
    return { rows: config.conflict ? [] : requested, rowCount: requested.length };
  } } as unknown as PoolClient;
  const state: DurableContext = {
    client, actor: context('mobility-worker', 'worker').authority, service: 'mobility', permission: 'mobility.worker',
    map<K,V>(name: string) {
      if (!rows.has(name)) rows.set(name, new Map());
      return rows.get(name) as Map<K,V>;
    },
    set<K>(name: string) {
      if (!rows.has(name)) rows.set(name, new Set());
      return rows.get(name) as Set<K>;
    },
    list() { throw new Error('Unexpected list'); },
    open<T>(purpose: string, encoded: string) { return secrets.get(purpose + encoded) as T; },
    seal(purpose: string, value: unknown) {
      const sealed = randomUUID();
      secrets.set(purpose + sealed, value);
      return sealed;
    },
    secret() { return Buffer.alloc(32, 29); },
    publish(event) { events.push(event); },
    beforeCommit() { throw new Error('Unexpected projection'); },
    afterCommit() { throw new Error('Unexpected external effect'); },
  };
  const options: Options = {
    inventory: [inventory, { ...inventory, tenant: 'other' }], current: () => true, eligible: () => true,
    now: () => config.now, slotAvailable: () => true,
    identify(_, proof) {
      const id = proof.method === 'CAMPUS_PASS' ? proof.validationId : proof.observationId;
      return { direction: id === 'in' ? 'IN' : 'OUT', vehicleId: 'v1', expiresAt: '2027-03-01T08:00:00Z', passageId: id };
    },
    quote: () => ({ feePaise: 5000, benefitPaise: 0 }),
  };
  function read() { return loadFacility({ ...options, inventory: [] }, state); }
  return { state, options, read, config, events, statements, rows };
}

const drop = { proof: { method: 'PLATE' as const, observationId: 'in' }, vehicleId: 'v1', bayId: 'b1', mode: 'VALET' as const };

describe('Mobility encrypted records and claim projection', () => {
  it('separates in-app delivery, session scope, consent, custody and handback', async () => {
    const { state, options, read, config } = fixture();
    options.inAppPin = () => true;
    options.supplement = () => ({ vehicles: inventory.vehicles, evSlots: inventory.evSlots });
    const customer = (op: string) => context('employee', op);
    const desk = (op: string) => context('valet', op);
    const first = loadFacility(options, state);
    const action = parkingHandlers(first.store);
    const consent = { vehicleId: drop.vehicleId, termsAccepted: true as const };
    const waiting = action.requestValetDropoff(consent, customer('requestValetDropoff'));
    expect(() => action.requestValetDropoff(consent, customer('requestValetDropoff'))).toThrow('CONFLICT');
    expect(action.listValetDropoffs({}, desk('listValetDropoffs')).dropoffs).toEqual([waiting]);
    const { id } = await action.openParkingSession(drop, desk('openParkingSession'));
    expect(action.listValetDropoffs({}, desk('listValetDropoffs')).dropoffs).toEqual([]);
    expect(action.listValetDropoffs({}, customer('listValetDropoffs')).dropoffs[0]).toMatchObject({
      state: 'ACCEPTED', sessionId: id,
    });
    const owner = customer('getValetPin');
    expect(() => action.getValetPin({ id }, owner)).toThrow('FORBIDDEN');
    action.requestValetReturn({ id, expectedVersion: 1 }, customer('requestValetReturn'));
    expect(() => action.getValetPin({ id }, owner)).toThrow('FORBIDDEN');
    action.markValetReady({ id, expectedVersion: 2 }, desk('markValetReady'));
    await first.save();
    const restored = read();
    expect(restored.queuedPins()).toEqual([]);
    const again = parkingHandlers(restored.store);
    expect(() => again.getValetPin({ id }, desk('getValetPin'))).toThrow('FORBIDDEN');
    expect(() => again.getValetPin({ id }, { ...owner, authority: { ...owner.authority, sessionId: 'changed' } }))
      .toThrow('FORBIDDEN');
    const { pin, expiresAt } = again.getValetPin({ id }, owner);
    expect(pin).toMatch(/^\d{6}$/);
    const before = config.now;
    config.now = Date.parse(expiresAt);
    expect(() => again.getValetPin({ id }, owner)).toThrow('EXPIRED');
    config.now = before;
    again.returnValetVehicle({ id, expectedVersion: 3, pin }, desk('returnValetVehicle'));
    await restored.save();
    expect(() => parkingHandlers(read().store).getValetPin({ id }, owner)).toThrow('FORBIDDEN');
  });

  it('requires the exact authenticated proof permission and rejects unlinked legacy ownership', async () => {
    const { state, options, read, config } = fixture();
    const visit = { ...scope, kind: 'VISITOR' as const, holder: 'guest', memberId: 'member', visitId: 'visit',
      entitlementId: 'entitlement', version: 1, startsAt: '2027-03-01T06:00:00Z', expiresAt: '2027-03-01T08:00:00Z' };
    const seed = structuredClone(inventory);
    seed.vehicles[0].payer = 'VISITOR';
    seed.vehicles[0].owner = visit.holder;
    options.visitorAccess = () => visit;
    const identify = options.identify!;
    const first = loadFacility({ ...options, inventory: [seed],
      identify: (site, input) => ({ ...identify(site, input)!, visit }) }, state);
    const actions = parkingHandlers(first.store);
    const { id } = await actions.openParkingSession({ ...drop, mode: 'SELF' }, context('parking', 'openParkingSession'));
    await actions.requestParkingExit({ id, expectedVersion: 1, proof: { method: 'FASTAG', observationId: 'out' } },
      context('parking', 'requestParkingExit'));
    const query = { ...scope, id: visit.visitId, guestId: visit.holder, memberId: visit.memberId, resourceId: id,
      entitlementId: visit.entitlementId, checkedOutAt: new Date(config.now).toISOString(), kind: 'PARKING_PAYMENT' as const };
    const permission = 'mobility.resolveOutstandingParking';
    const reader = { ...context('visitors-and-parcels', 'proof').authority, shiftId: undefined, permissions: [permission] };
    const mismatched = { ...state, actor: reader };
    expect(guestProofs(first.store).resolveOutstandingParking(query, reader).open).toBe(true);
    expect(() => guestProofs(first.store, mismatched).resolveOutstandingParking(query)).toThrow('FORBIDDEN');
    expect(() => guestProofs(first.store, { ...mismatched, permission: undefined })
      .resolveOutstandingParking(query)).toThrow('FORBIDDEN');
    const record = first.site.parking.get(id)!;
    delete record.visit;
    delete record.paymentOpenedAt;
    await first.save();
    const restored = read();
    const visitor = context('visitor', 'getParkingSession');
    visitor.authority = { ...visitor.authority, principal: visit.holder, shiftId: undefined, resource: visit.memberId };
    const current = parkingHandlers(restored.store);
    expect(() => current.getParkingSession({ id }, visitor)).toThrow('FORBIDDEN');
    expect(() => guestProofs(restored.store).resolveOutstandingParking(query, reader)).toThrow('FORBIDDEN');
    expect(current.getParkingSession({ id }, context('parking', 'getParkingSession')).id).toBe(id);
  });

  it('rebuilds ownership and custody links without reusing the seed or delivering the PIN twice', async () => {
    const { state, options, read, rows } = fixture();
    const first = loadFacility(options, state);
    const ticket = await parkingHandlers(first.store).openParkingSession(drop, context('valet', 'openParkingSession'));
    await first.save();
    const restored = read();
    const vehicle = restored.site.inventory.vehicles[0];
    const session = restored.site.parking.get(ticket.id)!;
    expect(session.vehicle).toBe(vehicle);
    expect(restored.site.bays[0].occupied).toBe(true);
    expect(restored.queuedPins()).toEqual([ticket.id]);
    expect(() => restored.claimPin({ ...scope, campus: 'south' }, ticket.id)).toThrow('FORBIDDEN');
    const { pin } = restored.claimPin(scope, ticket.id);
    expect(Buffer.from(session.valet!.mac).equals(restored.store.mac(ticket.id, pin))).toBe(true);
    await restored.save();
    const claimed = read();
    expect(() => claimed.claimPin(scope, ticket.id)).toThrow('UNKNOWN_OUTCOME');
    const actions = parkingHandlers(claimed.store);
    actions.requestValetReturn({ id: ticket.id, expectedVersion: 1 }, context('employee', 'requestValetReturn'));
    actions.returnValetVehicle({ id: ticket.id, expectedVersion: 2, pin }, context('valet', 'returnValetVehicle'));
    await claimed.save();
    expect(read().site.parking.get(ticket.id)!.valet).toBeUndefined();
    for (const [collection, data] of rows) {
      if (collection.startsWith('mobility_bays_')) data.clear();
    }
    expect(() => loadFacility(options, state)).toThrow('UNAVAILABLE');
  });

  it('rolls back a losing batch and persists neither its occupancy nor its PIN material', async () => {
    const { state, options, config, statements } = fixture();
    const first = loadFacility(options, state);
    await parkingHandlers(first.store).openParkingSession(drop, context('valet', 'openParkingSession'));
    config.conflict = true;
    await expect(first.save()).rejects.toThrow('CONFLICT');
    expect(statements).toContain('ROLLBACK TO SAVEPOINT mobility_claim');
    const after = loadFacility(options, state);
    expect(after.site.parking.size).toBe(0);
    expect(after.site.bays[0].occupied).toBe(false);
    expect(after.queuedPins()).toEqual([]);
  });

  it('deduplicates the minimal CloudEvent, persists pending payment and restores active occupancy', async () => {
    const { state, options, events, read } = fixture();
    const first = loadFacility(options, state);
    const actions = parkingHandlers(first.store);
    const { id } = await actions.openParkingSession({ ...drop, mode: 'SELF' }, context('parking', 'openParkingSession'));
    const pending = await actions.requestParkingExit({ id, expectedVersion: 1, proof: { method: 'FASTAG', observationId: 'out' } },
      context('parking', 'requestParkingExit'));
    const ctx = context('parking', 'releaseParking');
    actions.releaseParking({ id, expectedVersion: 2, reason: 'PROVIDER_TIMEOUT' }, ctx);
    await first.save(ctx);
    const restored = read();
    expect(restored.site.releases.get(id)?.duty).toEqual({ principal: 'parking', shiftId: 'shift' });
    await restored.save();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ source: '/services/mobility', causationid: ctx.operationId,
      data: { sessionId: id, obligationId: pending.settlement.obligationId, settlement: 'PENDING' } });
  });

  it('adds metering only to matching unbooked inventory and freezes the advertised tariff on restart', async () => {
    const { state, options, read } = fixture();
    const original = inventory.evSlots[0];
    await loadFacility(options, state).save();
    const offer = { ...original, ratePaisePerKwh: 1800, feePaise: original.feePaise + 1 };
    options.supplement = () => ({ vehicles: [], evSlots: [offer] });
    expect(read().site.inventory.evSlots).toEqual([original]);
    offer.feePaise = original.feePaise;
    const available = read();
    const held = evHandlers(available.store).reserveEvSlot({
      slotId: 's1', vehicleId: 'v1', expectedVersion: 1, billing: 'METERED',
    }, context('employee', 'reserveEvSlot'));
    await available.save();
    offer.ratePaisePerKwh = 9999;
    const restored = read().site.ev.get(held.id)!;
    expect(restored.slot.ratePaisePerKwh).toBe(1800);
    expect(restored.view.slot).toEqual(restored.slot);
    expect(restored.view.settlement.state).toBe('UNPRICED');
  });

  it('restores hold identities and quota, hides occupied slots and removes the exact expired claim', async () => {
    const { state, options, read, statements, config } = fixture();
    const first = loadFacility(options, state);
    config.conflict = true;
    await first.prepareAvailability();
    expect(first.local.slotAvailable?.(scope, 's1', 1)).toBe(false);
    expect(statements).toContain('ROLLBACK TO SAVEPOINT mobility_free');
    config.conflict = false;
    const open = loadFacility(options, state);
    const held = evHandlers(open.store).reserveEvSlot({ slotId: 's1', vehicleId: 'v1', expectedVersion: 1 },
      context('employee', 'reserveEvSlot'));
    await open.save();
    const restored = read();
    const reservation = restored.site.ev.get(held.id)!;
    expect(reservation.slot).toBe(restored.site.inventory.evSlots[0]);
    expect(reservation.vehicle).toBe(restored.site.inventory.vehicles[0]);
    expect([...restored.store.claims.values()][0]).toBe(reservation);
    await restored.prepareAvailability();
    config.now = Date.parse(held.holdExpiresAt);
    expire(restored.store, restored.site, reservation);
    await restored.save();
    expect(statements.some(sql => sql.startsWith('DELETE FROM mobility_claims'))).toBe(true);
    expect(read().store.claims.size).toBe(0);
    expect(read().site.ev.get(held.id)?.view.state).toBe('EXPIRED');
  });
});
