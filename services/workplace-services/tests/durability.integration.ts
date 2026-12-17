import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from '@rmz/db-core';
import type { Authority } from '@rmz/contracts/core';
import { createPostgresService } from '../src/index.ts';
import {
  defaults, employee, tenant, visitor, lobby, tech, guard, reception, site, passenger, publisher, ratings,
  worker, opening, request, report, route, ticket, schedule, runner, graph, visit, claimReader, outstanding,
} from './fixtures.ts';

const save = 'workplace-services.saveReportDraft';
const read = 'workplace-services.readReportDraft';
const audit = 'workplace-services.readWorkplaceAudit';
const consume = 'workplace-services.consumeWorkplaceEvent';
const publish = 'workplace-services.publishRepairClosure';
const rate = 'workplace-services.resolveRepairRating';
const uploadMap = 'workplace-services.publishWorkplaceMap';
const desks = 'workplace-services.publishDeliveryDesks';
const resolveClaim = 'workplace-services.resolveOutstandingClaim';

function staff(actor: Authority): Authority {
  return { ...actor, permissions: [...actor.permissions, save, read] };
}
function oneWinner(outcomes: PromiseSettledResult<unknown>[]) {
  assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 1);
  const loser = outcomes.find(r => r.status === 'rejected');
  assert.ok(loser && ['CONFLICT', 'VERSION_CONFLICT'].includes(loser.reason.code));
  return outcomes.findIndex(r => r.status === 'fulfilled');
}

