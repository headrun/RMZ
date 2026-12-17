import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority, type Input, type OperationName, type Output } from '@rmz/contracts';
import { instantiate } from '../../../../packages/platform-runtime/src/registry.ts';
import type { Service } from '../../../../packages/service-runtime/src/index.ts';
import { withDatabase, withDatabases } from '../../../../tests/postgres/harness.ts';
import { assigned, grants } from '../../runtime/grants.ts';
import type { FixtureContext } from '../../runtime/types.ts';
import { eventValidation, operationsOptions, recipientValidation, seedOperations, seedOperationsFixtures, seedShuttles } from '../operations.ts';
import { iso } from './site.ts';

const access = 'access-and-safety';
const workplace = 'workplace-services';
const visitors = 'visitors-and-parcels';
const forbidden = { code: 'FORBIDDEN' };
function fixture() {
  const sessions: Authority[] = [];
  function actor(portal: string, role: string, resource: string, shiftId?: string) {
    const session = { portal, mfaVerified: true, sessionId: randomUUID(), expiresAtMs: Date.now() + 600_000 };
    const result = grants(session).find(item => item.authority.role === role && item.authority.resource === resource
      && (shiftId === undefined || item.authority.shiftId === shiftId));
    assert.ok(result, 'Missing pilot grant: ' + portal + '/' + role + '/' + resource);
    sessions.push(result.authority);
    return result.authority;
  }
  const current = (candidate: Authority) => sessions.some(active => isDeepStrictEqual(candidate, active));
  const context: FixtureContext = { current, assigned };
  const verify = (a: Authority, permission: string) => current(a) && a.permissions.includes(permission);
  const options = operationsOptions(context);
  return { actor, options, verify, context };
}

async function call<K extends OperationName>(service: Service, actor: Authority, operation: K, input: Input<K>,
  operationId = randomUUID()) {
  const meta = operations[operation];
  const output = await service.dispatch({
    tenant: actor.tenant, campus: actor.campus, authority: actor, operation, input,
    domain: meta.permission.split('.')[0], operationId, correlationId: randomUUID(),
  });
  return meta.output.parse(output) as Output<K>;
}

test('Gate validation consumes a QR once, requires a separate reader observation and checks the active shift', async () => {
  await withDatabase(access, async pool => {
    const { actor, verify, options } = fixture();
    const employee = actor('customer', 'employee', 'employment-headrun');
    const guard = actor('security', 'guard', 'gate-a');
    const service = await instantiate(access, options[access], { pool, key: randomBytes(32), verify });
    const issue = randomUUID();
    const request = { medium: 'ROTATING_QR' as const, issuanceId: randomUUID() };
    const pass = await call(service, employee, 'issueCampusCredential', request, issue);
    assert.ok(Date.parse(pass.expiresAt) <= Date.now() + 90_000);
    await assert.rejects(call(service, employee, 'issueCampusCredential', request, issue), { code: 'UNKNOWN_OUTCOME' });
    const scan = { readerId: guard.resource, scanId: randomUUID(), presentationRef: pass.presentationRef };
    const validation = await call(service, guard, 'validateCampusPass', scan);
    assert.equal(validation.kind, 'EMPLOYEE');
    await assert.rejects(call(service, guard, 'validateCampusPass', { ...scan, scanId: randomUUID() }), { code: 'CONFLICT' });
    assert.deepEqual((await call(service, employee, 'listMyCampusEntries', {})).entries, []);
    const confirm = { id: validation.validationId, expectedVersion: validation.version, passageId: 'pilot-in-' + validation.validationId };
    await assert.rejects(call(service, employee, 'confirmCampusPassage', confirm), forbidden);
    await assert.rejects(call(service, actor('security', 'guard', 'gate-a'), 'confirmCampusPassage', confirm), forbidden);
    await assert.rejects(call(service, guard, 'confirmCampusPassage', { ...confirm, passageId: randomUUID() }), forbidden);
    const command = randomUUID();
    const passage = await call(service, guard, 'confirmCampusPassage', confirm, command);
    assert.equal(passage.direction, 'IN');
    assert.deepEqual(await call(service, guard, 'confirmCampusPassage', confirm), passage);
    assert.equal((await call(service, guard, 'getAccessOperationStatus', { id: command })).resultId, passage.passageId);
    await assert.rejects(call(service, guard, 'confirmCampusPassage', {
      ...confirm, passageId: 'pilot-out-' + confirm.id,
    }), { code: 'CONFLICT' });
    assert.deepEqual((await call(service, employee, 'listMyCampusEntries', {})).entries, [passage]);
    const sos = await call(service, employee, 'createIncident', { signalId: randomUUID() });
    const { alerts } = await call(service, guard, 'listIncidentAlerts', {});
    assert.equal(alerts[0].incidentId, sos.incidentId);
    const change = { id: sos.incidentId, expectedVersion: sos.version };
    await assert.rejects(call(service, { ...guard, shiftId: 'later' }, 'acceptIncident', change), forbidden);
    const accepted = await call(service, guard, 'acceptIncident', change);
    assert.equal(accepted.state, 'ACKNOWLEDGED');
    const checkpoint = { checkpointId: 'north-a', roundId: 'patrol-a', expectedVersion: 1 };
    await assert.rejects(call(service, guard, 'recordPatrolCheckpoint', { ...checkpoint, proofId: 'pilot-lobby-a' }), forbidden);
    const progress = await call(service, guard, 'recordPatrolCheckpoint', { ...checkpoint, proofId: 'pilot-north-a' });
    assert.deepEqual(progress.remainingCheckpointIds, ['lobby-a']);
  });
});

