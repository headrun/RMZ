import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/mobility';
import { createService, meteredCharge, type Inventory, type MeterEvidence, type Options, type Scope,
  type VisitorAccess } from '../src/index.ts';

const north = { tenant: 'alpha', campus: 'north', resource: 'garage' };
const other = { ...north, tenant: 'beta' };
const start = '2027-02-01T06:00:00Z';
const slot = { id: 'slot', chargerId: 'charger', tariffId: 'tariff', startsAt: start, endsAt: '2027-02-01T07:00:00Z',
  version: 9, feePaise: 3000, benefitPaise: 0 };
const proof = { method: 'CAMPUS_PASS', validationId: 'in-car1' };
const entry = { proof, vehicleId: 'car1', bayId: 'B1', mode: 'SELF' };
const out = { method: 'FASTAG', observationId: 'out-car1' };
const reserve = { vehicleId: 'car1', slotId: 'slot', expectedVersion: 9 };
function actor(role: string, principal = role, scope: Scope = north): Authority {
  return {
    ...scope, role, principal, sessionId: 'session-' + principal, grantId: 'grant-' + principal, grantVersion: 1,
    ...(['parking','valet'].includes(role) && { shiftId: 'duty-' + principal }),
    permissions: Object.values(domain.operations).map(op => op.permission),
  };
}
const owner = actor('employee', 'e1');
const guest = actor('visitor', 'g1', { ...north, resource: 'member' });
const visit = { ...north, kind: 'VISITOR' as const, holder: guest.principal, version: 1,
  memberId: 'member', visitId: 'visit', entitlementId: 'entitlement',
  startsAt: '2027-02-01T05:00:00Z', expiresAt: slot.endsAt };
const parking = actor('parking');
const admin = actor('tenant-admin');
const valet = actor('valet');
const next = actor('valet', 'next');

function inventory(scope: Scope): Inventory {
  return {
    ...scope,
    vehicles: [
      { id: 'car1', owner: 'e1', payer: 'EMPLOYEE', plateHint: 'xx11', identityHint: 'badge1', version: 1 },
      { id: 'car2', owner: 'g1', payer: 'VISITOR', plateHint: 'xx22', identityHint: 'badge2', version: 1 },
      { id: 'car3', owner: 'g2', payer: 'HOST', plateHint: 'xx33', identityHint: 'badge3', version: 1 },
    ],
    bays: scope === north ? [
      { id: 'B1', version: 1, level: 'B', pool: 'FLEXIBLE' },
      { id: 'C1', version: 1, level: 'C', pool: 'FIXED' },
    ] : [],
    evQuota: 1, evSlots: [slot],
  };
}

type Op = keyof typeof domain.operations;
type Output<K extends Op> = ReturnType<typeof domain.operations[K]['output']['parse']>;
function setup(overrides: Options = {}) {
  const state = { now: Date.parse(start) - 600000, pin: '', active: true, eligible: true,
    available: true, evidence: undefined as MeterEvidence | undefined };
  const service = createService({
    inventory: [inventory(north), inventory(other)], now: () => state.now,
    current: () => state.active, eligible: () => state.eligible,
    visitorAccess: () => visit,
    identify(_, item) {
      const passageId = item.method === 'CAMPUS_PASS' ? item.validationId : item.observationId;
      const [direction, vehicleId] = passageId.split('-');
      if (!vehicleId) return;
      return { vehicleId, passageId, direction: direction === 'in' ? 'IN' : 'OUT', expiresAt: slot.endsAt,
        visit: vehicleId === 'car3' ? { ...visit, holder: 'g2', memberId: 'member2' } : visit };
    },
    quote: () => ({ feePaise: 5000, benefitPaise: 1000 }),
    deliverPin: (_, _owner, _id, pin) => { state.pin = pin; },
    assignment: (_, ref) => ref === 'next-duty' ? { principal: next.principal, shiftId: next.shiftId! } : undefined,
    slotAvailable: () => state.available, meter: () => state.evidence,
    canRecover: a => a.principal === 'backup', ...overrides,
  });
  function call<K extends Op>(authority: Authority, operation: K, input: Record<string, unknown> = {}, operationId: string = randomUUID()) {
    return service.dispatch({ domain: 'mobility', operation, input, authority, tenant: authority.tenant,
      campus: authority.campus, correlationId: 'trace1', operationId }) as Promise<Output<K>>;
  }
  async function exit() {
    const { id } = await call(parking, 'openParkingSession', entry);
    return call(parking, 'requestParkingExit', { id, expectedVersion: 1, proof: out });
  }
  const work = () => service.work(north).map(item => item.type);
  return { state, service, call, exit, work };
}