/** A private cluster is supplied by tests/postgres/harness.ts. Never uses a default connection. */
export async function exercise(pool: Pool, restart: () => Promise<Pool>): Promise<void> {
  const key = randomBytes(32);
  let checkedOut = false;
  let authorisedClaim = '';
  let claimVersion = 1;
  let allowCommit = true;
  let remainingChecks: number | undefined;
  const config = defaults({
    visitorAccess: () => checkedOut ? { ...visit, kind: 'CLAIM', claimId: authorisedClaim, version: claimVersion,
      expiresAt: new Date(opening + 60_000).toISOString() } : visit,
    approvedMap: undefined,
  });
  const connect = (current: Pool) => createPostgresService(config, {
    pool: current, key,
    verify: (actor, permission) => allowCommit && actor.permissions.includes(permission)
      && (remainingChecks === undefined || --remainingChecks > 0),
  });
  let db = connect(pool);
  let run = runner(db);
  async function cold() {
    db = connect(await restart());
    run = runner(db);
  }

  const importer = { ...site, permissions: [uploadMap, desks], resource: employee.resource };
  const locations = { ...graph(importer), version: 1 };
  await db.run(importer, uploadMap, svc => svc.publishWorkplaceMap(locations, importer));
  await db.run(importer, desks, svc => svc.publishDeliveryDesks([{
    tenant: employee.tenant, campus: employee.campus, resource: employee.resource, employeeId: employee.principal,
    active: true, destinationId: 'desk', label: 'Approved desk',
  }], 0, importer));
  const campusAdmin = { ...importer, resource: site.resource };
  await db.run(campusAdmin, uploadMap, svc => svc.publishWorkplaceMap({ ...graph(campusAdmin), version: 1 }, campusAdmin));
  const createKey = randomUUID();
  const opened = await run(tenant, 'createServiceRequest', request, createKey);
  const requestId = opened.id;
  const chat = await run(employee, 'openHelpCase', { ...ticket, channel: 'CHAT' });
  const help = await run(tenant, 'openHelpCase', ticket);
  const saved = await db.run(staff(guard), save, svc => svc.saveReportDraft(report, 0, staff(guard)));
  const timetable = await run(site, 'publishShuttleTimetable', schedule);
  await cold();
  assert.deepEqual(await run(tenant, 'createServiceRequest', request, createKey), opened);
  await assert.rejects(run(tenant, 'createServiceRequest', { ...request, title: 'Changed' }, createKey),
    { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(run(tenant, 'createServiceRequest', request), { code: 'CONFLICT' });
  await assert.rejects(run({ ...tenant, sessionId: 'renewed' }, 'createServiceRequest', request, createKey),
    { code: 'FORBIDDEN' });
  await assert.rejects(run({ ...tenant, grantVersion: 2 }, 'createServiceRequest', request, createKey),
    { code: 'FORBIDDEN' });
  assert.equal((await run(tenant, 'getServiceRequest', { id: requestId })).details, request.details);
  assert.equal((await run(employee, 'listWayfindingLocations', {})).mapVersion, 1);
  assert.equal((await run(visitor, 'getIndoorRoute', { ...route, mapVersion: 1 })).steps.length, 3);
  assert.equal((await run(employee, 'listDeliveryDestinations', {})).destinations[0].destinationId, 'desk');
  assert.deepEqual((await run(passenger, 'listShuttleTimetables', {})).timetables, [timetable]);
  const unrelated = [{ tenant: 'other' }, { campus: 'other' }, { resource: 'other' }];
  for (const scope of unrelated) {
    await assert.rejects(run({ ...lobby, ...scope }, 'getServiceRequest', { id: requestId }), { code: 'NOT_FOUND' });
    assert.deepEqual((await run({ ...lobby, ...scope }, 'listHelpCases', {})).cases, []);
    const desk = staff({ ...reception, ...scope });
    assert.equal(await db.run(desk, read, svc => svc.readReportDraft(saved.reportRef, desk)), null);
  }
  await assert.rejects(run({ ...lobby, shiftId: undefined }, 'listServiceRequests', { openOnly: true }), { code: 'FORBIDDEN' });
  assert.equal((await run(lobby, 'listServiceRequests', { openOnly: true })).requests.length, 1);

  const assign = { id: requestId, expectedVersion: 1, assigneeId: tech.principal, priority: 'URGENT' };
  oneWinner(await Promise.allSettled([run(lobby, 'assignServiceRequest', assign), run(lobby, 'assignServiceRequest', assign)]));
  const progressKey = randomUUID();
  const progress = { id: requestId, expectedVersion: 2, progress: 'Checking the seal' };
  await run(tech, 'updateRepairProgress', progress, progressKey);
  await run(lobby, 'assignServiceRequest', { ...assign, expectedVersion: 3, assigneeId: 'tech2' });
  await assert.rejects(run(tech, 'updateRepairProgress', progress, progressKey), { code: 'FORBIDDEN' });
  const otherTech = { ...tech, principal: 'tech2', grantId: 'second-tech', sessionId: 'second-tech-session' };
  await run(otherTech, 'updateRepairProgress', { ...progress, expectedVersion: 4 });
  const closure = { id: requestId, expectedVersion: 5, resolution: 'New seal fitted', proofRef: 'proof-REPAIR' };
  const closureKey = randomUUID();
  // Simulate revocation at the final writer check. Neither the local update,
  // journal entry nor the staged notification may outlive the rollback.
  remainingChecks = 3;
  await assert.rejects(run(otherTech, 'closeRepair', closure, closureKey), { code: 'FORBIDDEN' });
  remainingChecks = undefined;
  assert.equal((await run(otherTech, 'getServiceRequest', { id: requestId })).state, 'IN_PROGRESS');
  assert.equal((await run(otherTech, 'getWorkplaceOperation', { id: closureKey })).result.state, 'MISSING');
  assert.equal((await db.run(publisher, publish, svc => svc.outbox(publisher))).length, 0);
  const closed = await run(otherTech, 'closeRepair', closure, closureKey);
  await run(lobby, 'replyToHelpCase', { id: chat.id, expectedVersion: 1, messageRef: 'msg-2', body: 'Open now' });
  await run(lobby, 'resolveHelpCase', { id: help.id, expectedVersion: 1, messageRef: 'msg-2', resolution: 'Resolved' });
  await cold();
  assert.deepEqual(await run(otherTech, 'closeRepair', closure, closureKey), closed);
  assert.equal((await run(employee, 'getHelpHistory', { id: chat.id })).messages[1].body, 'Open now');
  assert.equal((await run(tenant, 'getHelpHistory', { id: help.id })).helpCase.state, 'RESOLVED');
  await assert.rejects(run(employee, 'getHelpHistory', { id: help.id }), { code: 'FORBIDDEN' });
  const events = await db.run(publisher, publish, svc => svc.outbox(publisher));
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].data, { requestId, requesterId: tenant.principal });
  const outgoing = await db.run(publisher, publish, async (_, state) =>
    (await state.client.query('SELECT envelope FROM outbox_events')).rows);
  assert.deepEqual(outgoing, [{ envelope: events[0] }]);
  const rating = await db.run(ratings, rate, svc => svc.repairRating(requestId, ratings));
  assert.equal(rating?.recipient, otherTech.principal);
  const draft = await db.run(staff(reception), read, svc => svc.readReportDraft(saved.reportRef, staff(reception)));
  assert.equal(draft?.form.description, report.description);
  assert.equal(draft?.savedBy, guard.principal);
  await assert.rejects(db.run(staff(reception), read, svc => svc.readReportDraft(saved.reportRef, staff(guard))),
    { code: 'FORBIDDEN' });
  const { id: itemId } = await run(reception, 'reportWorkplaceItem', report);
  assert.equal(await db.run(staff(guard), read, svc => svc.readReportDraft(saved.reportRef, staff(guard))), null);
  await assert.rejects(run(guard, 'reportWorkplaceItem', report), { code: 'CONFLICT' });
  await run(guard, 'acceptItemCustody', { id: itemId, expectedVersion: 1 });
  const claimKey = randomUUID();
  const claim = { itemId, ownership: 'A private ownership detail', evidenceRef: 'proof-OWNERSHIP' };
  const claims = await Promise.all([run(visitor, 'createItemClaim', claim, claimKey), run(employee, 'createItemClaim', claim)]);
  authorisedClaim = claims[0].id;
  const details = await run(visitor, 'getItemClaim', { id: authorisedClaim });
  assert.equal(details.ownership, claim.ownership);
  assert.equal(details.evidenceRef, claim.evidenceRef);
  checkedOut = true;
  await cold();
  const target = outstanding(authorisedClaim);
  const proof = () => db.run(claimReader, resolveClaim, svc => svc.resolveOutstandingClaim(target, claimReader));
  assert.deepEqual(await proof(), { ...target, openedAt: claims[0].updatedAt, expiresAt: visit.expiresAt, version: 1, open: true });
  assert.deepEqual(await run(visitor, 'getItemClaim', { id: authorisedClaim }), { ...claims[0], ownership: 'Withheld' });
  for (const mismatch of [...unrelated, { guestId: 'other' }, { memberId: 'other' }, { id: 'other' },
    { entitlementId: 'other' }, { resourceId: claims[1].id }, { kind: 'ORDER' }]) {
    const other = { ...target, ...mismatch };
    assert.equal(await db.run(claimReader, resolveClaim, svc => svc.resolveOutstandingClaim(other, claimReader)), undefined);
  }
  for (const scope of unrelated) {
    const foreign = { ...claimReader, ...scope };
    assert.equal(await db.run(foreign, resolveClaim, svc => svc.resolveOutstandingClaim({ ...target, ...scope }, foreign)), undefined);
    await assert.rejects(db.run(foreign, resolveClaim, svc => svc.resolveOutstandingClaim(target, claimReader)), { code: 'FORBIDDEN' });
  }
  const overbroad = { ...claimReader, permissions: [audit, resolveClaim] };
  await assert.rejects(db.run(overbroad, audit, svc => svc.resolveOutstandingClaim(target, overbroad)), { code: 'FORBIDDEN' });
  await assert.rejects(run(visitor, 'createItemClaim', claim, claimKey), { code: 'FORBIDDEN' });
  await assert.rejects(run(visitor, 'getItemClaim', { id: claims[1].id }), { code: 'FORBIDDEN' });
  assert.equal((await run(guard, 'listWorkplaceItems', {})).items.length, 1);
  assert.equal((await run(guard, 'listItemClaims', {})).claims.length, 2);
  const races = await Promise.allSettled(claims.map(c => run(guard, 'reviewItemClaim', {
    id: c.id, expectedVersion: 1, decision: 'VERIFY', decisionRef: 'proof-VERIFY',
  })));
  const winning = oneWinner(races);
  await run(reception, 'reviewItemClaim', { id: claims[1 - winning].id, expectedVersion: 1, decision: 'DENY', decisionRef: 'proof-DENY' });
  const handoverKey = randomUUID();
  const transfer = { id: itemId, expectedVersion: 2, recipientId: reception.principal };
  await run(guard, 'offerItemCustody', transfer, handoverKey);
  await cold();
  const updated = await proof();
  await assert.rejects(run(visitor, 'getItemClaim', { id: authorisedClaim }), { code: 'FORBIDDEN' });
  if (winning === 0) {
    assert.equal(updated?.version, 2);
    assert.equal(updated?.openedAt, claims[0].updatedAt);
    claimVersion = updated!.version;
    assert.equal((await run(visitor, 'getItemClaim', { id: authorisedClaim })).state, 'VERIFIED');
  } else assert.equal(updated, undefined);
  assert.deepEqual((await run(reception, 'getWorkplaceOperation', { id: handoverKey })).result,
    { state: 'COMMITTED', recordId: itemId, version: 3 });
  await run(reception, 'acceptItemCustody', { id: itemId, expectedVersion: 3 });
  await assert.rejects(run(guard, 'offerItemCustody', transfer, handoverKey), { code: 'FORBIDDEN' });
  const back = { id: claims[winning].id, expectedVersion: 2, expectedItemVersion: 4 };
  const receipt = { ...back, receiptRef: 'proof-RETURN' };
  await assert.rejects(run(reception, 'recordItemReturn', back), { code: 'INVALID_INPUT' });
  await assert.rejects(run({ ...reception, shiftId: 'evening' }, 'recordItemReturn', receipt), { code: 'FORBIDDEN' });
  await assert.rejects(run({ ...reception, grantId: 'other-grant' }, 'recordItemReturn', receipt), { code: 'FORBIDDEN' });
  assert.equal((await run(reception, 'getWorkplaceItem', { id: itemId })).state, 'HELD');
  const keys = [randomUUID(), randomUUID()];
  assert.deepEqual((await run(reception, 'getWorkplaceOperation', { id: keys[0] })).result, { state: 'MISSING' });
  const returns = await Promise.allSettled(keys.map(key => run(reception, 'recordItemReturn', receipt, key)));
  const acknowledged = keys[oneWinner(returns)];
  await cold();
  assert.equal(await proof(), undefined);
  await assert.rejects(run(visitor, 'getItemClaim', { id: authorisedClaim }), { code: 'FORBIDDEN' });
  assert.equal((await run(reception, 'recordItemReturn', receipt, acknowledged)).state, 'RETURNED');
  assert.equal((await run(reception, 'getWorkplaceItem', { id: itemId })).state, 'RETURNED');
  assert.equal((await run(guard, 'getWorkplaceOperation', { id: acknowledged })).result.state, 'COMMITTED');
  assert.equal((await run({ ...guard, resource: 'other' }, 'getWorkplaceOperation', { id: acknowledged })).result.state, 'MISSING');
  const records = await db.run(worker, audit, svc => svc.readAudit(worker));
  assert.equal(records.filter(r => r.operation === 'recordItemReturn').length, 1);
  assert.ok(!JSON.stringify(records).includes(claim.ownership));
  const storage = await db.run(worker, audit, async (_, state) => (await state.client.query(
    `SELECT count(*)::integer AS entries, count(DISTINCT collection)::integer AS collections,
       bool_or(position(convert_to($1,'UTF8') IN ciphertext) > 0) AS plaintext
       FROM rmz_records WHERE service_id='workplace-services'`, [claim.ownership])).rows[0]);
  assert.ok(storage.entries > storage.collections && storage.collections >= 12);
  assert.equal(storage.plaintext, false);
  await db.run(reception, 'workplace-services.recordItemReturn', async (_, state) => {
    const winner = await state.client.query(
      'SELECT claim_id, receipt_digest FROM workplace_claim_awards WHERE item_id=$1', [itemId]);
    assert.equal(winner.rowCount, 1);
    assert.equal(winner.rows[0].claim_id, claims[winning].id);
    assert.match(winner.rows[0].receipt_digest, /^[a-f0-9]{64}$/);
    const second = await state.client.query(
      'UPDATE workplace_claim_awards SET returned_at=statement_timestamp() WHERE item_id=$1', [itemId]);
    assert.equal(second.rowCount, 0);
  });
  const consumer = { ...worker, resource: worker.campus };
  const event = {
    specversion: '1.0', id: 'revoked', source: '/services/identity-and-tenancy', type: 'identity.grant.revoked',
    subject: employee.grantId, tenantid: employee.tenant, campusid: employee.campus, time: new Date(opening).toISOString(),
    entityversion: 2, correlationid: 'trace', causationid: 'revoke', schemaversion: '1.0.0', datacontenttype: 'application/json',
    data: { principalId: employee.principal, grantId: employee.grantId },
  };
  await db.run(consumer, consume, svc => svc.consume(event, consumer));
  await cold();
  await db.run(consumer, consume, svc => svc.consume(event, consumer));
  await assert.rejects(run(employee, 'getHelpHistory', { id: chat.id }), { code: 'FORBIDDEN' });
  await assert.rejects(db.run(consumer, consume, svc => svc.consume({ ...event, entityversion: 5 }, consumer)),
    { code: 'IDEMPOTENCY_CONFLICT' });
  allowCommit = false;
  await assert.rejects(run(tenant, 'getServiceRequest', { id: requestId }), { code: 'FORBIDDEN' });
}