test('Vehicle claims survive restart, alternate observations cannot duplicate them and a held slot is cancellable', async () => {
  await withDatabase('mobility', async (pool, restart) => {
    const { actor, verify, options } = fixture();
    const parking = actor('parking-valet', 'parking', 'parking-a');
    const valet = actor('parking-valet', 'valet', 'parking-a');
    const owner = actor('customer', 'employee', 'parking-a');
    const key = randomBytes(32);
    const service = await instantiate('mobility', options.mobility, { pool, key, verify });
    const proof = { method: 'FASTAG' as const, observationId: 'entry-a' };
    const observed = await call(service, parking, 'identifyParkingVehicle', { proof });
    const input = { vehicleId: observed.vehicleId, bayId: 'bay-a', mode: 'SELF' as const, proof };
    const saved = await call(service, parking, 'openParkingSession', input);
    await assert.rejects(call(service, parking, 'openParkingSession', {
      ...input, proof: { method: 'PLATE', observationId: 'entry-a' },
    }), { code: 'CONFLICT' });
    const fresh = await instantiate('mobility', options.mobility, { pool: await restart(), key, verify });
    assert.deepEqual((await call(fresh, owner, 'listParkingSessions', {})).sessions, [saved]);
    const custody = await call(fresh, valet, 'openParkingSession', {
      mode: 'VALET', vehicleId: 'vehicle-b', bayId: 'bay-b', proof: { method: 'PLATE', observationId: 'entry-b' },
    });
    await call(fresh, owner, 'requestValetReturn', { id: custody.id, expectedVersion: custody.version });
    assert.equal((await call(fresh, valet, 'listValetRequests', {})).requests[0].id, custody.id);
    const [slot] = (await call(fresh, owner, 'listEvSlots', { from: iso(Date.now()) })).slots;
    const held = await call(fresh, owner, 'reserveEvSlot', {
      slotId: slot.id, expectedVersion: slot.version, vehicleId: observed.vehicleId,
    });
    assert.equal(held.state, 'HELD');
    const change = { id: held.id, expectedVersion: held.version };
    await assert.rejects(call(fresh, owner, 'confirmEvReservation', change), { code: 'CONFLICT' });
    assert.equal((await call(fresh, owner, 'cancelEvReservation', change)).state, 'CANCELLED');
    await assert.rejects(call(fresh, { ...owner, campus: 'another' }, 'listParkingSessions', {}), forbidden);
  });
});

