import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { createCampusSimulator } from '../../../services/partners/campus/index.mjs';
import { protocols } from './contract.ts';
import type { Ports, Provider } from './contract.ts';
import { exchanges, now, scope } from './scenarios.ts';

for (const provider of Object.keys(protocols) as Provider[]) {
  const samples: Record<string, { input: object; output: object }> = exchanges[provider];
  for (const [name, contract] of Object.entries(protocols[provider])) {
    test(`${provider}.${name} accepts its pair, exports JSON Schema and rejects extra data`, () => {
      for (const side of ['input', 'output'] as const) {
        const sample = samples[name][side];
        assert.deepEqual(contract[side].parse(sample), sample);
        assert.ok(z.toJSONSchema(contract[side]).$schema);
        assert.equal(contract[side].safeParse({ ...sample, rawCredential: 'synthetic' }).success, false);
      }
    });
  }
}

test('A1 / P1 same entitlement at parking, gate and turnstile, tenant and campus controls', () => {
  // The JS simulator's empty default infers never[]. Describe just this fixture's sites.
  type SiteFixture = (config: { campuses: { campusId: string }[] }) => ReturnType<typeof createCampusSimulator>;
  const createSiteFixture = createCampusSimulator as SiteFixture;
  const sim = createSiteFixture({ campuses: [{ campusId: 'north' }, { campusId: 'south' }] });
  const { access, parking } = sim.scope(scope);
  const { passId } = exchanges.access.provision.input;
  access.issue({ passId, kind: 'employee' });
  const scan = { ...scope, passId, sequence: 1, eventId: 'park', sessionId: 'park-1',
    type: 'entered', vehicleId: 'car-1', method: 'pass' };
  assert.equal(parking.sync(scan), 'applied');
  for (const other of [{ ...scope, tenantId: 'beta' }, { ...scope, campusId: 'south' }]) {
    const peer = sim.scope(other);
    assert.equal(peer.access.status(passId), 'unknown');
    assert.throws(() => peer.parking.sync(scan), /Scope mismatch/);
    assert.throws(() => peer.parking.sync({ ...scan, ...other }), /Inactive pass/);
  }
  for (const [i, medium] of ['ROTATING_QR', 'NFC', 'APPLE_WALLET', 'GOOGLE_WALLET'].entries()) {
    const event = { ...scope, eventId: 'event-' + i, passId, sequence: i + 1,
      format: medium.toLowerCase(), checkpoint: i % 2 ? 'turnstile' : 'gate' };
    assert.equal(access.syncEntry(event), 'applied');
    assert.equal(access.syncEntry(event), 'duplicate');
  }
  assert.equal(access.entries(passId).length, 4);
  access.revoke(passId);
  assert.throws(() => parking.sync({ ...scan, sessionId: 'park-2', eventId: 'park-again' }), /Inactive pass/);
  assert.equal(parking.session('park-2'), null);
});

test('A2 / A3 deny states carry no validation and no callback can supply a grant', () => {
  const { scan, passage, revoke } = protocols.access;
  for (const reason of ['EXPIRED', 'REVOKED', 'UNVERIFIED', 'FORBIDDEN']) {
    const decision = { decision: 'DENY', reason };
    scan.output.parse(decision);
    assert.equal(scan.output.safeParse({ ...decision, validationId: 'forged' }).success, false);
  }
  assert.equal(revoke.output.safeParse(exchanges.access.status.output).success, false);
  assert.equal(scan.input.safeParse({ ...exchanges.access.scan.input, role: 'SECURITY' }).success, false);
  assert.equal(passage.input.safeParse({ ...exchanges.access.passage.input, sequence: 0 }).success, false);
});

test('A2 reader outage, late retry, expiry and revocation invalidate an earlier success', () => {
  const { scan, provision } = exchanges.access;
  const expiry = Date.parse(provision.input.expiresAt);
  const decision = (clock: number, readerOnline: boolean, writer: 'ACTIVE' | 'REVOKED' | 'UNAVAILABLE') => {
    if (!readerOnline || writer === 'UNAVAILABLE') return { decision: 'DENY', reason: 'UNVERIFIED' };
    if (writer === 'REVOKED') return { decision: 'DENY', reason: 'REVOKED' };
    if (clock >= expiry) return { decision: 'DENY', reason: 'EXPIRED' };
    return scan.output;
  };
  for (const [time, ready, writer, expected] of [
    [expiry - 1, true, 'ACTIVE', 'ALLOW'],
    [expiry - 1, false, 'ACTIVE', 'UNVERIFIED'],
    [expiry - 1, true, 'UNAVAILABLE', 'UNVERIFIED'],
    [expiry - 1, true, 'REVOKED', 'REVOKED'],
    [expiry, true, 'ACTIVE', 'EXPIRED'],
  ] as const) {
    const result = protocols.access.scan.output.parse(decision(time, ready, writer));
    assert.equal(result.decision === 'ALLOW' ? result.decision : result.reason, expected);
  }
});

