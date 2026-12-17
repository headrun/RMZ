// node_modules/.bin/tsx tests/postgres/run.ts visitors-and-parcels
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { version as schemaVersion, type ErrorCode } from '@rmz/contracts/core';
import { withScope, type Pool } from '@rmz/db-core';
import type { OutstandingLookup } from '../src/index.ts';
import {
  actor, admin, desk, fixture, guard, host, incoming, meeting, other, period, permissions,
  recipient, shipment, site, window, worker,
} from './durability-fixture.ts';

type Suite = ReturnType<typeof fixture>;
type Restart = () => Promise<Pool>;
const denied = (request: Promise<unknown>, code: ErrorCode = 'FORBIDDEN') => assert.rejects(request, { code });
const change = (id: string, expectedVersion: number) => ({ id, expectedVersion });
async function published(pool: Pool) {
  const publisher = { ...worker, role: 'outbox-publisher', permissions: ['events.publish'] };
  return withScope(pool, publisher, async client =>
    (await client.query<{ envelope: unknown }>('SELECT envelope FROM outbox_events')).rows.map(r => r.envelope));
}

async function visits(db: Suite, restart: Restart) {
  const { call } = db;
  const guests = [...meeting.guests, meeting.guests[0]];
  assert.deepEqual(await call(host, 'reviewVisitRoster', { guests }), { issues: [{ row: 3, reason: 'DUPLICATE' }] });
  const invitation = randomUUID();
  const visit = await call(host, 'createVisit', meeting, invitation);
  const { id, members: [first, pending] } = visit;
  const memberId = first.memberId;
  const guest = actor(first.guestId, 'visitor', memberId);
  const member = { id, memberId };
  const approve = { id, memberId: pending.memberId, expectedVersion: 1 };
  let pool = await restart();
  assert.deepEqual(await call(host, 'createVisit', meeting, invitation), visit);
  await denied(call(host, 'createVisit', { ...meeting, groupLabel: 'Different' }, invitation), 'IDEMPOTENCY_CONFLICT');
  await denied(call({ ...host, sessionId: 'replacement' }, 'createVisit', meeting, invitation));
  await denied(call({ ...host, grantVersion: 2 }, 'createVisit', meeting, invitation));
  await denied(call(host, 'createVisit', meeting), 'CONFLICT');
  assert.equal((await db.notices()).length, 1);
  await denied(db.entitlement(pending.memberId));
  await denied(call({ ...admin, resource: 'other' }, 'approveVisitMember', approve));
  assert.equal((await call(admin, 'approveVisitMember', approve)).state, 'EXPECTED');
  assert.equal((await db.notices()).length, 2);
  const entitlement = await db.entitlement(memberId);
  const itinerary = await call(guest, 'getVisitorItinerary', member);
  assert.equal(itinerary.entitlementId, entitlement.entitlementId);
  await denied(call({ ...guest, resource: pending.memberId }, 'getVisitorItinerary', member));
  for (const principal of [{ ...desk, tenant: 'other' }, { ...desk, campus: 'other' }, { ...desk, resource: 'other' }]) {
    assert.deepEqual((await call(principal, 'listExpectedVisitors', period)).visits, []);
    await denied(call(principal, 'checkOutVisitor', { ...member, expectedVersion: 1 }));
  }
  const checkIn = { ...member, expectedVersion: 1, validationId: 'desk' };
  const scan = {
    kind: 'VISITOR' as const, purpose: 'RECEPTION' as const, memberId, scanId: 'desk',
    readerId: desk.resource, version: entitlement.version, entitlementId: entitlement.entitlementId,
  };
  db.scans.set('gate', { ...scan, scanId: 'gate', readerId: 'gate', purpose: 'GATE' });
  db.scans.set('desk', scan);
  db.scans.set('other', { ...scan, scanId: 'other' });
  await denied(call(guard, 'checkInVisitor', { ...checkIn, validationId: 'gate' }));
  assert.deepEqual(await published(pool), []);
  assert.deepEqual((await call(desk, 'resolveVisitorScan', { id: 'desk' })).target,
    { kind: 'VISITOR', ...member, version: 1 });
  const commandId = randomUUID();
  const [arrival, second, retry] = await Promise.all([
    call(desk, 'checkInVisitor', checkIn, commandId),
    call(other, 'checkInVisitor', { ...checkIn, validationId: 'other' }),
    call(desk, 'checkInVisitor', checkIn, commandId),
  ]);
  assert.deepEqual(second, arrival);
  assert.deepEqual(retry, arrival);
  pool = await restart();
  db.scans.clear();
  assert.deepEqual(await call(desk, 'checkInVisitor', checkIn, commandId), arrival);
  await denied(call({ ...desk, shiftId: 'different' }, 'checkInVisitor', checkIn, commandId));
  const rows = await published(pool);
  const events = await db.outbox();
  assert.deepEqual(rows, events);
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.type, 'visitor.arrival-confirmed');
  const proof = await db.service.run(worker, permissions.consume, s => s.confirmArrival(rows[0]));
  assert.deepEqual(proof, {
    ...site, ...event.data, checkpoint: 'RECEPTION', version: 2, resource: desk.resource,
    grantId: host.grantId, grantVersion: host.grantVersion,
  });
  await denied(db.service.run({ ...worker, resource: 'other' }, permissions.consume, s => s.confirmArrival(event)));
  await denied(db.service.run(worker, permissions.consume, s => s.confirmArrival({ ...event, subject: 'other' })));
  const progress = (await call(host, 'listExpectedVisitors', period)).visits[0];
  assert.deepEqual(progress.members.map(m => m.state), ['ARRIVED', 'EXPECTED']);
  assert.equal(progress.arrivalCount, 1);
  assert.equal(progress.totalMembers, 2);
  assert.equal(progress.version, 3);
  const resend = { ...approve, expectedVersion: 2, channel: 'WHATSAPP' as const };
  await denied(call(desk, 'reissueVisitMember', resend));
  await denied(call(host, 'reissueVisitMember', { ...resend, memberId }), 'CONFLICT');
  const reissued = await call(host, 'reissueVisitMember', resend);
  assert.equal(reissued.channel, 'WHATSAPP');
  assert.equal(reissued.version, 3);
  assert.equal((await db.notices()).length, 2);
  assert.equal((await db.notices()).find(i => i.resourceId === resend.memberId)?.channel, 'WHATSAPP');
  await denied(call(host, 'reissueVisitMember', resend), 'VERSION_CONFLICT');
  const status = await call(incoming, 'getVisitorOperationStatus', { id: commandId });
  assert.deepEqual(status.outcome, { state: 'COMMITTED', resultId: arrival.arrivalId, version: 2 });
  await denied(call(other, 'getVisitorOperationStatus', { id: commandId }));
  const claim = { ...member, kind: 'CLAIM' as const, resourceId: 'claim-a' };
  const lookup = { ...site, ...claim, guestId: guest.principal };
  const residual = (input: OutstandingLookup = lookup, a = worker, permission: string = permissions.outstanding) =>
    db.service.run(a, permission, s => s.lookupOutstandingVisitEntitlement(input));
  await denied(residual());
  const { checkedOutAt } = await call(desk, 'checkOutVisitor', { ...member, expectedVersion: 2 });
  const owner = {
    ...lookup, resource: entitlement.resource, entitlementId: entitlement.entitlementId,
    checkedOutAt, openedAt: window.startsAt, expiresAt: window.endsAt, version: 3, open: true,
  };
  db.claims.set(claim.resourceId, owner);
  await call(host, 'revokeVisitMember', { ...approve, expectedVersion: reissued.version });
  await restart();
  await denied(db.entitlement(memberId));
  await denied(call(guest, 'getVisitorItinerary', member));
  await denied(call(desk, 'checkInVisitor', checkIn, commandId));
  const order = { ...member, kind: 'ORDER' as const, resourceId: 'order-a' };
  const limited = { ...guest, resource: order.resourceId };
  assert.equal((await call(limited, 'getOutstandingVisitService', order)).resourceId, order.resourceId);
  await denied(call(guest, 'getOutstandingVisitService', order));
  await denied(call(limited, 'getOutstandingVisitService', { ...order, resourceId: 'order-b' }));
  const postCheckout = { ...guest, resource: claim.resourceId };
  for (const impostor of [
    { ...worker, role: 'visitor' }, { ...worker, tenant: 'other' }, { ...worker, campus: 'other' },
    { ...worker, resource: 'other' }, { ...worker, grantVersion: 2 }, { ...worker, permissions: [permissions.entitlement] },
  ]) await denied(residual(lookup, impostor));
  await denied(residual(lookup, worker, permissions.entitlement));
  db.revoked.add(worker.sessionId);
  await denied(residual());
  db.revoked.delete(worker.sessionId);
  for (const mismatch of [
    { tenant: 'other' }, { campus: 'other' }, { guestId: pending.guestId }, { id: 'other' },
    { memberId: pending.memberId }, { resourceId: 'other' }, { kind: 'RETURN' as const },
  ]) await denied(residual({ ...lookup, ...mismatch }));
  const remaining = await residual();
  assert.deepEqual(remaining, {
    ...site, memberId, visitId: id, kind: 'CLAIM', guestId: first.guestId, resourceId: claim.resourceId,
    resource: desk.resource, entitlementId: entitlement.entitlementId, checkedOutAt, openedAt: window.startsAt,
    expiresAt: window.endsAt, version: 3,
  });
  assert.deepEqual(await call(postCheckout, 'getOutstandingVisitService', claim),
    { kind: 'CLAIM', resourceId: claim.resourceId, expiresAt: window.endsAt, version: 3 });
  await denied(call(postCheckout, 'getVisitorItinerary', member));
  await denied(db.entitlement(memberId));
  db.claims.set(claim.resourceId, { ...owner, open: false, version: 4 });
  await restart();
  await denied(residual());
  await denied(call(postCheckout, 'getOutstandingVisitService', claim));
  assert.deepEqual((await call(host, 'listExpectedVisitors', period)).visits[0].members.map(m => m.state),
    ['CHECKED_OUT', 'REVOKED']);
}

