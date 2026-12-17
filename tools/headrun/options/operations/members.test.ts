import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import type { Authority, Input, OperationName } from '@rmz/contracts';
import { instantiate } from '../../../../packages/platform-runtime/src/registry.ts';
import type { Service } from '../../../../packages/service-runtime/src/index.ts';
import { withDatabase } from '../../../../tests/postgres/harness.ts';
import { assignmentMatches, dutyAssignment, employeeAssignments } from '../../runtime/grants.ts';
import type { FixtureContext } from '../../runtime/types.ts';
import { staffSlots } from '../../staff/contracts.ts';
import { call } from '../commerce/common.ts';
import { eventValidation, operationsOptions, recipientValidation, seedShuttles } from '../operations.ts';
import { mobilitySource } from './mobility.ts';
import { iso, site } from './site.ts';
import { memberVehicleId } from './vehicles.ts';

const forbidden = { code: 'FORBIDDEN' };
const missing = { code: 'NOT_FOUND' };
type Assignment = Omit<Authority, 'sessionId'>;

function setup() {
  const sessions: Authority[] = [];
  const duties = new Map<string, Assignment>();
  const directory = new Map<string, Assignment[]>();
  function login(row: Assignment, sessionId = randomUUID()) {
    const actor = { ...row, sessionId };
    sessions.push(actor);
    return actor;
  }
  function member(tester = false) {
    const rows = employeeAssignments(tester ? undefined : {
      ...site, principal: randomUUID(), employmentId: randomUUID(), grantId: randomUUID(),
      grantVersion: 2, grantStartsAtMs: Date.now() - 1_000, level: 2,
    });
    assert(rows.length > 1);
    directory.set(rows[0].principal, rows);
    const session = randomUUID();
    function grant(resource: string) {
      const row = rows.find(item => item.resource === resource);
      assert(row);
      return login(row, session);
    }
    return {
      primary: login(rows[0], session), tower: grant('tower-a'), desk: grant('desk-a'), parking: grant('parking-a'),
      campus: grant(site.campus), gate: grant('gate-a'), revoke: () => directory.delete(rows[0].principal),
    };
  }
  function staff(portal: string, role: string, relief = false, employment?: Authority) {
    const slot = staffSlots.find(row => row.portal === portal && row.role === role &&
      row.slotId.startsWith('pilot-' + role + '-b-') === relief);
    assert(slot);
    const duty = dutyAssignment(slot.slotId, {
      ...slot, principal: employment?.principal ?? randomUUID(), employmentId: employment?.resource ?? randomUUID(), revision: 1,
      startsAtMs: Date.now() - 1_000, endsAtMs: Date.now() + 3_600_000,
    });
    assert(duty);
    duties.set(slot.slotId, duty);
    return login(duty);
  }
  const assigned: FixtureContext['assigned'] = (actor, permission) =>
    (actor.role === 'employee' ? directory.get(actor.principal) ?? [] : [...duties.values()])
      .some(row => assignmentMatches(row, actor, permission));
  const current = (actor: Authority) => assigned(actor) && sessions.some(row => isDeepStrictEqual(actor, row));
  const context: FixtureContext = {
    assigned, current, duty: slot => duties.get(slot), currentDuty: assigned,
    employee(principal, resource) {
      const rows = directory.get(principal);
      return resource ? rows?.find(row => row.resource === resource) : rows?.[0];
    },
    employees: () => [...directory.values()].map(rows => rows[0]),
  };
  const verify = (actor: Authority, permission: string) => current(actor) && actor.permissions.includes(permission);
  return { first: member(), second: member(), tester: member(true), member, staff, context, verify,
    options: operationsOptions(context) };
}

function requests(service: Service) {
  return <K extends OperationName>(actor: Authority, operation: K, input: Input<K>, id = randomUUID()) =>
    call(service, actor, operation, input, id);
}

