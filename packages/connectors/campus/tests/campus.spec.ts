import { expect, it, vi } from 'vitest';
import type { Authority } from '@rmz/contracts/core';
import { exchanges, now } from '../../../../specs/integrations/campus/scenarios.ts';
import {
  createCampusAdapter, createCampusSimulator, type Binding, type Fixture,
  type LiveOptions, type Packet, type SimulatorOptions,
} from '../src/index.ts';

const { access, parking, ev, maps } = exchanges;
const start = Date.parse(now);
const key = (id: string) => 'opaque-operation-abcdef-' + id;
function binding(accountId: string, tenantId = 'alpha', campusId = 'north'): Binding {
  return { accountId, tenantId, campusId, interfaceVersion: 'fixture-1', environment: 'SIMULATION' };
}
const readers = binding('reader-ops');
const lanes = binding('lanes');
const chargers = binding('chargers');
const graph = binding('graph');
function context(target: Binding, changes: Partial<Authority> = {}) {
  const authority: Authority = {
    tenant: target.tenantId, campus: target.campusId, principal: 'operator-1', grantId: 'grant-1',
    grantVersion: 1, sessionId: 'session-1', resource: 'lane-1', role: 'parking', shiftId: 'shift-1',
    permissions: ['campus-test'], ...changes,
  };
  return { binding: target, authority, correlationId: 'trace-1' };
}
function command(ctx: ReturnType<typeof context>, op: string) {
  return { ...ctx, operationId: key(op) };
}
const issuer = context(readers, { role: 'guard', resource: 'gate-1' });
const attendant = context(lanes);
const employee = context(chargers, { role: 'employee', principal: 'employee-1' });
const guest = context(graph, { role: 'visitor' });

function operator(target = chargers): Fixture {
  return { provider: 'ev', binding: target, ev: {
    slots: ev.availability.output.slots, holdMs: 300_000, settlements: [ev.settlement.output],
  } };
}
function carPark(): Extract<Fixture, { provider: 'parking' }> {
  const expiresAt = '2027-01-05T03:20:00Z';
  return { provider: 'parking', binding: lanes, parking: {
    poolId: 'pool-1', inventory: parking.inventory.output, fixed: [],
    validations: [{ validationId: 'validation-parking', vehicleId: 'car-1', expiresAt }],
    readings: [{ laneId: 'lane-1', readRef: 'read-2', method: 'FASTAG', expiresAt,
      result: { result: 'MATCH', vehicleId: 'car-1', observationId: 'exit-1' } }],
    handovers: [{ sessionId: 'park-1', handoverId: 'handover-1', to: 'operator-2' }],
    returns: [{ sessionId: 'park-1', returnAuthorisationId: 'return-1' }],
    bills: [{ sessionId: 'park-1', quote: parking.quote.output, approval: parking.release.input.approval,
      obligationId: 'due-1', attemptId: 'attempt-1', duePaise: 4000 }],
  } };
}
const gate: Fixture = { provider: 'access', binding: readers, readers: [{
  credentialId: 'cred-1', readerId: 'gate-1', presentationRef: 'demo-ref-1', policyRef: 'policy-1',
  purpose: 'GATE', direction: 'IN', kind: 'EMPLOYEE',
}] };
function building(): Extract<Fixture, { provider: 'maps' }> {
  return { provider: 'maps', binding: graph, maps: {
    mapVersion: 7, locations: [...maps.destinations.output.locations,
      { ...maps.route.output.legs[0].to, kind: 'LANDMARK' },
      { locationId: 'restricted', buildingId: 'B', floorId: '2', kind: 'ROOM' }],
    policies: [{ role: 'visitor', policyRef: 'guest-visit-1', locations: ['lobby', 'lift', 'meeting'] }],
    edges: [
      { edgeId: 'closed', from: 'lobby', to: 'meeting', open: false, stepFree: true },
      { edgeId: 'stairs', from: 'lobby', to: 'meeting', open: true, stepFree: false },
      { edgeId: 'staff', from: 'lobby', to: 'restricted', open: true, stepFree: true },
      { edgeId: 'walk', from: 'lobby', to: 'lift', open: true, stepFree: true },
      { edgeId: 'elevator', from: 'lift', to: 'meeting', open: true, stepFree: true },
    ],
  } };
}
function simulation(fixtures: Fixture[], options: Partial<SimulatorOptions> = {}) {
  return createCampusSimulator({ fixtures, authorize: actor => actor.permissions.includes('campus-test'),
    now: () => start, ...options });
}
const ok = (value: unknown) => ({ ok: true, value });
const denied = (code = 'FORBIDDEN') => ({ ok: false, error: { code } });