test('Shuttle seeding is idempotent, step-free routes and assignments stay in Tower A', async () => {
  await withDatabase(workplace, async pool => {
    const { actor, verify, options } = fixture();
    const store = { [workplace]: { pool, key: randomBytes(32) } };
    await seedShuttles(options, store);
    await seedShuttles(options, store);
    const service = await instantiate(workplace, options[workplace], { ...store[workplace], verify });
    const campus = actor('customer', 'employee', 'headrun-pilot');
    const employee = actor('customer', 'employee', 'tower-a');
    const lobby = actor('front-office', 'lobby-manager', 'tower-a');
    const tech = actor('facilities', 'facilities', 'tower-a');
    const { timetables } = await call(service, campus, 'listShuttleTimetables', {});
    assert.equal(timetables.length, 1);
    assert.ok(timetables[0].runs.length > 1);
    const route = await call(service, employee, 'getIndoorRoute', {
      fromLocationId: 'lobby-a', toLocationId: 'room-a', mapVersion: 1, stepFree: true,
    });
    assert.deepEqual(route.steps.map(item => item.location.id), ['lobby-a', 'lift-a', 'room-a']);
    for (const toLocationId of ['parking-b1', 'parking-b2', 'courtyard', 'stop-a', 'stop-b', 'gym-a', 'studio-a',
      'court-a', 'locker-l12', 'locker-l18', 'room-b', 'room-c', 'shared-space-a', 'shower-step-free', 'shower-standard']) {
      const walk = await call(service, employee, 'getIndoorRoute', {
        fromLocationId: 'lobby-a', toLocationId, mapVersion: 1, stepFree: true,
      });
      assert.equal(walk.steps.at(-1)?.location.id, toLocationId);
    }
    const open = { requestRef: randomUUID(), title: 'Test lamp', details: 'Flickering', photoRef: 'pilot-request-photo' };
    await assert.rejects(call(service, employee, 'createServiceRequest', { ...open, locationId: 'tower-b' }), forbidden);
    await assert.rejects(call(service, employee, 'createServiceRequest', {
      ...open, locationId: 'room-a', photoRef: 'pilot-repair-photo',
    }), forbidden);
    const { id } = await call(service, employee, 'createServiceRequest', { ...open, locationId: 'room-a' });
    const assign = { id, priority: 'HIGH' as const, expectedVersion: 1 };
    await assert.rejects(call(service, lobby, 'assignServiceRequest', { ...assign, assigneeId: 'foreign' }), forbidden);
    await call(service, lobby, 'assignServiceRequest', { ...assign, assigneeId: tech.principal });
    await call(service, tech, 'updateRepairProgress', { id, expectedVersion: 2, progress: 'Checking' });
    const repair = { id, expectedVersion: 3, resolution: 'Pilot repair' };
    await assert.rejects(call(service, tech, 'closeRepair', { ...repair, proofRef: 'other' }), forbidden);
    const proofRef = 'pilot-repair-' + id;
    await assert.rejects(call(service, tech, 'closeRepair', { ...repair, proofRef, repairPhotoRef: 'other' }), forbidden);
    const closed = await call(service, tech, 'closeRepair', { ...repair, proofRef, repairPhotoRef: 'pilot-repair-photo' });
    assert.equal(closed.state, 'CLOSED');
    const details = await call(service, employee, 'getServiceRequest', { id });
    assert.equal(details.photoRef, open.photoRef);
    assert.equal(details.repairPhotoRef, 'pilot-repair-photo');
    const report = { reportRef: randomUUID(), locationId: 'room-a', kind: 'LOST' as const, category: 'Pen', description: 'Ink pen' };
    await assert.rejects(call(service, employee, 'reportWorkplaceItem', { ...report, photoRef: 'other' }), forbidden);
    const lost = await call(service, employee, 'reportWorkplaceItem', { ...report, photoRef: 'pilot-item-photo' });
    assert.equal((await call(service, employee, 'getWorkplaceItem', { id: lost.id })).photoRef, 'pilot-item-photo');
    const thread = await call(service, employee, 'openHelpCase', {
      channel: 'CHAT', caseRef: randomUUID(), subject: 'Wayfinding', body: 'Where are the lifts?',
    });
    await call(service, lobby, 'replyToHelpCase', {
      id: thread.id, expectedVersion: 1, messageRef: randomUUID(), body: 'Near reception.',
    });
    assert.equal((await call(service, employee, 'getHelpHistory', { id: thread.id })).messages.length, 2);
  });
});