test('Pass, entry, event, parcel scan and SOS use the active employee and the assigned guard shift', async () => {
  const name = 'access-and-safety';
  await withDatabase(name, async (pool, restart) => {
    const { first, second, tester, staff, context, options, verify } = setup();
    // createServiceApp installs a shallow copy before any guard signs in.
    const installed = Object.freeze({ ...options[name] });
    const store = { [name]: { pool, key: randomBytes(32) } };
    const connect = async () => requests(await instantiate(name, installed, { ...store[name], verify }));
    let send = await connect();
    const guard = staff('security', 'guard');
    const desk = staff('front-office', 'reception');
    const organiser = staff('partner', 'organiser');
    const roundId = 'patrol-' + guard.shiftId;
    assert.equal((await send(guard, 'getPatrolRound', { id: roundId })).roundId, roundId);
    assert.deepEqual((await send(guard, 'listIncidentAlerts', {})).alerts, []);
    assert.deepEqual((await send(guard, 'listGateExceptions', { id: guard.resource })).exceptions, []);
    const issue = { issuanceId: randomUUID(), medium: 'ROTATING_QR' as const };
    const pass = await send(first.primary, 'issueCampusCredential', issue);
    const other = await send(second.primary, 'issueCampusCredential', issue);
    assert.notEqual(pass.passId, other.passId);
    const scan = { readerId: guard.resource, scanId: randomUUID(), presentationRef: pass.presentationRef };
    const check = await send(guard, 'validateCampusPass', scan);
    const passage = await send(guard, 'confirmCampusPassage', {
      id: check.validationId, expectedVersion: check.version, passageId: 'pilot-in-' + check.validationId,
    });
    const signal = { signalId: randomUUID() };
    const key = randomUUID();
    const sos = await send(first.primary, 'createIncident', signal, key);
    const incident = { id: sos.incidentId };
    await send(guard, 'acceptIncident', { ...incident, expectedVersion: sos.version });
    store[name].pool = await restart();
    send = await connect();
    assert.deepEqual(await send(first.primary, 'createIncident', signal, key), sos);
    assert.equal((await send(first.primary, 'getIncident', incident)).state, 'ACKNOWLEDGED');
    assert.deepEqual((await send(first.primary, 'listMyCampusEntries', {})).entries, [passage]);
    for (const actor of [second.primary, tester.primary]) {
      assert.deepEqual((await send(actor, 'listMyCampusEntries', {})).entries, []);
      assert.deepEqual((await send(actor, 'listIncidentAlerts', {})).alerts, []);
      await assert.rejects(send(actor, 'getIncident', incident), forbidden);
      await assert.rejects(send(actor, 'getAccessOperationStatus', { id: key }), forbidden);
    }
    const verifyEvent = eventValidation(options, store, context);
    const event = { eventId: 'campus-event', doorId: 'door-a', presentationRef: other.presentationRef, expectedVersion: 1 };
    const op = randomUUID();
    const result = await verifyEvent(organiser, event, op);
    assert.equal(result?.personId, second.primary.principal);
    assert.deepEqual(await verifyEvent(organiser, event, op), result);
    const parcelId = randomUUID();
    const proof = await send(first.primary, 'issueCampusCredential', { issuanceId: randomUUID(), medium: 'NFC' });
    const validation = await send(desk, 'validateCampusPass', {
      readerId: desk.resource, scanId: 'parcel-' + parcelId + '-' + randomUUID(), presentationRef: proof.presentationRef,
    });
    const verifyRecipient = recipientValidation(options, store);
    const receipt = { ...site, authority: desk, resource: desk.resource, locationId: desk.resource, parcelId,
      recipientProofId: validation.validationId, recipientId: first.primary.principal };
    assert.equal(await verifyRecipient(receipt), true);
    assert.equal(await verifyRecipient({ ...receipt, recipientId: second.primary.principal }), false);
    const checkpoint = { roundId, checkpointId: 'north-a', expectedVersion: 1, proofId: roundId + '-north-a' };
    await assert.rejects(send(guard, 'recordPatrolCheckpoint', { ...checkpoint, proofId: 'pilot-north-a' }), forbidden);
    assert.deepEqual((await send(guard, 'recordPatrolCheckpoint', checkpoint)).remainingCheckpointIds, ['lobby-a']);
    const replacement = staff('security', 'guard');
    await assert.rejects(send(replacement, 'getPatrolRound', { id: roundId }), forbidden);
    const next = 'patrol-' + replacement.shiftId;
    await send(replacement, 'recordPatrolCheckpoint', { ...checkpoint, roundId: next, proofId: next + '-north-a' });
    const stale = await send(first.primary, 'issueCampusCredential', { ...issue, issuanceId: randomUUID() });
    first.revoke();
    await assert.rejects(send(replacement, 'validateCampusPass', {
      ...scan, scanId: randomUUID(), presentationRef: stale.presentationRef,
    }), forbidden);
    await assert.rejects(async () => verifyRecipient(receipt), forbidden);
    assert.notEqual((await send(second.primary, 'createIncident', signal)).incidentId, sos.incidentId);
  });
});