async function vehicles(db: Suite, restart: Restart) {
  const { call } = db;
  const booking = {
    ...window, gateId: 'gate', kind: 'COURIER' as const, bookingId: 'courier', subjectRef: 'verified-subject',
  };
  const command = randomUUID();
  const permit = await call(host, 'preapproveVehicleVisit', booking, command);
  const cab = await call(host, 'preapproveVehicleVisit', { ...booking, kind: 'CAB', bookingId: 'cab' });
  await restart();
  assert.deepEqual(await call(host, 'preapproveVehicleVisit', booking, command), permit);
  assert.equal((await call(guard, 'listVehiclePreapprovals', {})).permits.length, 2);
  await call(host, 'revokeVehiclePreapproval', change(cab.id, 1));
  db.scans.set('courier', {
    kind: 'COURIER', purpose: 'GATE', readerId: 'gate', scanId: 'courier', entitlementId: permit.id, version: 1,
  });
  const entry = { ...change(permit.id, 1), validationId: 'courier' };
  await denied(call({ ...guard, resource: 'wrong-gate' }, 'admitPreapprovedVehicle', entry));
  assert.equal((await call(guard, 'admitPreapprovedVehicle', entry)).state, 'ADMITTED');
  await restart();
  await denied(call(guard, 'admitPreapprovedVehicle', entry));
  assert.deepEqual((await call(guard, 'listVehiclePreapprovals', {})).permits, []);
  assert.equal((await db.outbox()).length, 1);
}