test('A tenant can approve an invitation but only reception retains parcel custody', async () => {
  await withDatabase(visitors, async pool => {
    const { actor, options, verify } = fixture();
    const desk = actor('front-office', 'reception', 'desk-a');
    const employee = actor('customer', 'employee', 'tower-a');
    const recipient = actor('customer', 'employee', 'desk-a');
    const admin = actor('tenant', 'tenant-admin', 'headrun');
    const gate = actor('customer', 'employee', 'gate-a');
    const guard = actor('security', 'guard', 'gate-a');
    const arrivals = await instantiate(visitors, options[visitors], { pool, key: randomBytes(32), verify });
    const time = { startsAt: iso(Date.now()), endsAt: iso(Date.now() + 3_600_000) };
    const input: Input<'createVisit'> = {
      ...time, meetingPlaceId: 'lobby-a', invitationId: randomUUID(),
      guests: [{ guestId: 'guest-b', channel: 'EMAIL' }],
    };
    await assert.rejects(call(arrivals, employee, 'createVisit', { ...input, meetingPlaceId: 'elsewhere' }), forbidden);
    const { id, members: [member] } = await call(arrivals, employee, 'createVisit', input);
    assert.equal(member.state, 'PENDING_APPROVAL');
    await call(arrivals, admin, 'approveVisitMember', { id, memberId: member.memberId, expectedVersion: member.version });
    const list = await call(arrivals, desk, 'listExpectedVisitors', { from: time.startsAt, until: time.endsAt, visitId: id });
    assert.equal(list.visits[0].members[0].state, 'EXPECTED');
    assert.equal(list.visits[0].members[0].delivery, 'DELIVERED');
    assert.equal(list.visits[0].arrivalCount, 0);
    const booking = { ...time, kind: 'CAB' as const, gateId: 'gate-a', bookingId: 'booking-cab-a', subjectRef: 'cab-a' };
    await assert.rejects(call(arrivals, gate, 'preapproveVehicleVisit', { ...booking, subjectRef: 'other' }), forbidden);
    const permit = await call(arrivals, gate, 'preapproveVehicleVisit', booking);
    assert.deepEqual((await call(arrivals, guard, 'listVehiclePreapprovals', {})).permits, [permit]);
    const parcel = await call(arrivals, desk, 'logParcel', {
      consignmentId: randomUUID(), recipientId: recipient.principal, locationId: 'desk-a', action: 'RECEIVE',
    });
    const release = await call(arrivals, recipient, 'decideParcelRelease', {
      id: parcel.id, expectedVersion: parcel.version, decision: 'APPROVED',
    });
    assert.equal(release.state, 'HELD');
    assert.equal(release.custody.state, 'ACCEPTED');
  });
});

test('Only the scoped host can replace an eligible delivery, preserving the other roster members', async () => {
  await withDatabase(visitors, async (pool, restart) => {
    const { actor, options, verify } = fixture();
    const host = actor('customer', 'employee', 'tower-a');
    const desk = actor('front-office', 'reception', 'desk-a');
    const key = randomBytes(32);
    const service = await instantiate(visitors, options[visitors], { pool, key, verify });
    const window = { from: iso(Date.now()), until: iso(Date.now() + 3_600_000) };
    const guests: Input<'createVisit'>['guests'] = [
      { guestId: 'guest-001', channel: 'SMS' }, { guestId: 'guest-250', channel: 'EMAIL' },
      { guestId: 'guest-b', channel: 'EMAIL' },
    ];
    const invalid = [...guests, guests[0], { guestId: 'guest-251', channel: 'EMAIL' as const }];
    assert.deepEqual((await call(service, host, 'reviewVisitRoster', { guests: invalid })).issues,
      [{ row: 4, reason: 'DUPLICATE' }, { row: 5, reason: 'INELIGIBLE' }]);
    const visit = await call(service, host, 'createVisit', {
      invitationId: randomUUID(), guests, startsAt: window.from, endsAt: window.until, meetingPlaceId: 'cafe-a',
    });
    const before = (await call(service, host, 'listExpectedVisitors', window)).visits[0];
    assert.equal(before.arrivalCount, 0);
    assert.deepEqual(before.members.map(m => m.delivery), ['FAILED', 'DELIVERED', 'HELD']);
    const resend = { id: visit.id, memberId: visit.members[0].memberId, expectedVersion: 1, channel: 'WHATSAPP' as const };
    const op = randomUUID();
    await assert.rejects(call(service, desk, 'reissueVisitMember', resend), forbidden);
    await assert.rejects(call(service, host, 'reissueVisitMember', {
      ...resend, memberId: visit.members[2].memberId,
    }), { code: 'CONFLICT' });
    const sent = await call(service, host, 'reissueVisitMember', resend, op);
    assert.equal(sent.delivery, 'QUEUED');
    const fresh = await instantiate(visitors, options[visitors], { pool: await restart(), key, verify });
    assert.deepEqual(await call(fresh, host, 'reissueVisitMember', resend, op), sent);
    await assert.rejects(call(fresh, host, 'reissueVisitMember', resend), { code: 'VERSION_CONFLICT' });
    const after = (await call(fresh, host, 'listExpectedVisitors', window)).visits[0];
    assert.deepEqual(after.members.slice(1), before.members.slice(1));
    assert.equal(after.members[0].channel, 'WHATSAPP');
    assert.equal(after.members[0].delivery, 'DELIVERED');
    assert.equal(after.arrivalCount, 0);
    assert.deepEqual((await call(fresh, host, 'getVisitorOperationStatus', { id: op })).outcome,
      { state: 'COMMITTED', resultId: resend.memberId, version: 2 });
    await call(fresh, host, 'revokeVisitMember', { id: visit.id, memberId: sent.memberId, expectedVersion: 2 });
    await assert.rejects(call(fresh, host, 'reissueVisitMember', { ...resend, expectedVersion: 3 }), { code: 'CONFLICT' });
  });
});