test('Visitor, preapproval and parcel references cannot move between employees or reception duties', async () => {
  const domain = 'visitors-and-parcels';
  await withDatabase(domain, async (pool, restart) => {
    const { first, second, tester, staff, options, verify } = setup();
    const desk = staff('front-office', 'reception'), next = staff('front-office', 'reception', true);
    const guard = staff('security', 'guard');
    const store = { pool, key: randomBytes(32), verify };
    const connect = async () => requests(await instantiate(domain, options[domain], store));
    let send = await connect();
    const time = { startsAt: iso(Date.now()), endsAt: iso(Date.now() + 3_600_000) };
    const window = { from: time.startsAt, until: time.endsAt };
    const invite = await send(first.tower, 'createVisit', { ...time, invitationId: randomUUID(),
      meetingPlaceId: 'lobby-a', guests: [{ guestId: 'guest-002', channel: 'EMAIL' }] });
    const permit = await send(first.gate, 'preapproveVehicleVisit', {
      ...time, gateId: 'gate-a', kind: 'CAB', subjectRef: 'cab-002', bookingId: 'booking-cab-002',
    });
    const parcel = await send(desk, 'logParcel', {
      action: 'RECEIVE', consignmentId: randomUUID(), recipientId: first.primary.principal, locationId: desk.resource,
    });
    const approval = { id: parcel.id, expectedVersion: parcel.version, decision: 'APPROVED' as const };
    for (const peer of [second, tester]) {
      assert.deepEqual((await send(peer.tower, 'listExpectedVisitors', window)).visits, []);
      await assert.rejects(send(peer.tower, 'revokeVisitMember', {
        id: invite.id, memberId: invite.members[0].memberId, expectedVersion: invite.members[0].version,
      }), forbidden);
      assert.deepEqual((await send(peer.gate, 'listVehiclePreapprovals', {})).permits, []);
      await assert.rejects(send(peer.gate, 'revokeVehiclePreapproval', { id: permit.id, expectedVersion: permit.version }), forbidden);
      assert.deepEqual((await send(peer.desk, 'listParcels', {})).parcels, []);
      await assert.rejects(send(peer.desk, 'decideParcelRelease', approval), forbidden);
    }
    const approved = await send(first.desk, 'decideParcelRelease', approval);
    const offered = await send(desk, 'offerParcelHandover', {
      id: parcel.id, expectedVersion: approved.version, incomingAssignmentId: next.shiftId!,
    });
    assert(offered.custody.state === 'OFFERED');
    const transfer = { id: parcel.id, expectedVersion: offered.version, transferId: offered.custody.transferId };
    store.pool = await restart();
    send = await connect();
    await assert.rejects(send(desk, 'acceptParcelHandover', transfer), forbidden);
    await send(next, 'acceptParcelHandover', transfer);
    assert.equal((await send(first.desk, 'listParcels', {})).parcels[0].release, 'APPROVED');
    assert.equal((await send(first.tower, 'listExpectedVisitors', window)).visits[0].hostId, first.primary.principal);
    assert.deepEqual((await send(guard, 'listVehiclePreapprovals', {})).permits, [permit]);
    first.revoke();
    assert.deepEqual((await send(guard, 'listVehiclePreapprovals', {})).permits, []);
    await assert.rejects(send(next, 'logParcel', {
      action: 'RECEIVE', consignmentId: randomUUID(), recipientId: first.primary.principal, locationId: next.resource,
    }), forbidden);
  });
});