async function custody(db: Suite, restart: Restart) {
  const { call } = db;
  const receipt = randomUUID();
  const draft = await call(other, 'logParcel', shipment, receipt);
  const { id } = draft;
  await restart();
  assert.deepEqual((await call(desk, 'listParcels', {})).parcels, [draft]);
  assert.deepEqual((await call(recipient, 'listParcels', {})).parcels, []);
  assert.deepEqual(await call(other, 'logParcel', shipment, receipt), draft);
  await denied(call(desk, 'logParcel', shipment), 'CONFLICT');
  const held = await call(desk, 'receiveParcelDraft', change(id, 1));
  assert.equal(held.state, 'HELD');
  assert.equal((await db.notices()).filter(i => i.purpose === 'PARCEL_RECEIVED').length, 1);
  await denied(call(recipient, 'requestParcelPickupCode', { ...change(id, 2), reason: 'INITIAL' }));
  const approval = { ...change(id, 2), decision: 'APPROVED' as const };
  await denied(call(host, 'decideParcelRelease', approval));
  await call(recipient, 'decideParcelRelease', approval);
  const initial = await call(recipient, 'requestParcelPickupCode', { ...change(id, 3), reason: 'INITIAL' });
  const old = await db.code(initial.intentId);
  const command = randomUUID();
  const replace = { ...change(id, 4), reason: 'LOST' as const };
  const issued = await call(recipient, 'requestParcelPickupCode', replace, command);
  await restart();
  assert.deepEqual(await call(recipient, 'requestParcelPickupCode', replace, command), issued);
  await denied(db.code(initial.intentId));
  await denied(db.service.run({ ...worker, resource: 'other' }, permissions.code, s => s.takePickupCode(issued.intentId)));
  const pickupCode = await db.code(issued.intentId);
  assert.notEqual(pickupCode, old);
  await denied(call(desk, 'getParcelPickupCode', { id }));
  await denied(call(host, 'getParcelPickupCode', { id }));
  assert.deepEqual(await call(recipient, 'getParcelPickupCode', { id }),
    { id, pickupCode, version: issued.version, expiresAt: issued.expiresAt });
  await restart();
  await denied(db.code(issued.intentId));
  const collect = {
    ...change(id, 5), pickupCode, locationId: shipment.locationId, recipientProofId: 'recipient-proof',
  };
  const invalid = randomUUID();
  await denied(call(desk, 'collectParcel', { ...collect, pickupCode: old }, invalid));
  await restart();
  await denied(call(desk, 'collectParcel', { ...collect, pickupCode: old }, invalid));
  assert.equal((await db.audit()).filter(e => e.reason === 'CODE_REJECTED').length, 1);
  const offer = { ...change(id, 5), incomingAssignmentId: 'assignment' };
  const offerId = randomUUID();
  const offered = await call(desk, 'offerParcelHandover', offer, offerId);
  assert.equal(offered.custody.state, 'OFFERED');
  const accept = { ...change(id, 6), transferId: offered.custody.transferId };
  await restart();
  assert.deepEqual(await call(desk, 'offerParcelHandover', offer, offerId), offered);
  await denied(call(desk, 'collectParcel', { ...collect, expectedVersion: 6 }));
  await denied(call(other, 'acceptParcelHandover', accept));
  await denied(call({ ...incoming, shiftId: 'earlier' }, 'acceptParcelHandover', accept));
  const attempts = await Promise.allSettled([
    call(incoming, 'acceptParcelHandover', accept), call(incoming, 'acceptParcelHandover', accept),
  ]);
  assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1);
  await denied(call(desk, 'offerParcelHandover', offer, offerId));
  const handoff = { ...collect, expectedVersion: 7 };
  await denied(call(desk, 'collectParcel', handoff));
  await restart();
  const keys = [randomUUID(), randomUUID()];
  const collections = await Promise.allSettled(keys.map(key => call(incoming, 'collectParcel', handoff, key)));
  const winners = collections.filter(c => c.status === 'fulfilled');
  assert.equal(winners.length, 1);
  const winner = keys[collections.indexOf(winners[0])];
  const committed = winners[0].value;
  assert.equal(committed.state, 'COLLECTED');
  await restart();
  assert.deepEqual((await call(incoming, 'getVisitorOperationStatus', { id: winner })).outcome,
    { state: 'COMMITTED', resultId: committed.collectionId, version: 8 });
  assert.equal((await call(recipient, 'listParcels', { parcelId: id })).parcels[0].state, 'COLLECTED');
  await denied(call(recipient, 'getParcelPickupCode', { id }));
  await denied(call(recipient, 'requestParcelPickupCode', replace, command));
  const audit = await db.audit();
  assert.equal(audit.filter(a => a.reason === 'ACCEPTED').length, 1);
  assert.equal(audit.filter(a => a.reason === 'COLLECTED').length, 1);
  assert.equal(audit.at(-1)?.shiftId, incoming.shiftId);
  assert.equal((await db.notices()).filter(i => i.purpose === 'PARCEL_CODE').length, 2);
}