it.each(['ROTATING_QR', 'NFC', 'APPLE_WALLET', 'GOOGLE_WALLET'] as const)('one %s validation per passage', async medium => {
  const { access: port } = simulation([gate]);
  const issue = { ...access.provision.input, medium };
  const scan = { ...access.scan.input, medium };
  expect(await port.provision(command(issuer, 'issue'), issue)).toEqual(ok(access.provision.output));
  const result = await port.scan(issuer, scan);
  if (!result.ok || result.value.decision !== 'ALLOW') throw new Error('missing validation');
  const passage = { ...access.passage.input, validationId: result.value.validationId };
  expect(await port.passage(issuer, passage)).toEqual(ok(access.passage.output));
  expect(await port.passage(issuer, passage)).toMatchObject(ok({ result: 'DUPLICATE' }));
  expect(await port.passage(issuer, { ...passage, eventId: 'new-event' })).toMatchObject(ok({ result: 'DUPLICATE' }));
  expect(await port.passage(issuer, { ...passage, eventId: 'changed', passageId: 'other' })).toMatchObject(ok({ result: 'REVIEW' }));
  expect(await port.scan(issuer, scan)).toMatchObject(ok({ decision: 'DENY' }));
  expect(await port.revoke(command(issuer, 'revoke'), access.revoke.input)).toEqual(ok(access.revoke.output));
  expect(await port.status(issuer, access.status.input)).toEqual(ok(access.revoke.output));
  expect(await port.scan(issuer, scan)).toMatchObject(ok({ reason: 'REVOKED' }));
});
it('expires credentials, denies forged readers and rejects changed event IDs or accounts', async () => {
  let clock = start;
  const { access: port } = simulation([gate], { now: () => clock });
  await port.provision(command(issuer, 'issue'), access.provision.input);
  expect(await port.scan(issuer, { ...access.scan.input, accountId: 'other' })).toMatchObject(denied());
  expect(await port.scan(issuer, { ...access.scan.input, readerId: 'other', eventId: 'wrong' })).toMatchObject(ok({ decision: 'DENY' }));
  expect(await port.scan(issuer, access.scan.input)).toMatchObject(ok({ decision: 'ALLOW' }));
  expect(await port.scan(issuer, { ...access.scan.input, sequence: 3 })).toMatchObject(denied('IDEMPOTENCY_CONFLICT'));
  clock += 300_000;
  expect(await port.scan(issuer, access.scan.input)).toMatchObject(ok({ reason: 'EXPIRED' }));
});