test('Drills, matched claims and parcel release retain independent proofs through a pilot restart', async t => {
  await withDatabases([access, visitors, workplace], async db => {
    const { actor, options, verify, context } = fixture();
    const employee = actor('customer', 'employee', 'employment-headrun');
    const host = actor('customer', 'employee', 'tower-a');
    const recipient = actor('customer', 'employee', 'desk-a');
    const desk = actor('front-office', 'reception', 'desk-a');
    const anotherSession = actor('front-office', 'reception', 'desk-a');
    const incoming = actor('front-office', 'reception', 'desk-a', 'shift-reception-b');
    const guard = actor('security', 'guard', 'gate-a');
    const organiser = actor('partner', 'organiser', 'organiser-a');
    const store = {
      [access]: { pool: db[access].pool, key: randomBytes(32) },
      [visitors]: { pool: db[visitors].pool, key: randomBytes(32) },
      [workplace]: { pool: db[workplace].pool, key: randomBytes(32) },
    };
    let time = Date.now();
    options[access].now = () => time;
    const setup = async () => {
      context.verifyRecipient = recipientValidation(options, store);
      context.currentDuty = (duty, permission) => assigned(duty, permission) && duty.grantId === organiser.grantId;
      context.verifyEventPass = eventValidation(options, store, context);
      await seedOperationsFixtures(options, store, assigned);
      return {
        scan: await instantiate(access, options[access], { ...store[access], verify }),
        parcels: await instantiate(visitors, options[visitors], { ...store[visitors], verify }),
        help: await instantiate(workplace, options[workplace], { ...store[workplace], verify }),
      };
    };
    await setup();
    let { scan, parcels, help } = await setup();
    const invitation = await seedOperations(options, store, assigned);
    assert.ok(invitation?.matchedItemId);
    const [notice] = (await call(scan, employee, 'listCampusAlerts', {})).alerts;
    const { broadcastId: id, version: expectedVersion } = notice;
    const [match] = (await call(help, recipient, 'listWorkplaceItems', {})).items;
    const [parcel] = (await call(parcels, recipient, 'listParcels', {})).parcels;
    await t.test('An acknowledgement is personal and is not proof of provider delivery', async () => {
      assert.equal(notice.kind, 'DRILL');
      const change = { id, expectedVersion };
      await assert.rejects(call(scan, guard, 'acknowledgeCampusAlert', change), forbidden);
      await assert.rejects(call(scan, employee, 'acknowledgeCampusAlert', { id, expectedVersion: 0 }),
        { code: 'VERSION_CONFLICT' });
      const recorded = await call(scan, employee, 'acknowledgeCampusAlert', change);
      assert.deepEqual(await call(scan, employee, 'acknowledgeCampusAlert', change), recorded);
      assert.equal((await call(scan, guard, 'listCampusAlerts', {})).alerts[0].acknowledgedAt, undefined);
    });
    const pass = (medium: Input<'issueCampusCredential'>['medium'] = 'ROTATING_QR') =>
      call(scan, employee, 'issueCampusCredential', { issuanceId: randomUUID(), medium });
    await t.test('One-use pilot media retain the employee entitlement at the authorised event door', async () => {
      const verifyEvent = context.verifyEventPass!;
      const original = await pass();
      for (const medium of ['APPLE_WALLET', 'GOOGLE_WALLET', 'NFC'] as const) {
        const next = await pass(medium);
        assert.equal(next.passId, original.passId);
        assert.equal(next.medium, medium);
      }
      const scanInput = { eventId: 'pilot-event', doorId: 'door-a', presentationRef: original.presentationRef, expectedVersion: 1 };
      assert.equal(await verifyEvent(organiser, { ...scanInput, doorId: 'other' }, randomUUID()), undefined);
      assert.equal(await verifyEvent({ ...organiser, shiftId: 'old' }, scanInput, randomUUID()), undefined);
      const proof = await verifyEvent(organiser, scanInput, randomUUID());
      assert.equal(proof?.personId, employee.principal);
      assert.equal(proof?.validation.purpose, 'EVENT');
      await assert.rejects(verifyEvent(organiser, scanInput, randomUUID()), { code: 'CONFLICT' });
      assert.deepEqual((await call(scan, employee, 'listMyCampusEntries', {})).entries, []);
    });
    const claimRequest = { itemId: match.id, ownership: 'Pilot back cover detail' };
    const claim = await call(help, recipient, 'createItemClaim', claimRequest);
    await t.test('Matched summaries exclude visitor possessions, private descriptions and other grants', async () => {
      assert.equal(match.matched, true);
      assert.equal(match.state, 'HELD');
      assert.equal(match.kind, 'FOUND');
      assert.notEqual(match.id, invitation.matchedItemId);
      assert.ok(!('description' in match));
      assert.deepEqual((await call(help, host, 'listWorkplaceItems', {})).items, []);
      await assert.rejects(call(help, recipient, 'getWorkplaceItem', { id: match.id }), forbidden);
      await assert.rejects(call(help, recipient, 'createItemClaim', { ...claimRequest, itemId: invitation.matchedItemId! }), forbidden);
      await assert.rejects(call(help, host, 'createItemClaim', claimRequest), forbidden);
      await assert.rejects(call(help, recipient, 'createItemClaim', claimRequest), { code: 'CONFLICT' });
      await assert.rejects(call(help, desk, 'reviewItemClaim', {
        id: claim.id, expectedVersion: 1, decision: 'VERIFY', decisionRef: 'other',
      }), forbidden);
      await call(help, desk, 'reviewItemClaim', {
        id: claim.id, expectedVersion: 1, decision: 'VERIFY', decisionRef: 'pilot-verify-' + claim.id,
      });
    });
    const codeInput = { id: parcel.id, expectedVersion: parcel.version, reason: 'INITIAL' as const };
    await assert.rejects(call(parcels, recipient, 'requestParcelPickupCode', codeInput), forbidden);
    const approval = await call(parcels, recipient, 'decideParcelRelease', {
      id: parcel.id, decision: 'APPROVED', expectedVersion: parcel.version,
    });
    const parcelRef = { id: parcel.id };
    await assert.rejects(call(parcels, recipient, 'getParcelPickupCode', parcelRef), { code: 'NOT_FOUND' });
    const requested = await call(parcels, recipient, 'requestParcelPickupCode', { ...codeInput, expectedVersion: approval.version });
    assert.ok(!('pickupCode' in requested));
    const current = await call(parcels, recipient, 'getParcelPickupCode', parcelRef);
    for (const name of [access, visitors, workplace] as const) store[name].pool = await db[name].restart();
    ({ scan, parcels, help } = await setup());
    await t.test('Restart retains acknowledgement, approved claim and accepted custody', async () => {
      const alerts = await call(scan, employee, 'listCampusAlerts', {});
      assert.equal(alerts.alerts.length, 1);
      assert.ok(alerts.alerts[0].acknowledgedAt);
      const [held] = (await call(help, recipient, 'listItemClaims', {})).claims;
      assert.equal(held.state, 'VERIFIED');
      const transfer = { id: match.id, expectedVersion: match.version, recipientId: incoming.principal };
      await assert.rejects(call(help, desk, 'offerItemCustody', { ...transfer, recipientId: desk.principal }), forbidden);
      const offered = await call(help, desk, 'offerItemCustody', transfer);
      const take = { id: match.id, expectedVersion: offered.version };
      await assert.rejects(call(help, desk, 'acceptItemCustody', take), forbidden);
      assert.equal((await call(help, incoming, 'listWorkplaceItems', {})).items.find(i => i.id === match.id)?.awaitingMe, true);
      const accepted = await call(help, incoming, 'acceptItemCustody', take);
      assert.equal((await call(help, incoming, 'listWorkplaceItems', {})).items.find(i => i.id === match.id)?.mine, true);
      const receipt = { id: held.id, expectedVersion: held.version, expectedItemVersion: accepted.version,
        receiptRef: 'pilot-return-' + held.id };
      await assert.rejects(call(help, desk, 'recordItemReturn', receipt), forbidden);
      const returned = await call(help, incoming, 'recordItemReturn', receipt);
      assert.equal(returned.state, 'RETURNED');
      assert.equal((await call(help, recipient, 'listWorkplaceItems', {})).items.length, 0);
      assert.equal((await call(parcels, desk, 'listParcels', {})).parcels.length, 1);
      assert.deepEqual(await call(parcels, recipient, 'getParcelPickupCode', parcelRef), current);
      await assert.rejects(call(parcels, desk, 'getParcelPickupCode', parcelRef), forbidden);
    });
    await t.test('Collection requires a live same-session employee pass bound to this parcel and a separate pickup code', async () => {
      const handover = await call(parcels, desk, 'offerParcelHandover', {
        id: parcel.id, expectedVersion: current.version, incomingAssignmentId: incoming.shiftId!,
      });
      assert.ok(handover.custody.state === 'OFFERED');
      assert.equal((await call(parcels, incoming, 'listParcels', {})).parcels[0].awaitingMe, true);
      await assert.rejects(call(parcels, recipient, 'getParcelPickupCode', parcelRef), forbidden);
      const transfer = { id: parcel.id, expectedVersion: handover.version, transferId: handover.custody.transferId };
      await assert.rejects(call(parcels, desk, 'acceptParcelHandover', transfer), forbidden);
      const accepted = await call(parcels, incoming, 'acceptParcelHandover', transfer);
      assert.equal((await call(parcels, incoming, 'listParcels', {})).parcels[0].mine, true);
      assert.equal((await call(parcels, desk, 'listParcels', {})).parcels[0].mine, false);
      assert.equal((await call(parcels, recipient, 'getParcelPickupCode', parcelRef)).pickupCode, current.pickupCode);
      const offerBack = await call(parcels, incoming, 'offerParcelHandover', {
        id: parcel.id, expectedVersion: accepted.version, incomingAssignmentId: desk.shiftId!,
      });
      assert.ok(offerBack.custody.state === 'OFFERED');
      const resumed = await call(parcels, desk, 'acceptParcelHandover', {
        id: parcel.id, expectedVersion: offerBack.version, transferId: offerBack.custody.transferId,
      });
      const scanFor = async (parcelId: string) => (await call(scan, desk, 'validateCampusPass', {
        readerId: desk.resource, scanId: 'parcel-' + parcelId + '-' + randomUUID(), presentationRef: (await pass()).presentationRef,
      })).validationId;
      const collect = {
        ...parcelRef, expectedVersion: resumed.version, locationId: desk.resource,
        pickupCode: current.pickupCode, recipientProofId: await scanFor('other'),
      };
      await assert.rejects(call(parcels, desk, 'collectParcel', collect), forbidden);
      collect.recipientProofId = await scanFor(parcel.id);
      time += 31_000;
      await assert.rejects(call(parcels, desk, 'collectParcel', collect), { code: 'EXPIRED' });
      collect.recipientProofId = await scanFor(parcel.id);
      await assert.rejects(call(parcels, anotherSession, 'collectParcel', collect), forbidden);
      await assert.rejects(call(parcels, desk, 'collectParcel', { ...collect, locationId: 'gate-a' }), forbidden);
      await assert.rejects(call(parcels, desk, 'collectParcel', {
        ...collect, pickupCode: current.pickupCode === '000000' ? '999999' : '000000',
      }), forbidden);
      const outcomes = await Promise.allSettled([call(parcels, desk, 'collectParcel', collect), call(parcels, desk, 'collectParcel', collect)]);
      assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 1);
      await assert.rejects(call(parcels, recipient, 'getParcelPickupCode', parcelRef), forbidden);
      await seedOperationsFixtures(options, store, assigned);
      const final = await call(parcels, recipient, 'listParcels', {});
      assert.equal(final.parcels.length, 1);
      assert.equal(final.parcels[0].state, 'COLLECTED');
      assert.deepEqual((await call(help, recipient, 'listWorkplaceItems', {})).items, []);
    });
  });
});