test('P2 / P3 authorisation is separate from passage, settlement and custody proof', () => {
  const { release, custody, identify } = protocols.parking;
  const pending = exchanges.parking.release;
  assert.equal(identify.output.safeParse({ result: 'NO_READ', vehicleId: 'car-1' }).success, false);
  assert.equal(release.input.safeParse({ ...pending.input, approval: { type: 'PENDING_EXCEPTION' } }).success, false);
  assert.equal(release.output.safeParse(exchanges.parking.session.output).success, false);
  assert.equal(custody.input.safeParse({ ...exchanges.parking.custody.input,
    action: { type: 'RETURN', pinVerified: true } }).success, false);
  assert.equal(protocols.parking.fastag.input.safeParse({ ...exchanges.parking.fastag.input,
    amountPaise: 0.5 }).success, false);
});

test('R1 both sides of a lost acknowledgement require distinct lookup results', () => {
  for (const { lookup } of [protocols.access, protocols.parking, protocols.ev]) {
    for (const status of ['NOT_RECEIVED', 'UNKNOWN', 'PENDING', 'REJECTED']) {
      lookup.output.parse({ status });
      assert.equal(lookup.output.safeParse({ status, resourceId: 'stale', version: 1 }).success, false);
    }
    assert.equal(lookup.output.safeParse({ status: 'COMMITTED' }).success, false);
  }
});

// Fixture assertions are acceptance oracles. They do not grant access, settle or route.
test('E1 / E2 interrupted reservation, final meter and settlement must match', () => {
  const { reserve, reservation, reading, settlement } = exchanges.ev;
  const last = reservation.output;
  const invoice = reading.input.snapshot;
  assert.ok(Date.parse(now) < Date.parse(reserve.output.expiresAt));
  assert.equal(protocols.ev.confirm.output.safeParse(reserve.output).success, false);
  type Snapshot = z.infer<typeof protocols.ev.reading.input>['snapshot'];
  const matches = (sample: Extract<Snapshot, { state: 'COMPLETED' }>) =>
    sample.version > last.version && Date.parse(sample.asOf) > Date.parse(last.asOf) &&
    sample.meterId === last.meterId && sample.startWh === last.startWh && sample.latestWh >= last.latestWh &&
    sample.tariffId === last.tariffId && sample.reservationId === last.reservationId &&
    sample.providerSessionId === last.providerSessionId && sample.providerSessionId === settlement.output.providerSessionId &&
    sample.invoiceId === settlement.output.invoiceId && sample.obligationId === settlement.output.obligationId &&
    sample.amountPaise === settlement.output.amountPaise;
  assert.ok(matches(invoice));
  for (const change of [{ version: 3 }, { asOf: now }, { latestWh: 5999 }, { meterId: 'other' },
    { providerSessionId: 'other' }, { amountPaise: 1 }, { obligationId: 'other' }]) {
    assert.equal(matches({ ...invoice, ...change }), false);
  }
});

test('M1 / M2 manual landmark route crosses buildings and floors only on approved edges', () => {
  const { input, output } = exchanges.maps.route;
  const [walk, elevator] = output.legs;
  const places = new Map([['lobby', 'A/G'], ['lift', 'B/G'], ['meeting', 'B/2']]);
  const graph = new Map([
    ['walk', { from: 'lobby', to: 'lift', open: true, stepFree: true, guest: true }],
    ['elevator', { from: 'lift', to: 'meeting', open: true, stepFree: true, guest: true }],
    ['closed', { from: 'lift', to: 'meeting', open: false, stepFree: true, guest: true }],
    ['stairs', { from: 'lift', to: 'meeting', open: true, stepFree: false, guest: true }],
    ['restricted', { from: 'lift', to: 'meeting', open: true, stepFree: true, guest: false }],
  ]);
  const accepts = (legs: typeof output.legs, version: number) =>
    version === input.mapVersion && legs[0]?.from.locationId === input.fromLocationId &&
    legs.at(-1)?.to.locationId === input.toLocationId &&
    legs.every(({ edgeId, from, to }, i) => {
      const edge = graph.get(edgeId);
      return edge?.open && edge.guest && (!input.stepFree || edge.stepFree) &&
        edge.from === from.locationId && edge.to === to.locationId &&
        (i === 0 || legs[i - 1].to.locationId === edge.from) &&
        [from, to].every(place => places.get(place.locationId) === place.buildingId + '/' + place.floorId);
    });
  assert.ok(accepts([walk, elevator], 7));
  assert.equal(accepts([walk, elevator], 6), false);
  for (const edgeId of ['closed', 'stairs', 'restricted']) {
    assert.equal(accepts([walk, { ...elevator, edgeId }], 7), false);
  }
  assert.equal(accepts([walk, { ...elevator, to: { ...elevator.to, floorId: '99' } }], 7), false);
  assert.equal(protocols.maps.route.output.safeParse({ ...output, legs: [{ ...walk, to: {
    locationId: 'lift', buildingId: 'B',
  } }] }).success, false);
  assert.equal(protocols.maps.route.output.safeParse({ state: 'NO_ROUTE', legs: [walk] }).success, false);
});

