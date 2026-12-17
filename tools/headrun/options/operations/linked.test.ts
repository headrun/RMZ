import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import type { Authority } from '@rmz/contracts';
import { instantiate } from '../../../../packages/platform-runtime/src/registry.ts';
import { withDatabases } from '../../../../tests/postgres/harness.ts';
import { assigned, assignmentMatches, employeeAssignments, grants } from '../../runtime/grants.ts';
import type { FixtureContext } from '../../runtime/types.ts';
import { prepareGuestLink, visitForParkingEntry, visitorCurrent, type PilotVisit } from '../../visits/index.ts';
import { call, privateDb } from '../commerce/common.ts';
import { operationsOptions, seedOperations } from '../operations.ts';
import { iso, site } from './site.ts';
import { parking, visitVehicle, visitVehicleId } from './vehicles.ts';

const visits = 'visitors-and-parcels';
const workplace = 'workplace-services';
const forbidden = { code: 'FORBIDDEN' };
const session = (portal: string) => ({ portal, sessionId: randomUUID(), expiresAtMs: Date.now() + 600_000,
  mfaVerified: false });

test('Same-label linked guests get separate parking observations, claims and return receipts', async () => {
  await withDatabases([visits, workplace], async db => {
    const stores = {
      [visits]: { pool: db[visits].pool, key: randomBytes(32) },
      [workplace]: { pool: db[workplace].pool, key: randomBytes(32) },
    };
    const rows = employeeAssignments({
      ...site, principal: randomUUID(), employmentId: randomUUID(), grantId: randomUUID(),
      grantVersion: 1, grantStartsAtMs: Date.now() - 1_000, level: 2,
    });
    const host = { ...rows.find(row => row.resource === 'tower-a')!, sessionId: randomUUID() };
    const scoped: FixtureContext['assigned'] = (actor, permission) => assigned(actor, permission) ||
      rows.some(row => assignmentMatches(row, actor, permission));
    function context(actor: Authority, visitor?: PilotVisit): FixtureContext {
      return {
        current: candidate => isDeepStrictEqual(actor, candidate), assigned: scoped, visitor,
        visitorAuthority: () => actor.role === 'visitor' ? actor : undefined,
        employee: (principal, resource) => rows.find(row => row.principal === principal &&
          (!resource || row.resource === resource)),
      };
    }
    const options = operationsOptions(context(host));
    const invitations = await instantiate(visits, options[visits], privateDb(stores[visits], host));
    async function invite() {
      const invitation = await call(invitations, host, 'createVisit', {
        startsAt: iso(Date.now() - 1_000), endsAt: iso(Date.now() + 600_000), invitationId: randomUUID(),
        meetingPlaceId: 'lobby-a', guests: [{ guestId: 'guest-012', channel: 'EMAIL' }],
      }, randomUUID());
      const target = { id: invitation.id, memberId: invitation.members[0].memberId };
      const link = await prepareGuestLink(options, stores, scoped, host, target);
      assert(link);
      const login = { ...session('visitor'), role: 'visitor', principal: link.guestId, guestLink: link };
      const visit = await seedOperations(options, stores, scoped, link, login.sessionId);
      assert(visit?.matchedItemId);
      const [primary, tower] = grants(login, visit).map(grant => grant.authority);
      const guest = await instantiate(workplace, operationsOptions(context(tower, visit))[workplace],
        privateDb(stores[workplace], tower));
      const vehicleId = visitVehicleId(visit.memberId);
      assert(vehicleId);
      return { guest, primary, tower, visit, vehicleId, target, itemId: visit.matchedItemId };
    }
    const first = await invite(), second = await invite();
    assert.equal(first.tower.principal, second.tower.principal);
    assert.notEqual(first.vehicleId, second.vehicleId);
    assert.notEqual(first.itemId, second.itemId);
    const staff = grants(session('parking-valet'))[0].authority;
    const lane = context(staff, first.visit);
    const adapter = operationsOptions(lane).mobility;
    const observation = (vehicleId: string, direction = 'entry') =>
      ({ method: 'PLATE' as const, observationId: direction + '-' + vehicleId.slice('vehicle-'.length) });
    const entry = observation(first.vehicleId);
    const source = visitForParkingEntry(lane);
    assert(source);
    const car = adapter.supplement!(parking)!.vehicles.find(vehicle => vehicle.id === first.vehicleId);
    assert(car && car.owner === first.tower.principal && car.payer === 'VISITOR');
    assert.equal(car.plateHint, '••' + first.vehicleId.slice(-6).toUpperCase());
    assert.deepEqual(adapter.identify!(parking, entry)?.visit, source);
    assert.equal(adapter.identify!(parking, observation(second.vehicleId)), undefined);
    assert.equal(adapter.identify!(parking, observation('vehicle-guest')), undefined);
    assert.equal(adapter.identify!(parking, observation(first.vehicleId, 'exit')), undefined);
    assert.equal(adapter.identify!(parking, { ...entry, observationId: entry.observationId + '-' + '-'.repeat(36) }), undefined);
    assert.equal(adapter.identify!({ ...parking, campus: 'other' }, entry), undefined);
    assert.equal(visitVehicle(source, Date.parse(source.expiresAt)), undefined);
    assert.equal(visitVehicle(source, Date.parse(source.startsAt) - 1), undefined);
    assert.equal(visitVehicle({ ...source, resource: 'elsewhere' }, Date.now()), undefined);
    assert.equal(visitVehicle({ ...source, holder: 'guest-251' }, Date.now()), undefined);
    const copied = operationsOptions(context(staff, structuredClone(first.visit))).mobility;
    assert.equal(copied.identify!(parking, entry), undefined);
    assert.equal(copied.eligible!(parking, first.vehicleId), false);
    const own = operationsOptions(context(first.primary, first.visit)).mobility;
    assert.equal(own.eligible!(parking, first.vehicleId), true);
    assert.equal(own.eligible!(parking, second.vehicleId), false);

    const claimInput = { itemId: first.itemId, ownership: 'Synthetic ownership detail' };
    await assert.rejects(call(second.guest, second.tower, 'createItemClaim', claimInput, randomUUID()), forbidden);
    const claim = await call(first.guest, first.tower, 'createItemClaim', claimInput, randomUUID());
    const id = claim.id;
    await assert.rejects(call(second.guest, second.tower, 'getItemClaim', { id }), forbidden);
    const [desk, relief] = grants(session('front-office')).map(grant => grant.authority);
    const front = (operator: Authority) => instantiate(workplace, operationsOptions(context(operator))[workplace],
      privateDb(stores[workplace], operator));
    const service = await front(desk);
    const held = await call(service, desk, 'getWorkplaceItem', { id: first.itemId });
    const decision = { id, expectedVersion: claim.version, decision: 'VERIFY' as const };
    await assert.rejects(call(service, desk, 'reviewItemClaim', { ...decision,
      decisionRef: 'pilot-verify-' + randomUUID() }, randomUUID()), forbidden);
    const verified = await call(service, desk, 'reviewItemClaim', { ...decision,
      decisionRef: 'pilot-verify-' + id }, randomUUID());
    assert.equal(verified.state, 'VERIFIED');
    const receipt = { id, expectedVersion: verified.version, expectedItemVersion: held.version,
      receiptRef: 'pilot-return-' + id };
    await assert.rejects(call(await front(relief), relief, 'recordItemReturn', receipt, randomUUID()), forbidden);
    const returned = await call(service, desk, 'recordItemReturn', receipt, randomUUID());
    assert.equal(returned.state, 'RETURNED');
    assert.equal((await call(first.guest, first.tower, 'getItemClaim', { id })).state, 'RETURNED');
    await assert.rejects(call(second.guest, second.tower, 'getItemClaim', { id }), forbidden);
    await call(invitations, host, 'revokeVisitMember', { ...first.target, expectedVersion: first.visit.version }, randomUUID());
    assert.equal(await visitorCurrent(first.visit), false);
    assert.equal(adapter.identify!(parking, entry), undefined);
    assert.equal(own.eligible!(parking, first.vehicleId), false);
    assert.equal(await visitorCurrent(second.visit), true);
  });
});