test('Valet, parking and charging bind one synthetic vehicle and payment source to each employment', async () => {
  await withDatabase('mobility', async (pool, restart) => {
    const { first, second, tester, staff, options, verify } = setup();
    const owner = first.parking, other = second.parking;
    const valet = staff('parking-valet', 'valet'), relief = staff('parking-valet', 'valet', true);
    const parking = staff('parking-valet', 'parking');
    const db = { pool, key: randomBytes(32) };
    const connect = async () => requests(await instantiate('mobility', options.mobility, { ...db, verify }));
    let send = await connect();
    const { vehicles } = await send(owner, 'listMobilityVehicles', {});
    assert.equal(vehicles.length, 1);
    const vehicleId = vehicles[0].id;
    assert.equal(vehicleId, memberVehicleId(owner.principal, first.primary.resource));
    assert.notEqual(vehicleId, memberVehicleId(owner.principal, randomUUID()));
    assert.equal((await send(tester.parking, 'listMobilityVehicles', {})).vehicles.length, 8);
    const [secondCar] = (await send(other, 'listMobilityVehicles', {})).vehicles;
    assert.notEqual(secondCar.id, vehicleId);
    for (const car of [secondCar.id, 'vehicle-a']) {
      await assert.rejects(send(owner, 'requestValetDropoff', { vehicleId: car, termsAccepted: true }), forbidden);
    }
    const op = randomUUID();
    const request = { vehicleId, termsAccepted: true as const };
    const drop = await send(owner, 'requestValetDropoff', request, op);
    assert.deepEqual((await send(other, 'listValetDropoffs', {})).dropoffs, []);
    await assert.rejects(send(other, 'getMobilityOperation', { id: op }), forbidden);
    const suffix = vehicleId.slice('vehicle-'.length);
    const proof = { method: 'PLATE' as const, observationId: 'entry-' + suffix + '-' + drop.id };
    const parkingSession = await send(valet, 'openParkingSession', { vehicleId, proof, mode: 'VALET', bayId: 'bay-a' });
    const { id } = parkingSession;
    const retrieval = await send(owner, 'requestValetReturn', { id, expectedVersion: parkingSession.version });
    const handover = await send(valet, 'offerValetCustody', {
      id, expectedVersion: retrieval.version, assignmentId: relief.shiftId!,
    });
    assert(handover.service.mode === 'VALET' && handover.service.custody.handoverId);
    const transfer = await send(relief, 'acceptValetCustody', {
      id, expectedVersion: handover.version, handoverId: handover.service.custody.handoverId,
    });
    const ready = await send(relief, 'markValetReady', { id, expectedVersion: transfer.version });
    db.pool = await restart();
    send = await connect();
    assert.deepEqual(await send(owner, 'requestValetDropoff', request, op), drop);
    assert.deepEqual((await send(owner, 'listMobilityVehicles', {})).vehicles, vehicles);
    for (const peer of [other, tester.parking]) {
      assert.deepEqual((await send(peer, 'listParkingSessions', {})).sessions, []);
      await assert.rejects(send(peer, 'getValetPin', { id }), missing);
    }
    const { pin } = await send(owner, 'getValetPin', { id });
    const returned = await send(relief, 'returnValetVehicle', { id, expectedVersion: ready.version, pin });
    const exit = await send(parking, 'requestParkingExit', {
      id, expectedVersion: returned.version, proof: { method: 'FASTAG', observationId: 'exit-' + suffix + '-' + id },
    });
    const charge = await mobilitySource(parking, 'PARKING', id, options.mobility, db);
    assert.equal(charge.obligationId, exit.settlement.obligationId);
    assert.equal(charge.payerId, owner.principal);
    assert.equal(charge.employmentId, first.primary.resource);
    await assert.rejects(mobilitySource(other, 'PARKING', id, options.mobility, db), forbidden);
    const [slot] = (await send(owner, 'listEvSlots', { from: iso(Date.now() + 600_000) })).slots;
    const reserve = { slotId: slot.id, expectedVersion: slot.version, vehicleId };
    await assert.rejects(send(other, 'reserveEvSlot', reserve), forbidden);
    const held = await send(owner, 'reserveEvSlot', reserve);
    const ev = await mobilitySource(owner, 'EV', held.id, options.mobility, db);
    assert.equal(ev.payerId, owner.principal);
    assert.equal(ev.employmentId, first.primary.resource);
    await assert.rejects(mobilitySource(other, 'EV', held.id, options.mobility, db), missing);
    first.revoke();
    await assert.rejects(mobilitySource(parking, 'PARKING', id, options.mobility, db), forbidden);
    assert.equal(options.mobility.eligible?.(parking, vehicleId), false);
    assert.equal(options.mobility.eligible?.(parking, secondCar.id), true);
  });
});