it('falls back from plate to pass and keeps release, passage and funding separate', async () => {
  const { parking: port } = simulation([carPark()]);
  expect(await port.identify(attendant, parking.identify.input)).toEqual(ok({ result: 'NO_READ' }));
  expect(await port.identify(attendant, { ...parking.identify.input, readRef: 'read-2', method: 'FASTAG' }))
    .toMatchObject(ok({ result: 'MATCH' }));
  expect(await port.inventory(attendant, parking.inventory.input)).toEqual(ok({
    ...parking.inventory.output, asOf: new Date(start).toISOString(),
  }));
  const req = command(attendant, 'claim');
  expect(await port.claim(req, parking.claim.input)).toEqual(ok(parking.claim.output));
  expect(await port.claim(command(attendant, 'other'), { ...parking.claim.input, vehicleId: 'car-2', sessionId: 'other' }))
    .toMatchObject(denied('CONFLICT'));
  expect(await port.quote(attendant, parking.quote.input)).toEqual(ok(parking.quote.output));
  expect(await port.exit(attendant, parking.exit.input)).toMatchObject(denied('CONFLICT'));
  const exit = { ...parking.release.input, expectedVersion: 1 };
  expect(await port.release(command(attendant, 'release'), exit)).toMatchObject(ok({ state: 'EXIT_AUTHORISED' }));
  expect(await port.exit(attendant, parking.exit.input)).toEqual(ok(parking.exit.output));
  expect(await port.exit(attendant, parking.exit.input)).toMatchObject(ok({ result: 'DUPLICATE' }));
  expect(await port.exit(attendant, { ...parking.exit.input, laneId: 'other' })).toMatchObject(denied('IDEMPOTENCY_CONFLICT'));
  expect(await port.claim(req, parking.claim.input)).toEqual(ok(parking.claim.output));
  expect(await port.session(attendant, parking.session.input)).toMatchObject(ok({ state: 'EXITED' }));
  expect(await port.inventory(attendant, parking.inventory.input)).toMatchObject(ok({ flexibleUsed: 0 }));
  expect(await port.fastag(attendant, parking.fastag.input)).toEqual(ok(parking.fastag.output));
  expect(await port.fastag(attendant, { ...parking.fastag.input, eventId: 'older', sequence: 1, state: 'FAILED' }))
    .toMatchObject(ok({ result: 'REVIEW' }));
  expect(await port.fastagStatus(attendant, parking.fastagStatus.input)).toEqual(ok(parking.fastagStatus.output));
});
it('checks fixed assignments and requires explicit handover and a verified return reference', async () => {
  const fixture = carPark();
  fixture.parking.inventory = { ...fixture.parking.inventory, fixedQuota: 1,
    bays: [{ ...fixture.parking.inventory.bays[0], pool: 'FIXED' }] };
  fixture.parking.fixed.push({ vehicleId: 'car-1', bayId: 'bay-1' });
  const { parking: port } = simulation([fixture]);
  const operator = context(lanes, { role: 'valet' });
  const next = context(lanes, { role: 'valet', principal: 'operator-2', shiftId: 'shift-2' });
  const first = { ...parking.claim.input, mode: 'VALET' as const };
  expect(await port.claim(command(operator, 'foreign'), { ...first, vehicleId: 'other' })).toMatchObject(denied());
  expect(await port.claim(command(operator, 'claim'), first)).toMatchObject(ok({ state: 'IN_CUSTODY' }));
  const base = { sessionId: 'park-1', expectedVersion: 1 };
  await port.custody(command(operator, 'request'), { ...base, action: { type: 'REQUEST_RETURN' } });
  const pickup = { ...base, expectedVersion: 2, action: parking.custody.input.action };
  expect(await port.custody(command(next, 'early'), pickup)).toMatchObject(denied());
  expect(await port.custody(command(next, 'handover'), { ...pickup, action: {
    type: 'ACCEPT_TRANSFER', handoverId: 'handover-1',
  } })).toMatchObject(ok({ version: 3 }));
  expect(await port.custody(command(next, 'wrong'), { ...pickup, expectedVersion: 3, action: {
    type: 'RETURN', returnAuthorisationId: 'wrong',
  } })).toMatchObject(denied());
  expect(await port.custody(command(next, 'return'), { ...pickup, expectedVersion: 3 })).toMatchObject(ok({ state: 'RETURNED' }));
});