async function offboarding(db: Suite, restart: Restart) {
  const visit = await db.call(host, 'createVisit', { ...meeting, invitationId: 're-invite' });
  const identity = {
    specversion: '1.0', schemaversion: schemaVersion, id: randomUUID(), type: 'identity.grant.revoked',
    source: '/services/identity-and-tenancy', tenantid: site.tenant, campusid: site.campus,
    subject: host.grantId, time: window.startsAt, entityversion: 2, datacontenttype: 'application/json',
    correlationid: randomUUID(), causationid: randomUUID(), data: { principalId: host.principal, grantId: host.grantId },
  };
  const cleanup = { ...worker, resource: site.campus };
  const consume = (value: unknown) => db.service.run(cleanup, permissions.consume, s => s.consumeIdentityEvent(value));
  await denied(consume({ ...identity, tenantid: 'other' }));
  await denied(db.service.run(worker, permissions.consume, s => s.consumeIdentityEvent(identity)));
  assert.deepEqual(await consume(identity), { duplicate: false });
  await restart();
  assert.deepEqual(await consume(identity), { duplicate: true });
  await denied(consume({ ...identity, entityversion: 3 }), 'CONFLICT');
  await denied(db.entitlement(visit.members[0].memberId));
  const listed = await db.call(admin, 'listExpectedVisitors', { ...period, visitId: visit.id });
  assert.deepEqual(listed.visits[0].members.map(m => m.state), ['REVOKED', 'REVOKED']);
}

export async function exercise(pool: Pool, restart: Restart): Promise<void> {
  const db = fixture(pool);
  const cold = async () => {
    const fresh = await restart();
    db.restart(fresh);
    return fresh;
  };
  await visits(db, cold);
  await vehicles(db, cold);
  await custody(db, cold);
  await offboarding(db, cold);
}
