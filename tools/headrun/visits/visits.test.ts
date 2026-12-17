import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority } from '@rmz/contracts';
import { createApiClient, type ApiRequest } from '../../../packages/api-clients/src/index.ts';
import { serviceNames } from '../../../packages/platform-runtime/src/index.ts';
import { createPostgresService as access } from '../../../services/access-and-safety/src/index.ts';
import { createPostgresService as food } from '../../../services/food-ordering/src/index.ts';
import { createPostgresService as visits } from '../../../services/visitors-and-parcels/src/index.ts';
import { createPostgresService as workplace } from '../../../services/workplace-services/src/index.ts';
import { withDatabases } from '../../../tests/postgres/harness.ts';
import { withPilotCluster } from '../database/fixture.ts';
import { pilotPools } from '../database/pools.ts';
import { call, privateDb, worker } from '../options/commerce/common.ts';
import { foodOptions } from '../options/commerce/food.ts';
import { operationsOptions, visitorValidation } from '../options/operations.ts';
import { assigned, grants } from '../runtime/grants.ts';
import { createCampusRuntime, type CampusSession } from '../runtime/index.ts';
import type { FixtureContext } from '../runtime/types.ts';
import {
  refreshVisitor, seedOperations, visitForFood, visitorAdapters, visitorClaimAccess, visitorCurrent,
  visitorMatchedItem, type PilotVisit,
} from './index.ts';

const s03 = 'access-and-safety';
const s05 = 'visitors-and-parcels';
const s06 = 'food-ordering';
const s10 = 'workplace-services';
const denied = { code: 'FORBIDDEN' };
const session = (portal: string) => ({
  portal, sessionId: randomUUID(), expiresAtMs: Date.now() + 600_000, mfaVerified: false,
});