describe('PRD-06/08 W-02 W-18 parking', () => {
  it('checks the same scoped reader decision again at entry and rejects a withdrawn decision', async () => {
    let valid = true;
    const checks: string[] = [];
    const { call } = setup({ async identifyPass(scope, operator, validationId) {
      expect(scope).toEqual(north);
      expect(operator).toEqual(parking);
      checks.push(validationId);
      if (!valid) return;
      return { vehicleId: 'car1', passageId: validationId, direction: 'IN', expiresAt: slot.endsAt };
    } });
    expect(await call(parking, 'identifyParkingVehicle', { proof })).toMatchObject({ vehicleId: 'car1' });
    valid = false;
    await expect(call(parking, 'openParkingSession', entry)).rejects.toThrow('FORBIDDEN');
    expect(checks).toEqual([proof.validationId, proof.validationId]);
    expect((await call(owner, 'listParkingSessions')).sessions).toEqual([]);
    expect(await call(parking, 'getParkingAvailability')).toMatchObject({ flexibleUsed: 0 });
  });

  it('isolates authority, proof, operator, grant changes, replay and operation lookup', async () => {
    const { state, call } = setup();
    const op = randomUUID();
    expect((await call(parking, 'identifyParkingVehicle', { proof })).vehicleId).toBe('car1');
    await expect(call(parking, 'identifyParkingVehicle', { proof: { ...proof, validationId: 'unknown' } })).rejects.toThrow('FORBIDDEN');
    const result = await call(parking, 'openParkingSession', entry, op);
    expect(await call(parking, 'openParkingSession', entry, op)).toEqual(result);
    await expect(call(parking, 'openParkingSession', { ...entry, bayId: 'C1' }, op)).rejects.toThrow('IDEMPOTENCY_CONFLICT');
    await expect(call(parking, 'openParkingSession', entry)).rejects.toThrow('CONFLICT');
    expect(await call(parking, 'getMobilityOperation', { id: op })).toMatchObject({ result: { entityId: result.id, state: 'COMMITTED' } });
    expect(await call(actor('parking', 'backup'), 'getMobilityOperation', { id: op })).toMatchObject({ result: { entityId: result.id } });
    await expect(call(actor('parking', 'other'), 'getMobilityOperation', { id: op })).rejects.toThrow('FORBIDDEN');
    expect(await call(parking, 'getMobilityOperation', { id: randomUUID() })).toMatchObject({ result: { state: 'REVIEW' } });
    expect((await call(owner, 'listParkingSessions')).sessions).toEqual([result]);
    for (const who of [actor('employee','e2'), guest, { ...owner, tenant: 'beta' }, { ...owner, campus: 'south' },
      { ...owner, resource: 'other' }, { ...owner, permissions: [] }, { ...parking, shiftId: undefined }]) {
      await expect(call(who, 'getParkingSession', { id: result.id })).rejects.toThrow(/FORBIDDEN|NOT_FOUND/);
    }
    expect((await call(owner, 'getParkingSession', { id: result.id })).entryMethod).toBe('CAMPUS_PASS');
    state.active = false;
    await expect(call(parking, 'openParkingSession', entry, op)).rejects.toThrow('FORBIDDEN');
    await expect(call(owner, 'getParkingSession', { id: result.id })).rejects.toThrow('FORBIDDEN');
    await expect(createService().dispatch({ domain: 'mobility', operation: 'getParkingAvailability',
      authority: parking, ...north, input: {}, correlationId: 'trace1' })).rejects.toThrow('UNAVAILABLE');
  });

  it('races two vehicles for one bay and never reallocates an occupied or assigned position', async () => {
    const { call } = setup();
    const allocation = await call(admin, 'getParkingAvailability');
    expect(allocation.levels).toHaveLength(2);
    await expect(call(admin, 'setParkingAllocation', { id: 'garage', expectedVersion: 1, fixedQuota: 1, flexibleQuota: 2 }))
      .rejects.toThrow('CONFLICT');
    const fixed = await call(admin, 'assignParkingBay', { id: 'C1', fixedVehicleId: 'car1', expectedVersion: 1 });
    expect(fixed.version).toBe(2);
    await expect(call(admin, 'setParkingAllocation', { id: 'garage', expectedVersion: 2, fixedQuota: 0, flexibleQuota: 2 }))
      .rejects.toThrow('CONFLICT');
    await expect(call(parking, 'openParkingSession', entry)).rejects.toThrow('CONFLICT');
    await call(parking, 'openParkingSession', { ...entry, bayId: 'C1' });
    expect((await call(parking, 'listParkingBays', { level: 'C' })).bays[0]).toEqual(
      { id: 'C1', level: 'C', pool: 'FIXED', version: 3, occupied: true });
    const race = await Promise.allSettled(['car2','car3'].map(vehicleId => call(parking, 'openParkingSession', {
      ...entry, vehicleId, proof: { method: 'PLATE', observationId: 'in-' + vehicleId },
    })));
    expect(race.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const counts = await call(parking, 'getParkingAvailability');
    expect(counts).toMatchObject({ fixedUsed: 1, flexibleUsed: 1 });
    await expect(call(admin, 'setParkingAllocation', { id: 'garage', expectedVersion: counts.version,
      fixedQuota: 2, flexibleQuota: 0 })).rejects.toThrow('CONFLICT');
    expect(await call(parking, 'getParkingAvailability')).toEqual(counts);
  });

  it('uses server revisions and scope for quota changes', async () => {
    const { call } = setup();
    const change = { id: 'garage', expectedVersion: 1, fixedQuota: 0, flexibleQuota: 2 };
    await expect(call(parking, 'setParkingAllocation', change)).rejects.toThrow('FORBIDDEN');
    expect(await call(admin, 'setParkingAllocation', change)).toMatchObject({ fixedQuota: 0, flexibleQuota: 2, version: 2 });
    await expect(call(admin, 'setParkingAllocation', change)).rejects.toThrow('VERSION_CONFLICT');
    await expect(call(admin, 'listParkingBays', { cursor: 'bogus' })).rejects.toThrow('INVALID_INPUT');
  });

  it('keeps pending exit, actual departure and delayed settlement independent', async () => {
    const { call, exit, service, work } = setup();
    const pending = await exit();
    const { id, settlement: { obligationId } } = pending;
    expect(pending.settlement).toMatchObject({ state: 'PENDING', cashPaise: 4000 });
    const release = { id, expectedVersion: 2, reason: 'PROVIDER_TIMEOUT' };
    await expect(call(owner, 'releaseParking', release)).rejects.toThrow('FORBIDDEN');
    expect(() => service.confirmDeparture(north, id)).toThrow('CONFLICT');
    expect((await call(parking, 'releaseParking', release)).state).toBe('EXIT_AUTHORISED');
    expect((await call(parking, 'getParkingAvailability')).flexibleUsed).toBe(1);
    service.confirmDeparture(north, id);
    service.confirmDeparture(north, id);
    expect((await call(parking, 'getParkingAvailability')).flexibleUsed).toBe(0);
    const paid = { source: 'PARKING', id, obligationId, cashPaise: 4000, receiptId: 'receipt', state: 'SETTLED' } as const;
    expect(() => service.applyFunding(north, { ...paid, cashPaise: 5000 })).toThrow('CONFLICT');
    service.applyFunding(north, paid);
    service.applyFunding(north, paid);
    expect(() => service.applyFunding(north, { ...paid, receiptId: 'different' })).toThrow('CONFLICT');
    expect(await call(owner, 'getParkingSession', { id })).toMatchObject({ state: 'EXITED', settlement: { state: 'SETTLED' } });
    expect(work()).toEqual(['collect', 'parking.exit-authorised']);
  });

  it('requires verified zero receipt, never attempts a zero debit', async () => {
    const { work, exit, service, call } = setup({ quote: () => ({ feePaise: 5000, benefitPaise: 5000 }) });
    const { id, settlement } = await exit();
    expect(work()).toEqual(['verify-zero']);
    service.applyFunding(north, { source: 'PARKING', id, obligationId: settlement.obligationId,
      cashPaise: 0, state: 'SETTLED', receiptId: 'free' });
    expect(work()).toEqual(['verify-zero', 'parking.exit-authorised']);
    expect((await call(owner, 'getParkingSession', { id })).state).toBe('EXIT_AUTHORISED');
  });

  it('sends one recovery and escalates once only after verified nonpayment', async () => {
    const { work, service, exit, call } = setup();
    const { id, settlement } = await exit();
    const failure = { source: 'PARKING', id, obligationId: settlement.obligationId, cashPaise: 4000, state: 'UNPAID' } as const;
    await call(parking, 'releaseParking', { id, expectedVersion: 2, reason: 'PENDING_CONFIRMATION' });
    expect(() => service.escalateUnpaid(north, id)).toThrow('CONFLICT');
    service.applyFunding(north, failure);
    service.applyFunding(north, failure);
    service.escalateUnpaid(north, id);
    service.escalateUnpaid(north, id);
    expect(work()).toEqual(['collect','parking.exit-authorised','request-payment','escalate']);
  });
});

describe('PRD-07 W-06 W-17 valet custody', () => {
  const drop = { ...entry, proof: { method: 'PLATE', observationId: 'in-car2' }, vehicleId: 'car2', mode: 'VALET' };
  it('hands over to exactly one confirmed assignment and verifies the owner PIN once', async () => {
    const { call, state, work } = setup();
    const { id } = await call(valet, 'openParkingSession', drop);
    const pending = await call(guest, 'requestValetReturn', { id, expectedVersion: 1 });
    expect(pending.payer).toBe('VISITOR');
    await expect(call(guest, 'requestValetReturn', { id, expectedVersion: 1 })).rejects.toThrow('VERSION_CONFLICT');
    expect((await call(valet, 'listValetRequests')).requests[0].task.kind).toBe('RETRIEVAL');
    const offered = await call(valet, 'offerValetCustody', { id, expectedVersion: 2, assignmentId: 'next-duty' });
    const handoverId = offered.service.mode === 'VALET' && offered.service.custody.handoverId;
    expect((await call(next, 'listValetRequests')).requests[0].task).toMatchObject({ kind: 'HANDOVER', handoverId });
    expect(JSON.stringify(await call(guest, 'getParkingSession', { id }))).not.toContain('handoverId');
    await expect(call(valet, 'returnValetVehicle', { id, expectedVersion: 3, pin: state.pin })).rejects.toThrow('FORBIDDEN');
    await expect(call({ ...next, shiftId: 'old' }, 'acceptValetCustody', { id, expectedVersion: 3, handoverId }))
      .rejects.toThrow('NOT_FOUND');
    await call(next, 'acceptValetCustody', { id, expectedVersion: 3, handoverId });
    await expect(call(valet, 'returnValetVehicle', { id, expectedVersion: 4, pin: state.pin })).rejects.toThrow('NOT_FOUND');
    const wrong = state.pin === '000000' ? '000001' : '000000';
    await expect(call(next, 'returnValetVehicle', { id, expectedVersion: 4, pin: wrong })).rejects.toThrow('FORBIDDEN');
    const departure = { id, proof: { method: 'PLATE', observationId: 'out-car2' }, expectedVersion: 4 };
    await expect(call(parking, 'requestParkingExit', departure)).rejects.toThrow('CONFLICT');
    const returns = await Promise.allSettled([1,2].map(() => call(next, 'returnValetVehicle', { id, expectedVersion: 4, pin: state.pin })));
    expect(returns.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    await call(parking, 'requestParkingExit', { ...departure, expectedVersion: 5 });
    expect(work()).toEqual(['visitor-checkout']);
  });
  it('denies repeated PIN guesses and keeps the car in custody', async () => {
    const { call, state } = setup();
    const { id } = await call(valet, 'openParkingSession', drop);
    await call(guest, 'requestValetReturn', { id, expectedVersion: 1 });
    for (let i = 0; i < 5; i++) {
      await expect(call(valet, 'returnValetVehicle', { id, expectedVersion: 2, pin: '0000' })).rejects.toThrow('FORBIDDEN');
    }
    await expect(call(valet, 'returnValetVehicle', { id, expectedVersion: 2, pin: state.pin })).rejects.toThrow('RATE_LIMITED');
    expect((await call(guest, 'getParkingSession', { id })).service).toEqual({ mode: 'VALET', custody: { state: 'REQUESTED' } });
  });
});

describe('PRD-09 EV hold, meter and receipt', () => {
  function paid(held: Output<'reserveEvSlot'>) {
    return { id: held.id, source: 'EV', state: 'SETTLED', cashPaise: 3000, receiptId: 'receipt',
      obligationId: held.settlement.obligationId } as const;
  }
  it('requires an advertised rate and rounds cumulative energy once, with no unsafe arithmetic', async () => {
    const { call, work } = setup();
    await expect(call(owner, 'reserveEvSlot', { ...reserve, billing: 'METERED' })).rejects.toThrow('UNAVAILABLE');
    await expect(call(owner, 'reserveEvSlot', { ...reserve, billing: 'METERED', ratePaisePerKwh: 1 }))
      .rejects.toThrow('INVALID_INPUT');
    expect(work()).toEqual([]);
    expect(meteredCharge(2500, 10, 11)).toBe(3);
    expect(meteredCharge(2500, 10, 12)).toBe(5);
    expect(meteredCharge(1800, 10, 10)).toBe(0);
    expect(meteredCharge(1000, 0, Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    for (const [rate, base, end] of [[0, 1, 2], [1.5, 1, 2], [1, -1, 2], [1, 2.5, 3], [1, 2, 1],
      [1, 0, 1.1], [1, 0, Infinity], [1001, 0, Number.MAX_SAFE_INTEGER]]) {
      expect(() => meteredCharge(rate, base, end)).toThrow('CONFLICT');
    }
  });

  it('bills only a verified final meter delta, then accepts one matching payment on the original obligation', async () => {
    const feed = inventory(north);
    feed.evSlots = [{ ...slot, ratePaisePerKwh: 2500 }];
    const { call, state, service, work } = setup({ inventory: [feed], control: () => state.evidence });
    const held = await call(owner, 'reserveEvSlot', { ...reserve, billing: 'METERED' });
    const { id, settlement: { obligationId } } = held;
    expect(held.settlement.state).toBe('UNPRICED');
    expect(work()).toEqual([]);
    expect(() => service.applyFunding(north, { ...paid(held), cashPaise: 0 })).toThrow('CONFLICT');
    await call(owner, 'confirmEvReservation', { id, expectedVersion: held.version });
    const command = { id, expectedVersion: 2, action: 'START' };
    state.now = Date.parse(start);
    const reading = { providerSessionId: 'plug', meterId: 'meter', startWh: 100, latestWh: 100, asOf: start };
    const evidence: MeterEvidence = { reservationId: id, slotId: slot.id, tariffId: slot.tariffId, state: 'CHARGING', reading };
    const invoice = { invoiceId: 'invoice', amountPaise: 3, obligationId };
    state.evidence = { ...evidence, state: 'COMPLETED', invoice };
    await expect(call(parking, 'reconcileEvSession', { id, expectedVersion: 2 })).rejects.toThrow('CONFLICT');
    await expect(call(owner, 'reconcileEvSession', { ...command, reading })).rejects.toThrow('INVALID_INPUT');
    for (const sample of [{ ...reading, startWh: -1 }, { ...reading, latestWh: 90 }, { ...reading, runningPaise: 1 }]) {
      state.evidence = { ...evidence, reading: sample };
      await expect(call(owner, 'reconcileEvSession', command)).rejects.toThrow('CONFLICT');
    }
    state.evidence = evidence;
    expect((await call(owner, 'reconcileEvSession', command)).reading?.runningPaise).toBe(0);
    state.now++;
    const measured = { ...reading, latestWh: 101, asOf: new Date(state.now).toISOString() };
    state.evidence = { ...evidence, state: 'INTERRUPTED', reading: measured };
    const pause = await call(parking, 'reconcileEvSession', { id, action: 'INTERRUPT', expectedVersion: 3 });
    expect(pause.reading?.runningPaise).toBe(3);
    expect(pause.settlement.state).toBe('UNPRICED');
    state.now = Date.parse(slot.endsAt) + 1;
    const final = { ...measured, asOf: new Date(state.now).toISOString() };
    const stop = { id, action: 'STOP', expectedVersion: pause.version };
    state.evidence = { ...evidence, reading: { ...final, latestWh: 102 }, state: 'COMPLETED', invoice };
    await expect(call(parking, 'reconcileEvSession', stop)).rejects.toThrow('CONFLICT');
    for (const invalid of [undefined, { ...invoice, receiptId: 'forged' }, { ...invoice, amountPaise: 3000 },
      { ...invoice, obligationId: 'other' }, { ...invoice, invoiceId: '' }]) {
      state.evidence = { ...evidence, reading: final, state: 'COMPLETED', invoice: invalid };
      await expect(call(parking, 'reconcileEvSession', stop)).rejects.toThrow('CONFLICT');
    }
    expect(work()).toEqual([]);
    state.evidence = { ...evidence, reading: final, state: 'COMPLETED', invoice };
    const key = randomUUID();
    const ended = await call(parking, 'reconcileEvSession', stop, key);
    expect(ended.settlement).toEqual({ state: 'PENDING', obligationId, feePaise: 3, benefitPaise: 0, cashPaise: 3 });
    expect(await call(parking, 'reconcileEvSession', stop, key)).toEqual(ended);
    expect(() => service.applyFunding(north, paid(held))).toThrow('CONFLICT');
    const receipt = { ...paid(held), cashPaise: 3 };
    service.applyFunding(north, receipt);
    service.applyFunding(north, receipt);
    expect(() => service.applyFunding(north, { ...receipt, receiptId: 'second' })).toThrow('CONFLICT');
    expect(await call(owner, 'getEvReservation', { id })).toMatchObject({
      version: ended.version + 1, state: 'COMPLETED', settlement: { state: 'SETTLED', receiptId: 'receipt', obligationId },
    });
    expect(work()).toEqual(['collect']);
  });
  it('requires a live owner, funded walk-in slot and matching provider transition', async () => {
    const { state, call, service } = setup({
      walkIn: () => true,
      control: (_scope, action, view, selected) => ({
        reservationId: view.id, slotId: selected.id, tariffId: selected.tariffId,
        state: action === 'INTERRUPT' ? 'INTERRUPTED' : 'CHARGING',
        reading: {
          providerSessionId: 'pilot', meterId: 'meter', startWh: 100, latestWh: 105,
          asOf: new Date(state.now).toISOString(),
        },
      }),
    });
    state.now = Date.parse(start) + 120_000;
    expect((await call(owner, 'listEvSlots', { from: start })).slots[0].feePaise).toBe(3000);
    const held = await call(owner, 'reserveEvSlot', reserve);
    expect(held.slot).toEqual(slot);
    expect(Date.parse(held.holdExpiresAt)).toBe(state.now + 300_000);
    const { id } = held;
    service.applyFunding(north, paid(held));
    await call(owner, 'confirmEvReservation', { id, expectedVersion: 2 });
    const command = { id, action: 'START', expectedVersion: 3 };
    await expect(call(actor('employee', 'other'), 'reconcileEvSession', command)).rejects.toThrow('NOT_FOUND');
    await expect(call(owner, 'reconcileEvSession', { ...command, action: 'READ' })).rejects.toThrow('CONFLICT');
    expect((await call(owner, 'reconcileEvSession', command)).state).toBe('CHARGING');
    state.now++;
    const stop = { id, expectedVersion: 4, action: 'STOP' };
    await expect(call(owner, 'reconcileEvSession', stop)).rejects.toThrow('CONFLICT');
    expect((await call(parking, 'reconcileEvSession', { ...stop, action: 'INTERRUPT' })).state).toBe('INTERRUPTED');
    state.now = Date.parse(slot.endsAt);
    await expect(call(owner, 'reconcileEvSession', { id, expectedVersion: 5, action: 'RESUME' })).rejects.toThrow('CONFLICT');
  });
  it('resolves competing tenants without exposing reservation or owner to the loser', async () => {
    const { call, state, work } = setup();
    const beta = actor('employee', 'e1', other);
    expect((await call(owner, 'listMobilityVehicles')).vehicles.map(v => v.id)).toEqual(['car1']);
    expect((await call(beta, 'listEvSlots', { from: start })).slots).toHaveLength(1);
    await expect(call(guest, 'reserveEvSlot', reserve)).rejects.toThrow('FORBIDDEN');
    await expect(call(owner, 'reserveEvSlot', { ...reserve, vehicleId: 'car2' })).rejects.toThrow('FORBIDDEN');
    await expect(call(owner, 'reserveEvSlot', { ...reserve, expectedVersion: 1 })).rejects.toThrow('VERSION_CONFLICT');
    const result = await Promise.allSettled([owner, beta].map(who => call(who, 'reserveEvSlot', reserve)));
    expect(result.map(r => r.status).sort()).toEqual(['fulfilled','rejected']);
    const winner = result[0].status === 'fulfilled' ? owner : beta;
    const loser = winner === owner ? beta : owner;
    const booking = (await call(winner, 'listEvReservations')).reservations[0];
    expect((await call(loser, 'listEvSlots', { from: start })).slots).toEqual([]);
    await expect(call(loser, 'getEvReservation', { id: booking.id })).rejects.toThrow('NOT_FOUND');
    await expect(call(winner, 'confirmEvReservation', { id: booking.id, expectedVersion: 1 })).rejects.toThrow('CONFLICT');
    expect((await call(winner, 'cancelEvReservation', { id: booking.id, expectedVersion: 1 })).state).toBe('CANCELLED');
    expect((await call(loser, 'listEvSlots', { from: start })).slots).toHaveLength(1);
    if (winner === owner) expect(work()).toContain('release-benefit');
    state.available = false;
    await expect(call(loser, 'reserveEvSlot', reserve)).rejects.toThrow('UNAVAILABLE');
  });
  it('expires at the exact boundary and reverses a late payment once without disturbing the replacement', async () => {
    const { call, state, service, work } = setup();
    const held = await call(owner, 'reserveEvSlot', reserve);
    state.now = Date.parse(held.holdExpiresAt);
    await expect(call(owner, 'confirmEvReservation', { id: held.id, expectedVersion: 1 })).rejects.toThrow('EXPIRED');
    const newHold = await call(owner, 'reserveEvSlot', reserve);
    service.applyFunding(north, paid(held));
    service.applyFunding(north, paid(held));
    expect((await call(owner, 'getEvReservation', { id: held.id })).state).toBe('EXPIRED');
    expect((await call(owner, 'getEvReservation', { id: newHold.id })).state).toBe('HELD');
    expect(work().filter(item => item === 'reverse')).toHaveLength(1);
    service.applyFunding(north, { ...paid(held), state: 'REVERSED' });
    await expect(call(owner, 'reserveEvSlot', reserve)).rejects.toThrow('CONFLICT');
  });
  it('binds confirmed funding, interval, invoice, monotonic Wh, provider and receipt', async () => {
    const { call, state, service } = setup();
    const held = await call(owner, 'reserveEvSlot', reserve);
    const id = held.id;
    service.applyFunding(north, paid(held));
    state.eligible = false;
    await expect(call(owner, 'confirmEvReservation', { id, expectedVersion: 2 })).rejects.toThrow('FORBIDDEN');
    state.eligible = true;
    expect((await call(owner, 'confirmEvReservation', { id, expectedVersion: 2 })).state).toBe('CONFIRMED');
    state.now = Date.parse(start) + 600000;
    await expect(call(owner, 'reconcileEvSession', { id, expectedVersion: 3 })).rejects.toThrow('FORBIDDEN');
    await expect(call(parking, 'reconcileEvSession', { id, expectedVersion: 3 })).rejects.toThrow('UNAVAILABLE');
    const reading = { providerSessionId: 'operator', meterId: 'meter', startWh: 4000, latestWh: 6000, asOf: start };
    state.evidence = { reservationId: id, slotId: held.slotId, tariffId: slot.tariffId, reading, state: 'INTERRUPTED' };
    const partial = await call(parking, 'reconcileEvSession', { id, expectedVersion: 3 });
    expect(partial.reading).toEqual(reading);
    expect((await call(parking, 'reconcileEvSession', { id, expectedVersion: 4 })).version).toBe(4);
    state.evidence.reading = { ...reading, latestWh: 5999 };
    await expect(call(parking, 'reconcileEvSession', { id, expectedVersion: 4 })).rejects.toThrow('CONFLICT');
    state.evidence.reading = { ...reading, meterId: 'another' };
    await expect(call(parking, 'reconcileEvSession', { id, expectedVersion: 4 })).rejects.toThrow('CONFLICT');
    state.evidence.reading = reading;
    state.evidence.state = 'COMPLETED';
    state.evidence.invoice = { invoiceId: 'invoice', amountPaise: 3500, receiptId: 'receipt', obligationId: held.settlement.obligationId };
    await expect(call(parking, 'reconcileEvSession', { id, expectedVersion: 4 })).rejects.toThrow('CONFLICT');
    state.evidence.invoice.amountPaise = 3000;
    const finished = await call(parking, 'reconcileEvSession', { id, expectedVersion: 4 });
    expect(finished).toMatchObject({ state: 'COMPLETED', settlement: { state: 'SETTLED', receiptId: 'receipt' } });
  });
});

describe('Recovery boundaries', () => {
  it('rejects duty revocation between dispatch and execution without claiming the bay', async () => {
    const { call, state } = setup();
    const queued = call(parking, 'openParkingSession', entry);
    state.active = false;
    await expect(queued).rejects.toThrow('FORBIDDEN');
    state.active = true;
    expect((await call(parking, 'getParkingAvailability')).flexibleUsed).toBe(0);
    expect((await call(parking, 'openParkingSession', entry)).version).toBe(1);
  });

  it('restricts a guest after checkout, including list responses and the original replay', async () => {
    let allowedId: string | undefined;
    const { call } = setup({
      current: (who, operation, target) => who.role !== 'visitor' || operation === 'listParkingSessions' || target === allowedId,
    });
    const parked = await call(valet, 'openParkingSession', { ...entry,
      proof: { method: 'PLATE', observationId: 'in-car2' }, vehicleId: 'car2', mode: 'VALET' });
    expect((await call(guest, 'listParkingSessions')).sessions).toEqual([]);
    allowedId = parked.id;
    expect((await call(guest, 'listParkingSessions')).sessions).toHaveLength(1);
    const op = randomUUID();
    const request = { id: parked.id, expectedVersion: parked.version };
    await call(guest, 'requestValetReturn', request, op);
    allowedId = undefined;
    await expect(call(guest, 'requestValetReturn', request, op)).rejects.toThrow('FORBIDDEN');
    await expect(call(guest, 'getParkingSession', { id: parked.id })).rejects.toThrow('FORBIDDEN');
    expect((await call(guest, 'listParkingSessions')).sessions).toEqual([]);
  });

  it('distinguishes a host bill, payment failure before release and funding recovery', async () => {
    const { call, service, work } = setup();
    const ticket = await call(parking, 'openParkingSession', { ...entry,
      vehicleId: 'car3', proof: { method: 'PLATE', observationId: 'in-car3' } });
    expect(ticket.payer).toBe('HOST');
    const { id } = ticket;
    const pending = await call(parking, 'requestParkingExit', { id, expectedVersion: 1,
      proof: { method: 'CAMPUS_PASS', validationId: 'out-car3' } });
    const failure = { source: 'PARKING', id, obligationId: pending.settlement.obligationId, cashPaise: 4000, state: 'UNPAID' } as const;
    service.applyFunding(north, failure);
    await expect(call(parking, 'releaseParking', { id, expectedVersion: 3, reason: 'PENDING_CONFIRMATION' })).rejects.toThrow('CONFLICT');
    expect(work()).toEqual(['collect']);
    service.applyFunding(north, { ...failure, state: 'SETTLED', receiptId: 'host-bill' });
    service.confirmDeparture(north, id);
    expect(work()).toEqual(['collect', 'parking.exit-authorised']);
  });

  it('distinguishes a proven missing command from an ambiguous reference across operations', async () => {
    const { call } = setup({ verifiedMissing: () => true });
    const id = randomUUID();
    expect((await call(parking, 'getMobilityOperation', { id })).result.state).toBe('NOT_RECEIVED');
    await call(parking, 'identifyParkingVehicle', { proof }, id);
    await call(parking, 'openParkingSession', entry, id);
    expect((await call(parking, 'getMobilityOperation', { id })).result.state).toBe('REVIEW');
    await expect(call({ ...parking, shiftId: 'old' }, 'getMobilityOperation', { id })).rejects.toThrow('FORBIDDEN');
  });

  it('rejects alias slots on one charger and assignment changes outside the approved fixed pool', async () => {
    const duplicate = inventory(other);
    duplicate.evSlots = [{ ...slot, id: 'alias' }];
    expect(() => setup({ inventory: [inventory(north), duplicate] })).toThrow('CONFLICT');
    const fixed = inventory(north);
    fixed.bays[1].fixedVehicleId = 'car1';
    const { call } = setup({ inventory: [fixed] });
    expect(await call(admin, 'assignParkingBay', { id: 'C1', expectedVersion: 1, fixedVehicleId: null }))
      .toEqual({ id: 'C1', version: 2, fixedVehicleId: null });
    await expect(call(admin, 'assignParkingBay', { id: 'B1', expectedVersion: 1, fixedVehicleId: 'car1' }))
      .rejects.toThrow('CONFLICT');
  });

  it('releases a definitively declined EV claim and expires a later hold without an active customer', async () => {
    const { call, service, state, work } = setup();
    const held = await call(owner, 'reserveEvSlot', reserve);
    service.applyFunding(north, { source: 'EV', id: held.id, obligationId: held.settlement.obligationId,
      cashPaise: 3000, state: 'UNPAID' });
    expect((await call(owner, 'getEvReservation', { id: held.id })).state).toBe('CANCELLED');
    const second = await call(owner, 'reserveEvSlot', reserve);
    state.now = Date.parse(second.holdExpiresAt);
    service.expireHolds(north);
    service.expireHolds(north);
    expect(work().filter(item => item === 'release-benefit')).toHaveLength(2);
    expect((await call(actor('employee', 'e1', other), 'listEvSlots', { from: start })).slots).toHaveLength(1);
  });
});

describe('W-06–07 visit-bound parking ownership', () => {
  const car = { ...entry, proof: { method: 'PLATE', observationId: 'in-car2' }, vehicleId: 'car2' };
  const request = { ...north, guestId: visit.holder, memberId: visit.memberId, entitlementId: visit.entitlementId };
  const reader = (role: string, permission: string) => ({ ...actor(role), permissions: ['mobility.' + permission] });
  const visitors = reader('visitors-and-parcels', 'resolveOutstandingParking');
  const finance = reader('payments-and-finance', 'resolveParkingFunding');
  const identity = reader('identity-and-tenancy', 'resolveActiveParking');
  const checkout = (resourceId: string, now: number) => ({ ...request, id: visit.visitId, resourceId,
    checkedOutAt: new Date(now).toISOString(), kind: 'PARKING_PAYMENT' as const });

  it('rejects absent, wrong or expired admission at entry before custody or occupation', async () => {
    for (const bad of [undefined, { ...visit, holder: 'g2' }, { ...visit, campus: 'elsewhere' },
      { ...visit, resource: 'annex' }, { ...visit, expiresAt: visit.startsAt }, { ...visit, startsAt: start }]) {
      const { call, state } = setup({ identify: () => ({
        vehicleId: car.vehicleId, passageId: 'passage', direction: 'IN', expiresAt: visit.expiresAt, visit: bad,
      }) });
      await expect(call(valet, 'openParkingSession', { ...car, mode: 'VALET' })).rejects.toThrow('FORBIDDEN');
      expect(state.pin).toBe('');
      expect((await call(parking, 'getParkingAvailability')).flexibleUsed).toBe(0);
    }
  });

  it('allows only a current matching visit to read, recover and request a return', async () => {
    let evidence: VisitorAccess | undefined = visit;
    const { call, state, service } = setup({ visitorAccess: () => evidence });
    const { id } = await call(valet, 'openParkingSession', { ...car, mode: 'VALET' });
    const query = { ...checkout(id, state.now), kind: 'RETURN' as const };
    const proof = () => service.resolveOutstandingParking(query, visitors);
    expect(() => proof()).toThrow('FORBIDDEN');
    for (const wrong of [undefined, { ...visit, version: 0 }, { ...visit, memberId: 'sibling' },
      { ...visit, holder: 'g2' }, { ...visit, campus: 'south' }, { ...visit, resource: 'annex' }]) {
      evidence = wrong;
      await expect(call(guest, 'getParkingSession', { id })).rejects.toThrow('FORBIDDEN');
    }
    evidence = visit;
    await expect(call({ ...guest, resource: north.resource }, 'getParkingSession', { id })).rejects.toThrow('FORBIDDEN');
    const op = randomUUID();
    const cmd = { id, expectedVersion: 1 };
    const result = await call(guest, 'requestValetReturn', cmd, op);
    expect((await call(guest, 'getMobilityOperation', { id: op })).result).toMatchObject({ state: 'COMMITTED', entityId: id });
    expect(result).not.toHaveProperty('visit');
    for (const wrong of [{ ...visit, entitlementId: 'replacement' }, { ...visit, visitId: 'another' }]) {
      evidence = wrong;
      expect((await call(guest, 'listParkingSessions')).sessions).toEqual([]);
      await expect(call(guest, 'getMobilityOperation', { id: op })).rejects.toThrow('FORBIDDEN');
      await expect(call(guest, 'requestValetReturn', cmd, op)).rejects.toThrow('FORBIDDEN');
    }
    const verified = { ...proof(), visitId: visit.visitId };
    const residual = { ...guest, resource: id };
    evidence = verified;
    expect(await call(residual, 'getParkingSession', { id })).toEqual(result);
    await expect(call(residual, 'listParkingSessions')).rejects.toThrow('FORBIDDEN');
    await expect(call(residual, 'getMobilityOperation', { id: op })).rejects.toThrow('FORBIDDEN');
    await expect(call(residual, 'requestValetReturn', cmd)).rejects.toThrow('FORBIDDEN');
    for (const wrong of [{ ...verified, kind: 'PARKING_PAYMENT' as const }, { ...verified, version: 9 },
      { ...verified, openedAt: visit.startsAt }, { ...verified, expiresAt: start }, { ...verified, checkedOutAt: start }]) {
      evidence = wrong;
      await expect(call(residual, 'getParkingSession', { id })).rejects.toThrow('FORBIDDEN');
    }
    evidence = verified;
    await call(valet, 'returnValetVehicle', { id, expectedVersion: 2, pin: state.pin });
    expect(proof).toThrow('FORBIDDEN');
    await expect(call(residual, 'getParkingSession', { id })).rejects.toThrow('FORBIDDEN');
  });

  it('requires the exact private reader, scope, original visit, live service and immutable obligation', async () => {
    const { call, state, service } = setup();
    const { id, settlement } = await call(parking, 'openParkingSession', car);
    const resource = { ...request, visitId: visit.visitId, resourceId: id };
    const debt = { ...resource, obligationId: settlement.obligationId };
    expect(() => service.resolveActiveParking(resource, identity)).toThrow('FORBIDDEN');
    const early = checkout(id, state.now);
    state.now += 5000;
    await call(parking, 'requestParkingExit', { id, expectedVersion: 1, proof: { method: 'PLATE', observationId: 'out-car2' } });
    const query = checkout(id, state.now);
    const proof = service.resolveOutstandingParking(query, visitors);
    expect(proof).toEqual({ ...query, openedAt: query.checkedOutAt, expiresAt: visit.expiresAt, version: 2, open: true });
    expect(service.resolveActiveParking(resource, identity)).toEqual({ ...debt,
      openedAt: proof.openedAt, expiresAt: visit.expiresAt, version: 2 });
    expect(service.resolveParkingFunding(debt, finance)).toMatchObject({
      ...debt, state: 'PENDING', payer: 'VISITOR', cashPaise: 4000, feePaise: 5000, benefitPaise: 1000,
    });
    for (const field of ['tenant', 'campus', 'resource', 'resourceId', 'guestId', 'entitlementId', 'memberId', 'id']) {
      expect(() => service.resolveOutstandingParking({ ...query, [field]: 'wrong' }, visitors)).toThrow('FORBIDDEN');
    }
    for (const wrong of [early, { ...query, checkedOutAt: start }, { ...query, kind: 'ORDER' as const }]) {
      expect(() => service.resolveOutstandingParking(wrong, visitors)).toThrow('FORBIDDEN');
    }
    for (const wrong of [undefined, finance, { ...visitors, permissions: [] }, { ...visitors, shiftId: 'shift' }]) {
      expect(() => service.resolveOutstandingParking(query, wrong)).toThrow('FORBIDDEN');
    }
    expect(() => service.resolveParkingFunding({ ...debt, obligationId: 'wrong' }, finance)).toThrow('FORBIDDEN');
    service.applyFunding(north, { source: 'PARKING', id, obligationId: debt.obligationId, cashPaise: 4000, state: 'UNPAID' });
    expect(service.resolveParkingFunding(debt, finance)).toMatchObject({ state: 'UNPAID', version: 3 });
    state.now = Date.parse(visit.expiresAt);
    expect(() => service.resolveActiveParking(resource, identity)).toThrow('FORBIDDEN');
    expect(() => service.resolveParkingFunding(debt, finance)).toThrow('FORBIDDEN');
    expect(() => service.resolveOutstandingParking(query, visitors)).toThrow('FORBIDDEN');
    await expect(call(guest, 'getParkingSession', { id })).rejects.toThrow('FORBIDDEN');
    expect((await call(parking, 'getParkingSession', { id })).settlement.state).toBe('UNPAID');
  });

  it('withholds payment authority when the remaining balance is zero or already paid', async () => {
    for (const benefitPaise of [5000, 1000]) {
      const { call, state, service } = setup({ quote: () => ({ feePaise: 5000, benefitPaise }) });
      const { id, settlement } = await call(parking, 'openParkingSession', car);
      const query = checkout(id, state.now);
      await call(parking, 'requestParkingExit', { id, expectedVersion: 1, proof: { method: 'PLATE', observationId: 'out-car2' } });
      if (benefitPaise === 1000) service.applyFunding(north, { source: 'PARKING', id, obligationId: settlement.obligationId,
        cashPaise: 4000, state: 'SETTLED', receiptId: 'receipt' });
      expect(() => service.resolveOutstandingParking(query, visitors)).toThrow('FORBIDDEN');
    }
  });
});