it('arbitrates the final slot across tenants, isolates bookings and expires by server time', async () => {
  let clock = start;
  const beta = binding('chargers', 'beta');
  const south = binding('chargers', 'alpha', 'south');
  const other = context(beta, { role: 'employee' });
  const { ev: port } = simulation([operator(), operator(beta), operator(south)], { now: () => clock });
  expect(await port.availability(employee, ev.availability.input)).toEqual(ok({
    ...ev.availability.output, asOf: new Date(start).toISOString(),
  }));
  const race = await Promise.all([employee, other, context(south)].map(ctx =>
    port.reserve(command(ctx, 'reserve'), ev.reserve.input)));
  expect(race.map(r => r.ok)).toEqual([true, false, true]);
  expect(await port.reservation(other, ev.reservation.input)).toMatchObject(denied('NOT_FOUND'));
  expect(await port.reservation(context(chargers, { role: 'employee' }), ev.reservation.input)).toMatchObject(denied());
  expect(await port.availability(other, ev.availability.input)).toMatchObject(ok({ slots: [{ available: false }] }));
  clock += 300_000;
  expect(await port.confirm(command(employee, 'confirm'), ev.confirm.input)).toMatchObject(denied('EXPIRED'));
  expect(await port.reserve(command(other, 'stale'), ev.reserve.input)).toMatchObject(denied('VERSION_CONFLICT'));
  expect(await port.reserve(command(other, 'retry'), { ...ev.reserve.input, expectedVersion: 8 })).toMatchObject(ok({ state: 'HELD' }));
  expect(await port.cancel(command(other, 'cancel'), { reservationId: 'ev-1', expectedVersion: 1 })).toMatchObject(ok({ state: 'CANCELLED' }));
});
it('quarantines stale and mismatched readings before matching the statement', async () => {
  let clock = start;
  const { ev: port } = simulation([operator()], { now: () => clock });
  await port.reserve(command(employee, 'reserve'), ev.reserve.input);
  expect(await port.confirm(command(employee, 'confirm'), ev.confirm.input)).toEqual(ok(ev.confirm.output));
  const e = ev.reading.input;
  clock = Date.parse(e.occurredAt);
  const meter = ev.reservation.output;
  const first = { ...e, sequence: 3, eventId: 'read-3', snapshot: {
    ...meter, state: 'CHARGING' as const, asOf: '2027-01-05T04:29:00Z', latestWh: 5500, version: 3,
  } };
  expect(await port.reading(employee, first)).toMatchObject(ok({ result: 'APPLIED' }));
  expect(await port.reading(employee, { ...e, sequence: 4, eventId: 'tampered', snapshot: { ...meter, meterId: 'bad' } }))
    .toMatchObject(ok({ result: 'REVIEW' }));
  expect(await port.reading(employee, { ...e, sequence: 4, eventId: 'read-4', snapshot: meter }))
    .toMatchObject(ok({ result: 'APPLIED' }));
  expect(await port.reservation(employee, ev.reservation.input)).toEqual(ok(meter));
  expect(await port.reading(employee, e)).toEqual(ok(ev.reading.output));
  expect(await port.reading(employee, e)).toMatchObject(ok({ result: 'DUPLICATE' }));
  expect(await port.reading(employee, { ...first, eventId: 'late' })).toMatchObject(ok({ result: 'REVIEW' }));
  expect(await port.settlement(employee, ev.settlement.input)).toEqual(ok(ev.settlement.output));
});

it('routes only via the current approved graph, audience, floors and accessible links', async () => {
  const { maps: port } = simulation([building()]);
  expect(await port.route(guest, maps.route.input)).toEqual(ok(maps.route.output));
  expect(await port.route(guest, { ...maps.route.input, stepFree: false })).toMatchObject(ok({ legs: [{ edgeId: 'stairs' }] }));
  expect(await port.route(guest, { ...maps.route.input, toLocationId: 'restricted' })).toEqual(ok({ state: 'NO_ROUTE' }));
  expect(await port.route(guest, { ...maps.route.input, mapVersion: 6 })).toMatchObject(denied('VERSION_CONFLICT'));
  expect(await port.destinations(context(graph), maps.destinations.input)).toMatchObject(denied());
  expect(JSON.stringify(await port.destinations(guest, maps.destinations.input))).not.toContain('restricted');
  const seed = building();
  seed.maps.edges[4].open = false;
  expect(await simulation([seed]).maps.route(guest, maps.route.input)).toEqual(ok({ state: 'NO_ROUTE' }));
  seed.maps.locations.pop();
  expect(() => simulation([seed])).toThrow('INVALID_INPUT');
});