test('Pilot visitor uses the same current member at reception, Access, Workplace and the café', async () => {
  await withDatabases([s05, s03, s10, s06], async db => {
    const database = (name: string) => ({ pool: db[name].pool, key: randomBytes(32) });
    const stores = { [s03]: database(s03), [s05]: database(s05), [s10]: database(s10), [s06]: database(s06) };
    const seed = operationsOptions({ current: () => false, assigned });
    let now = Date.now();
    seed[s05].now = () => now;
    const provision = () => seedOperations(seed, stores, assigned);
    assert.equal(await seedOperations(seed, stores, () => false), undefined);
    const [initial, other] = await Promise.all([provision(), provision()]);
    assert.ok(initial?.matchedItemId);
    assert.deepEqual(other, initial);
    for (const key of [s05, s10] as const) stores[key].pool = await db[key].restart();
    const visit = await provision();
    assert.ok(visit?.matchedItemId);
    assert.deepEqual(visit, initial);
    assert.equal(await visitorCurrent(structuredClone(visit)), false);
    assert.equal(await refreshVisitor({ ...visit, memberId: 'forged' }), undefined);
    await assert.rejects(refreshVisitor(visit, AbortSignal.abort()), { name: 'AbortError' });

    const sessionA = session('visitor');
    const [member, child] = grants(sessionA, visit).map(r => r.authority);
    const desk = grants(session('front-office')).map(r => r.authority).find(a => a.role === 'reception')!;
    const host = grants(session('customer')).map(r => r.authority).find(a => a.resource === 'tower-a')!;
    const context = (actor: Authority, visitor: PilotVisit = visit): FixtureContext => ({
      visitor, sessionExpiresAtMs: sessionA.expiresAtMs, assigned, current: candidate => isDeepStrictEqual(candidate, actor),
    });
    const guest = context(member);
    const guestOptions = operationsOptions(guest);
    const services = visits(guestOptions[s05], privateDb(stores[s05], member));
    const request = { id: visit.visitId, memberId: visit.memberId };
    const itinerary = await call(services, member, 'getVisitorItinerary', request);
    assert.equal(itinerary.entitlementId, visit.entitlementId);
    assert.equal(itinerary.meetingPlaceId, visit.route.toLocationId);
    await assert.rejects(call(services, member, 'getVisitorItinerary', { ...request, memberId: 'other' }), denied);

    const pass = visitorAdapters(visit);
    const entitlement = pass.entitlement(member);
    assert.ok(entitlement);
    for (const override of [{ tenant: 'other' }, { campus: 'other' }, { role: 'employee' }, { principal: 'other' },
      { resource: 'other' }, { grantVersion: 9 }, { shiftId: 'shift' }]) {
      assert.equal(pass.entitlement({ ...member, ...override }), undefined);
      assert.equal(await visitForFood(guest)({ ...member, ...override }), null);
      assert.equal(await visitorClaimAccess(visit, guest.current)({ ...child, ...override }), undefined);
    }
    assert.equal(pass.eligible({ ...entitlement, holder: 'other' }), false);
    assert.equal(pass.eligible({ ...entitlement, entitlementId: 'other' }), false);
    assert.equal(pass.eligible({ ...entitlement, memberId: 'other' }), false);
    assert.equal(pass.eligible({ ...entitlement, version: 2 }), false);
    assert.equal(await visitorClaimAccess(visit, guest.current)(child), undefined);
    assert.equal(await visitForFood(guest)(member, 'order-a'), null);
    assert.equal(await visitForFood({ ...guest, sessionExpiresAtMs: 1 })(member), null);

    const childContext = context(child);
    const support = workplace(operationsOptions(childContext)[s10], privateDb(stores[s10], child));
    const route = await call(support, child, 'getIndoorRoute', visit.route);
    assert.equal(route.steps.at(-1)?.location.id, itinerary.meetingPlaceId);
    const claimInput = { itemId: visit.matchedItemId, ownership: 'Test only · silver handle' };
    await assert.rejects(call(support, child, 'createItemClaim', { ...claimInput, itemId: 'other' }, randomUUID()), denied);
    const claim = await call(support, child, 'createItemClaim', claimInput, randomUUID());
    assert.equal(claim.state, 'SUBMITTED');
    assert.equal((await call(support, child, 'getItemClaim', { id: claim.id })).itemId, visit.matchedItemId);

    // Re-provisioning the same invitation cannot reverse or accept a
    // custody transfer on behalf of either operator.
    const nextDesk = grants(session('front-office')).map(row => row.authority)
      .find(row => row.role === 'reception' && row.principal !== desk.principal)!;
    const firstDesk = workplace(operationsOptions(context(desk))[s10], privateDb(stores[s10], desk));
    const secondDesk = workplace(operationsOptions(context(nextDesk))[s10], privateDb(stores[s10], nextDesk));
    const itemRef = { id: visit.matchedItemId };
    const before = await call(firstDesk, desk, 'getWorkplaceItem', itemRef);
    const offered = await call(firstDesk, desk, 'offerItemCustody',
      { ...itemRef, expectedVersion: before.version, recipientId: nextDesk.principal }, randomUUID());
    assert.equal((await provision())?.matchedItemId, undefined);
    assert.equal((await call(secondDesk, nextDesk, 'getWorkplaceItem', itemRef)).state, 'TRANSFER_PENDING');
    const accepted = await call(secondDesk, nextDesk, 'acceptItemCustody',
      { ...itemRef, expectedVersion: offered.version }, randomUUID());
    assert.equal((await provision())?.matchedItemId, itemRef.id);
    assert.equal((await call(secondDesk, nextDesk, 'getWorkplaceItem', itemRef)).version, accepted.version);

    const kitchen = worker('food-ordering', 'outlet-a', [
      'food-ordering.syncOutletMenu', 'food-ordering.menu', 'food-ordering.capabilities', 'food-ordering.submit',
      'food-ordering.drainEffects', 'food-ordering.consumeFoodEvent',
    ]);
    const options = foodOptions(guest, () => { throw new Error('Visitor reached funding'); }, visitForFood(guest))[s06];
    const menu = food({ ...options, isCurrent: who => isDeepStrictEqual(who, kitchen) }, privateDb(stores[s06], kitchen));
    await call(menu, kitchen, 'syncOutletMenu', { id: 'outlet-a', expectedVersion: 0 }, randomUUID());
    const cafe = food(options, privateDb(stores[s06], member));
    assert.equal((await call(cafe, member, 'getOutletMenu', { id: 'outlet-a' })).outletId, 'outlet-a');
    await assert.rejects(call(cafe, member, 'getOutletMenu', { id: 'other' }), denied);
    assert.equal(member.permissions.includes(operations.placeFoodOrder.permission), false);
    assert.equal(child.permissions.includes(operations.placeFoodOrder.permission), false);
    assert.equal(member.permissions.includes(operations.createPaymentIntent.permission), false);
    assert.equal(child.permissions.includes(operations.createPaymentIntent.permission), false);
    assert.equal(member.permissions.includes(operations.redeemFoodPickup.permission), false);
    assert.equal(member.permissions.includes(operations.releaseParking.permission), false);

    const issuer = access(guestOptions[s03], privateDb(stores[s03], member));
    const incident = await call(issuer, member, 'createIncident', { signalId: randomUUID() }, randomUUID());
    assert.equal((await call(issuer, member, 'getIncident', { id: incident.incidentId })).state, 'OPEN');
    const issue = () => call(issuer, member, 'issueCampusCredential',
      { issuanceId: randomUUID(), medium: 'ROTATING_QR' }, randomUUID());
    const credential = await issue();
    const reception = context(desk);
    const reader = operationsOptions(reception);
    reception.resolveVisitorValidation = visitorValidation(reader, stores);
    const scanner = access(reader[s03], privateDb(stores[s03], desk));
    const checkin = visits(reader[s05], privateDb(stores[s05], desk));
    const scan = { readerId: desk.resource, scanId: randomUUID(), presentationRef: credential.presentationRef };
    const { validationId } = await call(scanner, desk, 'validateCampusPass', scan, randomUUID());
    assert.equal((await call(checkin, desk, 'resolveVisitorScan', { id: validationId })).target.id, visit.visitId);
    const checkInId = randomUUID();
    const checkIn = { ...request, expectedVersion: visit.version, validationId };
    const arrival = await call(checkin, desk, 'checkInVisitor', checkIn, checkInId);
    assert.equal(arrival.state, 'ARRIVED');
    assert.deepEqual(await call(checkin, desk, 'checkInVisitor', checkIn, checkInId), arrival);
    const list = await call(checkin, desk, 'listExpectedVisitors', {
      from: itinerary.startsAt, until: itinerary.endsAt, visitId: visit.visitId,
    });
    assert.equal(list.visits.length, 1);
    assert.equal(list.visits[0].arrivalCount, 1);
    const hostDesk = visits(operationsOptions(context(host))[s05], privateDb(stores[s05], host));
    const roster = async () => (await call(hostDesk, host, 'listExpectedVisitors', {
      from: itinerary.startsAt, until: itinerary.endsAt, visitId: visit.visitId,
    })).visits[0];
    const status = await roster();
    assert.equal(status.hostId, host.principal);
    assert.equal(status.arrivalCount, 1);
    assert.equal(status.members[0].state, 'ARRIVED');
    const arrived = await refreshVisitor(visit);
    assert.ok(arrived && arrived.version === arrival.version);
    assert.equal(await visitorCurrent(visit), false);
    assert.equal(await visitorCurrent(arrived), true);
    assert.equal(arrived.state, 'ARRIVED');
    assert.equal(visit.state, 'EXPECTED');
    const [arrivedGrant] = grants(sessionA, arrived);
    assert.ok(arrivedGrant.authority.permissions.includes(operations.placeFoodOrder.permission));
    assert.ok(arrivedGrant.authority.permissions.includes(operations.createPaymentIntent.permission));
    assert.equal(pass.eligible(entitlement), false);
    await call(checkin, desk, 'checkOutVisitor', { ...request, expectedVersion: arrived.version }, randomUUID());
    assert.equal((await roster()).members[0].state, 'CHECKED_OUT');
    await assert.rejects(call(checkin, desk, 'checkInVisitor', checkIn, checkInId), denied);
    assert.equal(await visitorCurrent(arrived), false);
    assert.equal(await refreshVisitor(visit), undefined);
    assert.equal(await provision(), undefined);
    assert.equal(await visitForFood(guest)(member), null);
    assert.equal(visitorMatchedItem(visit, childContext.current)(child, visit.matchedItemId), false);
    await assert.rejects(issue(), denied);
    await assert.rejects(call(services, member, 'getVisitorItinerary', request), denied);
    await assert.rejects(call(support, child, 'getItemClaim', { id: claim.id }), denied);

    now = visit.grantEndsAtMs;
    const tomorrow = await provision();
    assert.ok(tomorrow && tomorrow.memberId !== visit.memberId && tomorrow.matchedItemId !== visit.matchedItemId);
    const nextPolicy = operationsOptions(context(host, tomorrow))[s05];
    nextPolicy.now = () => now;
    const employee = visits(nextPolicy, privateDb(stores[s05], host));
    await call(employee, host, 'revokeVisitMember',
      { id: tomorrow.visitId, memberId: tomorrow.memberId, expectedVersion: tomorrow.version }, randomUUID());
    assert.equal(await refreshVisitor(tomorrow), undefined);
    assert.equal(await provision(), undefined);
    now = tomorrow.grantEndsAtMs;
    const last = await provision();
    assert.ok(last && await visitorCurrent(last));
    now = last.grantEndsAtMs;
    assert.equal(await refreshVisitor(last), undefined);
    assert.equal(await visitorCurrent(last), false);
  });
});