test('Tower service, help, travel, and desk custody stay with the original employee', async () => {
  const domain = 'workplace-services';
  await withDatabase(domain, async (pool, restart) => {
    const { first, second, tester, member, staff, options, verify } = setup();
    const lobby = staff('front-office', 'lobby-manager');
    const operator = member();
    const desk = staff('front-office', 'reception', false, operator.primary);
    const tech = staff('facilities', 'facilities');
    const db = { pool, key: randomBytes(32) };
    await seedShuttles(options, { [domain]: db });
    const connect = async () => requests(await instantiate(domain, options[domain], { ...db, verify }));
    let send = await connect();
    assert.equal((await send(first.campus, 'listShuttleTimetables', {})).timetables.length, 1);
    assert.equal((await send(first.tower, 'listDeliveryDestinations', {})).destinations[0].destinationId, 'desk-a');
    const op = randomUUID();
    const request = { requestRef: randomUUID(), locationId: 'room-a', title: 'Lamp', details: 'Test lamp',
      photoRef: 'pilot-request-photo' };
    const job = await send(first.tower, 'createServiceRequest', request, op);
    const thread = await send(first.tower, 'openHelpCase', {
      caseRef: randomUUID(), channel: 'CHAT', subject: 'Route', body: 'How do I find the stop?',
    });
    const assignment = { id: job.id, expectedVersion: job.version, priority: 'HIGH' as const };
    await assert.rejects(send(lobby, 'assignServiceRequest', { ...assignment, assigneeId: 'pilot-facilities' }), forbidden);
    const assigned = await send(lobby, 'assignServiceRequest', { ...assignment, assigneeId: tech.principal });
    await send(tech, 'updateRepairProgress', { id: job.id, expectedVersion: assigned.version, progress: 'In progress' });
    await send(tech, 'closeRepair', {
      id: job.id, expectedVersion: assigned.version + 1, resolution: 'Done', proofRef: 'pilot-repair-' + job.id,
    });
    // Reception can only link an explicitly selected employee filing. Neither
    // a matching label nor knowing the found item's ID grants another account access.
    const report = { kind: 'LOST' as const, locationId: 'lobby-a', category: 'Notebook',
      reportRef: randomUUID(), description: 'Private lost description', photoRef: 'pilot-item-photo' };
    const lost = await send(first.tower, 'reportWorkplaceItem', report);
    const unrelated = await send(second.tower, 'reportWorkplaceItem', { ...report, reportRef: randomUUID() });
    assert.deepEqual((await send(desk, 'listWorkplaceItems', {})).items, [lost, unrelated]);
    await assert.rejects(send(desk, 'getWorkplaceItem', { id: lost.id }), missing);
    const found = { kind: 'FOUND' as const, locationId: 'lobby-a', reportRef: randomUUID(),
      category: 'Notebook', description: 'Private desk description', matchedLostReportId: lost.id };
    await assert.rejects(send(first.tower, 'reportWorkplaceItem', found), forbidden);
    await assert.rejects(send(desk, 'reportWorkplaceItem', { ...found, matchedLostReportId: randomUUID() }), forbidden);
    const intakeId = randomUUID();
    const item = await send(desk, 'reportWorkplaceItem', found, intakeId);
    assert.deepEqual(await send(desk, 'getWorkplaceItem', { id: item.id }), { ...item, description: found.description });
    assert.deepEqual((await send(first.desk, 'listWorkplaceItems', {})).items, []);
    assert.deepEqual((await send(operator.desk, 'listWorkplaceItems', {})).items, []);
    assert.deepEqual((await send(desk, 'listWorkplaceItems', {})).items, [item, unrelated]);
    await assert.rejects(send(desk, 'reportWorkplaceItem', { ...found, reportRef: randomUUID() }), { code: 'CONFLICT' });
    const held = await send(desk, 'acceptItemCustody', { id: item.id, expectedVersion: item.version });
    const claimRequest = { itemId: item.id, ownership: 'Private test details' };
    const claimId = randomUUID();
    const claim = await send(first.desk, 'createItemClaim', claimRequest, claimId);
    db.pool = await restart();
    send = await connect();
    assert.equal((await send(first.tower, 'getServiceRequest', { id: job.id })).state, 'CLOSED');
    assert.equal((await send(first.tower, 'getHelpHistory', { id: thread.id })).messages.length, 1);
    assert.deepEqual(await send(desk, 'reportWorkplaceItem', found, intakeId), item);
    assert.deepEqual(await send(first.desk, 'createItemClaim', claimRequest, claimId), claim);
    assert.deepEqual((await send(first.desk, 'listWorkplaceItems', {})).items, [{ ...held, matched: true }]);
    assert.deepEqual((await send(first.tower, 'listWorkplaceItems', {})).items, [lost]);
    assert.deepEqual(await send(first.desk, 'getItemClaim', { id: claim.id }), { ...claim, ownership: claimRequest.ownership });
    await assert.rejects(send(first.desk, 'getWorkplaceItem', { id: item.id }), forbidden);
    for (const peer of [second, tester, operator]) {
      assert.deepEqual((await send(peer.tower, 'listServiceRequests', { openOnly: false })).requests, []);
      assert.deepEqual((await send(peer.tower, 'listHelpCases', {})).cases, []);
      assert.deepEqual((await send(peer.tower, 'getWorkplaceOperation', { id: op })).result, { state: 'MISSING' });
      await assert.rejects(send(peer.tower, 'getHelpHistory', { id: thread.id }), forbidden);
      assert.deepEqual((await send(peer.desk, 'listWorkplaceItems', {})).items, []);
      assert.deepEqual((await send(peer.desk, 'listItemClaims', {})).claims, []);
      assert.deepEqual((await send(peer.desk, 'getWorkplaceOperation', { id: intakeId })).result, { state: 'MISSING' });
      await assert.rejects(send(peer.desk, 'getWorkplaceItem', { id: item.id }), forbidden);
      await assert.rejects(send(peer.desk, 'createItemClaim', claimRequest), forbidden);
      await assert.rejects(send(peer.desk, 'getItemClaim', { id: claim.id }), forbidden);
    }
    const accepted = await send(desk, 'reviewItemClaim', {
      id: claim.id, expectedVersion: claim.version, decision: 'VERIFY', decisionRef: 'pilot-verify-' + claim.id,
    });
    const receipt = { id: claim.id, expectedVersion: accepted.version, expectedItemVersion: held.version,
      receiptRef: 'pilot-return-' + claim.id };
    first.revoke();
    await assert.rejects(send(desk, 'recordItemReturn', receipt), forbidden);
    await assert.rejects(send(first.desk, 'createItemClaim', claimRequest, claimId), forbidden);
    await assert.rejects(send(desk, 'reportWorkplaceItem', found, intakeId), forbidden);
    assert.notEqual((await send(second.tower, 'createServiceRequest', request)).id, job.id);
    second.revoke();
    assert.ok(!(await send(desk, 'listWorkplaceItems', {})).items.some(row => row.id === unrelated.id));
    await assert.rejects(send(desk, 'reportWorkplaceItem',
      { ...found, matchedLostReportId: unrelated.id, reportRef: randomUUID() }), forbidden);
  });
});