it.each(['BEFORE_RECEIPT', 'AFTER_COMMIT'] as const)('requires status after %s and handover', async failure => {
  let active = 'operator-1';
  const fault = vi.fn((p: Packet) => p.action === 'parking.claim' ? failure : undefined);
  const { parking: port } = simulation([carPark()], { fault, authorize: actor => actor.principal === active });
  const req = command(attendant, 'claim');
  for (const result of await Promise.all([port.claim(req, parking.claim.input), port.claim(req, parking.claim.input)])) {
    expect(result).toMatchObject({ ok: false, error: { code: 'UNKNOWN_OUTCOME', retry: 'LOOKUP' } });
  }
  expect(fault).toHaveBeenCalledTimes(1);
  expect(await port.claim(req, { ...parking.claim.input, vehicleId: 'car-2' })).toMatchObject(denied('IDEMPOTENCY_CONFLICT'));
  active = 'operator-2';
  const ref = { operationId: req.operationId };
  expect(await port.lookup(attendant, ref)).toMatchObject(denied());
  const incoming = context(lanes, { principal: active, shiftId: 'shift-2' });
  expect(await port.lookup(incoming, ref)).toMatchObject(ok({ status: failure === 'BEFORE_RECEIPT' ? 'NOT_RECEIVED' : 'COMMITTED' }));
  expect(await port.claim(req, parking.claim.input)).toMatchObject(denied());
});

const live: Binding = { ...readers, environment: 'LIVE' };
const handle = context(live, { role: 'guard', resource: 'gate-1' });
const response = ({ binding, action, correlationId }: Packet, output: unknown) => ({ binding, action, correlationId, output });
function liveProvider(overrides: Partial<LiveOptions> = {}) {
  return createCampusAdapter({
    bindings: [{ provider: 'access', binding: live }], authorize: () => true, timeoutMs: 100,
    verifyCallback: () => false, transport: async p => response(p, access.status.output), ...overrides,
  });
}
it('refuses simulation bindings in live configuration, missing duty and unverified callbacks', async () => {
  expect(() => liveProvider({ bindings: [{ provider: 'access', binding: readers }] })).toThrow('INVALID_INPUT');
  expect(() => simulation([{ ...gate, binding: live }])).toThrow('INVALID_INPUT');
  const transport = vi.fn(async (p: Packet) => response(p, access.status.output));
  const { access: port } = liveProvider({ transport });
  for (const target of [{ ...live, campusId: 'wrong' }, { ...live, tenantId: 'wrong' },
    { ...live, accountId: 'wrong' }, { ...live, interfaceVersion: 'old' }]) {
    expect(await port.status(context(target), access.status.input)).toMatchObject(denied());
  }
  expect(await port.status(context(live, { tenant: 'other' }), access.status.input)).toMatchObject(denied());
  expect(await port.status(context(live, { shiftId: undefined }), access.status.input)).toMatchObject(denied());
  expect(await port.scan(handle, { ...access.scan.input, environment: 'LIVE' })).toMatchObject(denied());
  expect(await port.provision({ ...handle, operationId: 'short' }, access.provision.input)).toMatchObject(denied('INVALID_INPUT'));
  expect(transport).not.toHaveBeenCalled();
  expect(await port.status(handle, access.status.input)).toEqual(ok(access.status.output));
  expect(transport.mock.calls[0][0]).not.toHaveProperty('authority');
});
it('fails closed for late, invalid or wrong-resource replies and stale authority', async () => {
  for (const transport of [
    async (p: Packet) => ({ ...response(p, access.status.output), correlationId: 'wrong' }),
    async (p: Packet) => response(p, { ...access.status.output, credentialId: 'foreign' }),
    async (p: Packet) => response(p, { ...access.status.output, secret: 'private' }),
    async () => { throw new Error('private'); },
  ]) {
    const result = await liveProvider({ transport }).access.status(handle, access.status.input);
    expect(result).toMatchObject(denied('UNAVAILABLE'));
    expect(JSON.stringify(result)).not.toContain('private');
  }
  let current = true;
  const port = liveProvider({ authorize: () => current, transport: async packet => {
    current = false;
    return response(packet, access.status.output);
  } });
  expect(await port.access.status(handle, access.status.input)).toMatchObject(denied());
});
it('bounds a silent transport and never retries an uncertain command', async () => {
  const transport = vi.fn(async () => new Promise<never>(() => {}));
  const port = liveProvider({ timeoutMs: 10, transport });
  const request = command(handle, 'provision');
  for (let i = 0; i < 2; i++) {
    expect(await port.access.provision(request, access.provision.input)).toMatchObject(denied('UNKNOWN_OUTCOME'));
  }
  expect(transport).toHaveBeenCalledTimes(1);
});