test('Visitor checkout preserves only outstanding owner-proved claims, funded pickups and parking debt', async () => {
  await withPilotCluster(async db => {
    const sessions = new Set<CampusSession>();
    const login = (portal: string) => {
      const active = session(portal);
      sessions.add(active);
      return active;
    };
    const visitor = login('visitor');
    const desk = login('front-office');
    const parking = login('parking-valet');
    const keys = new Map(serviceNames.map(name => [name, randomBytes(32)]));
    const launch = (pool: typeof db.pool) => createCampusRuntime({
      pool, key: name => keys.get(name)!, current: async (s, signal) => sessions.has(s) && !signal.aborted,
      bindDuty: async (s, grantId, signal) => sessions.has(s) && !signal?.aborted &&
        ((s === desk && grantId === 'pilot-reception-desk-a') || (s === parking && grantId === 'pilot-parking-parking-a')),
    });
    let runtime = await launch(db.pool);
    let reopened: ReturnType<typeof pilotPools> | undefined;
    function api(s: CampusSession, actor: Authority) {
      return createApiClient({
        authority: actor, correlationId: randomUUID,
        async transport(input: ApiRequest) {
          const headers = { ...input.headers as Record<string, string>,
            'x-rmz-grant-id': actor.grantId, 'x-rmz-session-id': s.sessionId };
          const response = await runtime.request(s, { ...input, headers });
          return { status: response.status, headers: response.headers, body: response.body && JSON.parse(response.body) };
        },
      });
    }
    const command = () => ({ idempotencyKey: randomUUID() });
    try {
      const initial = await runtime.context(visitor);
      const invite = initial.visitor;
      assert.ok(invite?.matchedItemId && invite.state === 'EXPECTED');
      const expected = api(visitor, initial.authorities[0]);
      const front = api(desk, (await runtime.authorities(desk)).find(a => a.role === 'reception')!);
      const gate = api(parking, (await runtime.authorities(parking)).find(a => a.role === 'parking')!);
      const menu = await expected.call('getOutletMenu', { id: 'outlet-a' });
      const meal = { id: menu.outletId, expectedVersion: menu.version, lines: [{ sku: 'coffee', quantity: 1 }] };
      await assert.rejects(expected.call('quoteFoodCart', meal, command()), denied);
      const vehicle = await gate.call('openParkingSession', {
        vehicleId: 'vehicle-guest', bayId: 'bay-a', mode: 'SELF',
        proof: { method: 'PLATE', observationId: 'entry-guest' },
      }, command());
      assert.equal((await expected.call('listParkingSessions', {})).sessions[0].id, vehicle.id);
      await assert.rejects(expected.call('getParkingSession', { id: randomUUID() }), denied);
      const { presentationRef } = await expected.call('issueCampusCredential',
        { issuanceId: randomUUID(), medium: 'ROTATING_QR' }, command());
      const validation = await front.call('validateCampusPass',
        { readerId: invite.towerId, scanId: randomUUID(), presentationRef }, command());
      const target = { id: invite.visitId, memberId: invite.memberId };
      const arrival = await front.call('checkInVisitor',
        { ...target, validationId: validation.validationId, expectedVersion: invite.version }, command());
      const arrived = await runtime.context(visitor);
      assert.equal(arrived.visitor?.state, 'ARRIVED');
      assert.equal(arrived.visitor?.parkingId, vehicle.id);
      await assert.rejects(expected.call('getOutletMenu', { id: 'outlet-a' }), denied);
      const guest = api(visitor, arrived.authorities[0]);
      const tower = api(visitor, arrived.authorities[1]);
      const claim = await tower.call('createItemClaim',
        { itemId: invite.matchedItemId, ownership: 'Synthetic ownership detail' }, command());
      assert.equal((await runtime.context(visitor)).visitor?.claimId, claim.id);
      const cart = await guest.call('quoteFoodCart', meal, command());
      const checkout = { cartId: cart.cartId, expectedVersion: cart.version };
      await assert.rejects(guest.call('placeFoodOrder',
        { ...checkout, fulfilment: { mode: 'DESK', destinationId: 'desk-a' } }, command()), denied);
      const order = await guest.call('placeFoodOrder', { ...checkout, fulfilment: { mode: 'PICKUP' } }, command());
      assert.equal(order.status, 'AWAITING_FUNDING');
      assert.deepEqual((await runtime.context(visitor)).visitor?.orderIds, [order.orderId]);
      const ref = { sourceType: 'FOOD' as const, sourceId: order.orderId };
      await assert.rejects(guest.call('createPaymentIntent', { ...ref, voucherId: 'another' }, command()), denied);
      const bill = await guest.call('createPaymentIntent', ref, command());
      assert.equal(bill.cashDuePaise, cart.grossPaise);
      const attempt = { id: bill.obligationId, method: 'CARD' as const, expectedVersion: bill.version };
      const key = command();
      const started = await guest.call('startPaymentAttempt', attempt, key);
      assert.equal(started.attempt.status, 'PENDING');
      assert.equal((await guest.call('getFinanceOperation', { id: key.idempotencyKey })).resultId, started.attempt.attemptId);
      assert.equal((await guest.call('getPaymentIntent', { id: bill.obligationId })).status, 'COMMITTED');
      const ready = await guest.call('getFoodOrder', { id: order.orderId });
      assert.equal(ready.status, 'READY');
      const pickup = await guest.call('getFoodPickupCode', { id: order.orderId });
      const secondSession = login('visitor');
      const another = api(secondSession, (await runtime.authorities(secondSession))[0]);
      assert.deepEqual(await another.call('getFoodOrder', { id: order.orderId }), ready);
      await assert.rejects(another.call('getFoodPickupCode', { id: order.orderId }), denied);
      await assert.rejects(another.call('getPaymentIntent', { id: bill.obligationId }), denied);
      const leftover = await guest.call('quoteFoodCart', meal, command());
      const unfunded = await guest.call('placeFoodOrder', {
        cartId: leftover.cartId, expectedVersion: leftover.version, fulfilment: { mode: 'PICKUP' },
      }, command());
      await assert.rejects(another.call('getFoodOrder', { id: unfunded.orderId }), denied);
      const parked = { id: vehicle.id };
      const exit = await gate.call('requestParkingExit', { ...parked, expectedVersion: vehicle.version,
        proof: { method: 'PLATE', observationId: 'exit-guest' } }, command());
      const due = { id: exit.settlement.obligationId };
      const active = await runtime.context(visitor);
      assert.equal(active.visitor?.parkingPayer?.resourceId, vehicle.id);
      const payer = api(visitor, active.authorities[2]);
      await assert.rejects(guest.call('getPaymentIntent', due), denied);
      await assert.rejects(payer.call('getPaymentIntent', { id: bill.obligationId }), denied);
      const methods = await payer.call('getPaymentMethods', due);
      assert.ok(methods.methods.some(m => m.method === 'CARD'));
      await payer.call('startPaymentAttempt', { ...due, expectedVersion: methods.version, method: 'CARD' }, command());
      assert.equal((await payer.call('getPaymentIntent', due)).status, 'CONFIRMED');
      assert.equal((await guest.call('getParkingSession', parked)).settlement.state, 'SETTLED');
      assert.equal((await runtime.context(visitor)).visitor?.parkingPayer, undefined);
      await assert.rejects(payer.call('getPaymentIntent', due), denied);
      const late = await gate.call('openParkingSession', {
        vehicleId: 'vehicle-guest-late', bayId: 'bay-b', mode: 'SELF',
        proof: { method: 'PLATE', observationId: 'entry-guest-late' },
      }, command());
      const pending = await gate.call('requestParkingExit', { id: late.id, expectedVersion: late.version,
        proof: { method: 'PLATE', observationId: 'exit-guest-late' } }, command());
      await gate.call('releaseParking', { id: late.id, expectedVersion: pending.version, reason: 'PROVIDER_TIMEOUT' }, command());
      const unpaid = await guest.call('getParkingSession', { id: late.id });
      assert.equal(unpaid.settlement.state, 'REQUESTED');
      await front.call('checkOutVisitor', { ...target, expectedVersion: arrival.version }, command());
      await assert.rejects(guest.call('getVisitorItinerary', target), denied);
      await assert.rejects(tower.call('getItemClaim', { id: claim.id }), denied);
      await assert.rejects(guest.call('getFoodOrder', { id: order.orderId }), denied);
      await assert.rejects(guest.call('getParkingSession', parked), denied);

      // Reopen every writer and sign in afresh. The daily invitation journal
      // alone cannot restore a pass, new purchase or non-outstanding ticket.
      sessions.delete(visitor);
      await runtime.close();
      reopened = pilotPools(db.config);
      runtime = await launch(reopened.pool);
      const renewed = login('visitor');
      const scoped = await runtime.context(renewed);
      assert.equal(scoped.visitor, undefined);
      assert.deepEqual(scoped.outstandingVisitor?.map(row => row.kind).sort(), ['CLAIM', 'ORDER', 'PARKING_PAYMENT']);
      const after = (resource: string) => api(renewed, scoped.authorities.find(a => a.resource === resource)!);
      const claimReader = after(invite.towerId);
      const claimRef = { ...target, kind: 'CLAIM' as const, resourceId: claim.id };
      assert.equal((await after(claim.id).call('getOutstandingVisitService', claimRef)).version, claim.version);
      const redacted = await claimReader.call('getItemClaim', { id: claim.id });
      assert.equal(redacted.ownership, 'Withheld');
      await assert.rejects(claimReader.call('getItemClaim', { id: randomUUID() }), denied);
      await assert.rejects(claimReader.call('getIndoorRoute', invite.route), denied);
      assert.ok(!scoped.authorities.some(row => row.resource === unfunded.orderId));
      const mealReader = after(order.orderId);
      assert.deepEqual(await mealReader.call('getFoodOrder', { id: order.orderId }), ready);
      await assert.rejects(mealReader.call('getFoodPickupCode', { id: order.orderId }), denied);
      await assert.rejects(mealReader.call('createPaymentIntent', ref, command()), denied);
      await assert.rejects(mealReader.call('getOutstandingVisitService', claimRef), denied);
      await assert.rejects(mealReader.call('issueCampusCredential',
        { issuanceId: randomUUID(), medium: 'ROTATING_QR' }, command()), denied);
      const debtor = after(late.id);
      await assert.rejects(debtor.call('getParkingSession', parked), denied);
      await assert.rejects(debtor.call('listParkingSessions', {}), denied);
      const balance = { id: unpaid.settlement.obligationId };
      const choices = await debtor.call('getPaymentMethods', balance);
      assert.ok(choices.methods.some(m => m.method === 'CARD'));
      await debtor.call('startPaymentAttempt', { ...balance, method: 'CARD', expectedVersion: choices.version }, command());
      assert.equal((await debtor.call('getPaymentIntent', balance)).status, 'CONFIRMED');
      await assert.rejects(debtor.call('getParkingSession', { id: late.id }), denied);
      assert.equal((await gate.call('getParkingSession', { id: late.id })).settlement.state, 'SETTLED');
      const partner = login('partner');
      const counter = api(partner, (await runtime.authorities(partner)).find(a => a.role === 'outlet')!);
      await counter.call('redeemFoodPickup', { id: order.orderId, expectedVersion: pickup.version, code: pickup.code }, command());
      await assert.rejects(mealReader.call('getFoodOrder', { id: order.orderId }), denied);
      await front.call('reviewItemClaim', { id: claim.id, expectedVersion: claim.version, decision: 'DENY',
        decisionRef: 'pilot-deny-' + claim.id }, command());
      assert.deepEqual(await runtime.authorities(renewed), []);
      await assert.rejects(claimReader.call('getItemClaim', { id: claim.id }), { code: 'UNAUTHENTICATED' });
    } finally {
      await runtime.close();
      await reopened?.close();
    }
  });
});