test('R1 / P2 staffed release loses its acknowledgement across a simulated shift change', async () => {
  type Lane = Pick<Ports<'parking'>, 'release' | 'lookup'>;
  type Operator = Parameters<Lane['lookup']>[0];
  const permission = 'mobility.releaseParking';
  const status = 'mobility.getMobilityOperation';
  const original: Operator = {
    binding: { ...scope, environment: 'SIMULATION', accountId: 'lanes', interfaceVersion: 'fixture-1' },
    correlationId: 'trace-1',
    authority: { principal: 'staff-1', grantId: 'grant-1', grantVersion: 1, shiftId: 'shift-1',
      tenant: scope.tenantId, campus: scope.campusId, resource: 'lane-1', role: 'ATTENDANT',
      sessionId: 'staff-session-1', permissions: [permission, status] },
  };
  const incoming: Operator = { ...original, authority: { ...original.authority, principal: 'staff-2',
    sessionId: 'staff-session-2', grantId: 'grant-2', shiftId: 'shift-2', permissions: [status] } };
  const denied = { ok: false, error: { code: 'FORBIDDEN', retry: 'NEVER', correlationId: 'trace-1',
    message: 'No current duty for this lane.' } } as const;

  // Both failures look identical to the tablet. Only the simulated operator knows what committed.
  for (const failurePoint of ['beforeReceipt', 'afterCommit']) {
    let duty = original;
    const releases: string[] = [];
    const current = (context: Operator) => context.binding.environment === 'SIMULATION' &&
      isDeepStrictEqual(context.binding, original.binding) && isDeepStrictEqual(context.authority, duty.authority);
    const lane: Lane = {
      async release(context, input) {
        if (!current(context) || !duty.authority.permissions.includes(permission)) return denied;
        assert.deepEqual(protocols.parking.release.input.parse(input), exchanges.parking.release.input);
        if (failurePoint === 'afterCommit') releases.push(context.operationId);
        return { ok: false, error: { code: 'UNKNOWN_OUTCOME', retry: 'LOOKUP',
          correlationId: context.correlationId, message: 'Check release status.' } };
      },
      async lookup(context, { operationId }) {
        if (!current(context) || !duty.authority.permissions.includes(status)) return denied;
        return { ok: true, value: releases.includes(operationId) ? exchanges.parking.lookup.output
          : { status: 'NOT_RECEIVED' } };
      },
    };
    const reference = exchanges.parking.lookup.input;
    const result = await lane.release({ ...original, ...reference }, exchanges.parking.release.input);
    assert.ok(!result.ok && result.error.retry === 'LOOKUP');
    duty = incoming;
    assert.deepEqual(await lane.lookup(original, reference), denied);
    assert.deepEqual(await lane.release({ ...incoming, ...reference }, exchanges.parking.release.input), denied);
    for (const change of [{ tenant: 'beta' }, { campus: 'south' }, { resource: 'lane-2' }, { role: 'SECURITY' },
      { grantVersion: 0 }, { shiftId: 'expired' }, { principal: 'staff-3' }]) {
      const context = { ...incoming, authority: { ...incoming.authority, ...change } };
      assert.deepEqual(await lane.lookup(context, reference), denied);
    }
    for (const change of [{ accountId: 'other' }, { environment: 'LIVE' as const }, { interfaceVersion: 'old' }]) {
      const context = { ...incoming, binding: { ...incoming.binding, ...change } };
      assert.deepEqual(await lane.lookup(context, reference), denied);
    }
    const recovered = await lane.lookup(incoming, reference);
    assert.ok(recovered.ok);
    assert.equal(recovered.value.status, failurePoint === 'afterCommit' ? 'COMMITTED' : 'NOT_RECEIVED');
    assert.equal(releases.length, failurePoint === 'afterCommit' ? 1 : 0);
  }
});