it('binds recovery to the original lane and rejects stale session replies after commit', async () => {
  let current = 'operator-1';
  const replacement = context(lanes, { principal: 'operator-2', shiftId: 'shift-2' });
  const port = simulation([carPark()], {
    authorize: actor => actor.principal === current,
    waitForReply: async () => { current = 'operator-2'; },
  }).parking;
  const req = command(attendant, 'lost-release');
  expect(await port.claim(req, parking.claim.input)).toMatchObject(denied());
  const lookup = { operationId: req.operationId };
  const wrongLane = context(lanes, { ...replacement.authority, resource: 'lane-2' });
  expect(await port.lookup(wrongLane, lookup)).toMatchObject(denied());
  expect(await port.lookup(replacement, lookup)).toEqual(ok({ status: 'COMMITTED', resourceId: 'park-1', version: 1 }));
  const rejected = command(replacement, 'rejected');
  expect(await port.claim(rejected, parking.claim.input)).toMatchObject(denied('CONFLICT'));
  expect(await port.lookup(replacement, { operationId: rejected.operationId })).toEqual(ok({ status: 'REJECTED' }));
});

it('checks authenticated, scoped responses for each family without vendor I/O', async () => {
  const targets = [readers, lanes, chargers, graph].map(target => ({ ...target, environment: 'SANDBOX' as const }));
  const [reader, lane, charger, map] = targets;
  const adapter = liveProvider({
    bindings: [{ provider: 'access', binding: reader }, { provider: 'parking', binding: lane },
      { provider: 'ev', binding: charger }, { provider: 'maps', binding: map }],
    verifyCallback: p => p.action === 'access.scan',
    transport: async p => {
      switch (p.action) {
        case 'access.scan': return response(p, access.scan.output);
        case 'parking.quote': return response(p, parking.quote.output);
        case 'ev.reserve': return response(p, ev.reserve.output);
        case 'maps.route': return response(p, maps.route.output);
        default: throw new Error('Unexpected action');
      }
    },
  });
  expect(await adapter.access.scan(context(reader, issuer.authority), { ...access.scan.input, environment: 'SANDBOX' }))
    .toEqual(ok(access.scan.output));
  expect(await adapter.parking.quote(context(lane), parking.quote.input)).toEqual(ok(parking.quote.output));
  expect(await adapter.ev.reserve(command(context(charger, employee.authority), 'hold'), ev.reserve.input))
    .toEqual(ok(ev.reserve.output));
  const requester = context(map, guest.authority);
  expect(await adapter.maps.route(requester, maps.route.input)).toEqual(ok(maps.route.output));
  expect(await adapter.maps.route(requester, { ...maps.route.input, toLocationId: 'other' })).toMatchObject(denied('UNAVAILABLE'));
});

it('normalises definitive errors without exposing remote messages and rejects unbound declines', async () => {
  for (const correlationId of ['trace-1', 'wrong']) {
    const port = liveProvider({ transport: async ({ action, binding, correlationId: trace }) => ({
      action, binding, correlationId: trace, error: {
        code: 'CONFLICT', retry: 'NEVER', message: 'private failure', correlationId,
      },
    }) });
    const result = await port.access.provision(command(handle, 'decline'), access.provision.input);
    expect(result).toMatchObject(denied(correlationId === 'wrong' ? 'UNKNOWN_OUTCOME' : 'CONFLICT'));
    expect(JSON.stringify(result)).not.toContain('private');
  }
});

it('rejects overlapping slot IDs for the same physical charger and refuses production simulation', () => {
  const seed = operator();
  if (seed.provider !== 'ev') throw new Error('Expected EV fixture');
  const slot = seed.ev.slots[0];
  seed.ev.slots = [slot, { ...slot, slotId: 'overlap' }];
  expect(() => simulation([seed])).toThrow('INVALID_INPUT');
  vi.stubEnv('NODE_ENV', 'production');
  try {
    expect(() => simulation([gate])).toThrow('FORBIDDEN');
  } finally {
    vi.unstubAllEnvs();
  }
});
