import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { domain } from '@rmz/contracts/access-and-safety';
import type { Authority } from '@rmz/contracts/core';
import { withScope, type Pool } from '@rmz/db-core';
import { createPostgresService, type Scope } from '../src/index.ts';
import type { Input, Key, Output } from '../src/model.ts';
import {
  admin, campaign, desk, durableFixture, elsewhere, employee, exerciseKey, gate, guard, instant, other,
  reader, second, site, supervisor, visitor, worker,
} from './durable-fixture.ts';

function oneWinner<T>(results: PromiseSettledResult<T>[], reason: string) {
  const winners = results.filter(r => r.status === 'fulfilled');
  assert.equal(winners.length, 1);
  const rejected = results.filter(r => r.status === 'rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, reason);
  return winners[0].value;
}

// Only intercept the disposable test connection after PostgreSQL has committed.
function loseAcknowledgement(source: Pool): Pool {
  return {
    async connect() {
      const leased = await source.connect();
      return {
        getTransactionStatus: () => leased.getTransactionStatus(),
        release: (destroy: boolean) => leased.release(destroy),
        async query(text: string, args: unknown[]) {
          const result = await leased.query(text, args);
          if (text === 'COMMIT') throw new Error('Synthetic disconnect');
          return result;
        },
      };
    },
  } as unknown as Pool;
}

export async function exercise(pool: Pool, restart: () => Promise<Pool>) {
  const fixture = durableFixture();
  const open = () => createPostgresService(fixture.options, {
    pool, key: exerciseKey,
    verify: (a, permission) => fixture.active(a) && a.permissions.includes(permission),
  });
  // Construct a separate service for every call. Only the database can join the steps.
  const call = <K extends Key>(actor: Authority, operation: K, input: Input<K>, operationId: string = randomUUID()) =>
    open().dispatch({
      domain: domain.name, operation, authority: actor, tenant: actor.tenant, campus: actor.campus,
      operationId, correlationId: randomUUID(), input,
    }) as Promise<Output<K>>;
  type Instance = Parameters<Parameters<ReturnType<typeof open>['run']>[2]>[0];
  const run = <T>(action: string, scope: Scope, work: (s: Instance) => T, resource = scope.campus) => {
    const actor = worker(action, scope, resource);
    return open().run(actor, actor.permissions[0], work);
  };
  const outbox = (scope: Scope = site) => run('outbox', scope, s => s.outbox(scope));
  const issueId = randomUUID();
  const issuance = { issuanceId: 'first-issue', medium: 'ROTATING_QR' } as const;
  const proof = await call(employee, 'issueCampusCredential', issuance, issueId);
  pool = await restart();
  await assert.rejects(call(employee, 'issueCampusCredential', issuance, issueId), { code: 'UNKNOWN_OUTCOME' });
  await assert.rejects(call(employee, 'issueCampusCredential', issuance), { code: 'UNKNOWN_OUTCOME' });
  assert.equal(fixture.issued(), 1);
  const received = await call(employee, 'getAccessOperationStatus', { id: issueId });
  assert.equal(received.resultId, proof.credentialId);
  assert.equal('presentationRef' in received, false);
  const scanId = randomUUID();
  const scans = ['left', 'right'].map(scan => ({ readerId: 'gate', scanId: scan, presentationRef: proof.presentationRef }));
  const keys = [scanId, randomUUID()];
  const attempts = await Promise.allSettled(scans.map((scan, i) => call(gate, 'validateCampusPass', scan, keys[i])));
  const decision = oneWinner(attempts, 'CONFLICT');
  const win = attempts.findIndex(r => r.status === 'fulfilled');
  const replay = () => call(gate, 'validateCampusPass', scans[win], keys[win]);
  pool = await restart();
  assert.deepEqual(await replay(), decision);
  await assert.rejects(call(gate, 'validateCampusPass', { ...scans[win], scanId: 'replacement' }, keys[win]),
    { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(call({ ...gate, shiftId: 'later' }, 'validateCampusPass', scans[win], keys[win]), { code: 'FORBIDDEN' });
  fixture.revoked.add(employee.grantId);
  await assert.rejects(replay(), { code: 'FORBIDDEN' });
  fixture.revoked.clear();
  const passage = (passageId: string) => call(reader, 'confirmCampusPassage', { id: decision.validationId, passageId, expectedVersion: 1 });
  const crossing = oneWinner(await Promise.allSettled([passage('crossA'), passage('crossB')]), 'CONFLICT');
  pool = await restart();
  assert.deepEqual(await passage(crossing.passageId), crossing);
  assert.deepEqual((await call(employee, 'listMyCampusEntries', {})).entries, [crossing]);
  const gateState = await call(gate, 'listGateExceptions', { id: 'gate' });
  assert.equal(gateState.entryCount, 1);
  assert.equal(gateState.exceptions.length, 1);
  const deniedScan = 1 - win;
  await assert.rejects(call(gate, 'validateCampusPass', scans[deniedScan], keys[deniedScan]), { code: 'CONFLICT' });
  assert.deepEqual(await call(gate, 'listGateExceptions', { id: 'gate' }), gateState);
  const stagedProof = await call(employee, 'issueCampusCredential', { ...issuance, issuanceId: 'second-issue' });
  const staged = { readerId: 'gate', scanId: 'during-change', presentationRef: stagedProof.presentationRef };
  const initial = fixture.options.eligible!;
  let checks = 0;
  fixture.options.eligible = subject => initial(subject) && ++checks === 1;
  await assert.rejects(call(gate, 'validateCampusPass', staged), { code: 'FORBIDDEN' });
  fixture.options.eligible = initial;
  pool = await restart();
  assert.deepEqual(await call(gate, 'listGateExceptions', { id: 'gate' }), gateState);
  const lostId = randomUUID();
  const lost = { ...staged, scanId: 'fresh' };
  pool = loseAcknowledgement(pool);
  await assert.rejects(call(gate, 'validateCampusPass', lost, lostId), { code: 'UNKNOWN_OUTCOME' });
  pool = await restart();
  const recovered = await call(gate, 'getAccessOperationStatus', { id: lostId });
  assert.equal(recovered.status, 'COMMITTED');
  assert.equal((await call(gate, 'validateCampusPass', lost, lostId)).validationId, recovered.resultId);
  assert.equal((await call(gate, 'validateCampusPass', lost)).validationId, recovered.resultId);
  for (const foreign of [second, elsewhere]) {
    assert.deepEqual((await call({ ...employee, ...foreign }, 'listMyCampusEntries', {})).entries, []);
    await assert.rejects(call({ ...employee, ...foreign }, 'getAccessOperationStatus', { id: issueId }), { code: 'NOT_FOUND' });
  }
  const resolved = await call({ ...other, resource: gate.resource }, 'getAccessOperationStatus', { id: keys[win] });
  assert.equal(resolved.resultId, decision.validationId);
  const visit = await call(visitor, 'issueCampusCredential', issuance);
  const deskScan = await call(desk, 'validateCampusPass', { readerId: 'desk', scanId: 'desk1', presentationRef: visit.presentationRef });
  pool = await restart();
  const resolve = (op: Authority) => run('resolveVisitorValidation', site, s => s.resolveVisitorValidation({
    ...site, validationId: deskScan.validationId, authority: op,
  }), op.resource);
  assert.equal((await resolve(desk)).memberId, 'member');
  await assert.rejects(resolve(gate), { code: 'FORBIDDEN' });
  fixture.revoked.add(visitor.grantId);
  await assert.rejects(resolve(desk), { code: 'FORBIDDEN' });
  fixture.revoked.clear();
  const signal = { signalId: 'signal' };
  const signalOp = randomUUID();
  const [sos, another] = await Promise.all([call(employee, 'createIncident', signal, signalOp), call(employee, 'createIncident', signal)]);
  assert.deepEqual(sos, another);
  const { incidentId: id } = sos;
  pool = await restart();
  assert.deepEqual(await call(employee, 'createIncident', signal, signalOp), sos);
  assert.equal((await outbox()).events.length, 1);
  assert.equal((await outbox(second)).events.length, 0);
  const publications = await withScope(pool, employee, async connection => connection.query(
    'SELECT envelope FROM outbox_events WHERE business_key=$1', [id]));
  assert.equal(publications.rowCount, 1);
  assert.deepEqual(publications.rows[0].envelope.data, { incidentId: id });
  const location = { source: 'MANUAL', landmark: 'Synthetic landing', observedAt: instant(fixture.now()) } as const;
  await call(employee, 'updateIncidentLocation', { id, expectedVersion: 1, location });
  assert.equal((await call(guard, 'listIncidentAlerts', {})).alerts[0].incidentId, id);
  const acceptance = { id, expectedVersion: 2 };
  const responderKeys = [randomUUID(), randomUUID()];
  const staff = [guard, other];
  const race = await Promise.allSettled(staff.map((a, i) => call(a, 'acceptIncident', acceptance, responderKeys[i])));
  assert.deepEqual(oneWinner(race, 'VERSION_CONFLICT').location, location);
  const winner = race.findIndex(r => r.status === 'fulfilled');
  const next = 1 - winner;
  await call(staff[winner], 'recordIncidentResponse', {
    id, expectedVersion: 3, response: { action: 'OFFER', targetDutyId: next === 0 ? 'first' : 'second' },
  });
  pool = await restart();
  const ackId = randomUUID();
  const handover = { id, expectedVersion: 4 };
  pool = loseAcknowledgement(pool);
  await assert.rejects(call(staff[next], 'acceptIncident', handover, ackId), { code: 'UNKNOWN_OUTCOME' });
  pool = await restart();
  assert.equal((await call(staff[next], 'getAccessOperationStatus', { id: ackId })).resultId, id);
  assert.equal((await call(staff[next], 'acceptIncident', handover, ackId)).version, 5);
  await assert.rejects(call(staff[winner], 'acceptIncident', acceptance, responderKeys[winner]), { code: 'FORBIDDEN' });
  await assert.rejects(call(staff[winner], 'getIncident', { id }), { code: 'FORBIDDEN' });
  const history = await call(supervisor, 'getIncident', { id, limit: 1 });
  assert.equal((await call(supervisor, 'getIncident', { id, cursor: history.nextCursor })).history.length, 4);
  assert.equal((await call(supervisor, 'getSecurityOverview', {})).openIncidents, 1);
  const bound = fixture.sites[0].duties[next];
  bound.shiftId = 'replacement';
  await assert.rejects(call({ ...staff[next], shiftId: 'replacement' }, 'getIncident', { id }), { code: 'FORBIDDEN' });
  assert.equal(await run('processEscalations', site, s => s.processEscalations(site), 'team'), 1);
  bound.shiftId = staff[next].shiftId!;
  assert.equal((await call(supervisor, 'getIncident', { id })).escalationLevel, 1);
  const point = { roundId: 'round', checkpointId: 'p1', expectedVersion: 1 };
  oneWinner(await Promise.allSettled(['proofA', 'proofB'].map(proofId =>
    call(guard, 'recordPatrolCheckpoint', { ...point, proofId }))), 'VERSION_CONFLICT');
  pool = await restart();
  assert.deepEqual((await call(guard, 'getPatrolRound', { id: 'round' })).remainingCheckpointIds, ['p2']);
  assert.equal((await call(guard, 'recordPatrolCheckpoint', { ...point, expectedVersion: 2, checkpointId: 'p2', proofId: 'proofC' })).version, 3);
  const { broadcastId } = await call(admin, 'createEmergencyBroadcast', campaign);
  const acknowledge = { id: broadcastId, expectedVersion: 1 };
  await assert.rejects(call(guard, 'acknowledgeCampusAlert', acknowledge), { code: 'FORBIDDEN' });
  const own = await call(employee, 'acknowledgeCampusAlert', acknowledge);
  pool = await restart();
  assert.equal((await call(employee, 'listCampusAlerts', { broadcastId })).alerts[0].acknowledgedAt, own.acknowledgedAt);
  assert.equal((await call(visitor, 'listCampusAlerts', { broadcastId })).alerts[0].acknowledgedAt, undefined);
  const notices = await outbox();
  assert.equal(notices.broadcastIntents.length, 2);
  assert.equal(notices.broadcastHandoffs.length, 1);
  const handoff = notices.broadcastHandoffs[0];
  assert.equal(JSON.stringify(handoff).includes('legacy'), false);
  await assert.rejects(run('receiveBroadcast', elsewhere, s => s.receiveBroadcast(handoff)), { code: 'FORBIDDEN' });
  await run('receiveBroadcast', second, s => s.receiveBroadcast(handoff));
  pool = await restart();
  await run('receiveBroadcast', second, s => s.receiveBroadcast(handoff));
  const recipient = { ...employee, ...second, principal: 'legacy' };
  assert.equal((await call(recipient, 'listCampusAlerts', {})).alerts[0].broadcastId, broadcastId);
  assert.deepEqual((await call({ ...recipient, ...elsewhere }, 'listCampusAlerts', {})).alerts, []);
  const remote = (await outbox(second)).broadcastIntents;
  assert.equal(remote.length, 1);
  for (const intent of notices.broadcastIntents) {
    await run('recordBroadcastDelivery', site, s => s.recordBroadcastDelivery({ ...site, ...intent, receipt: 'DELIVERED' }));
  }
  await run('recordBroadcastDelivery', second, s => s.recordBroadcastDelivery({ ...second, ...remote[0], receipt: 'FAILED' }));
  const report = (await outbox(second)).broadcastReports[0];
  await run('reconcileBroadcast', site, s => s.reconcileBroadcast(report));
  pool = await restart();
  await run('reconcileBroadcast', site, s => s.reconcileBroadcast(report));
  const progress = await call(admin, 'getEmergencyBroadcast', { id: broadcastId });
  assert.equal(progress.state, 'PARTIAL_FAILURE');
  assert.equal(progress.cohorts.find(c => c.cohort === 'LEGACY')?.failed, 1);
  assert.equal((await outbox()).broadcastHandoffs.length, 0);
  const event = {
    specversion: '1.0', source: '/services/identity-and-tenancy', type: 'identity.grant.revoked',
    id: 'revocation', subject: employee.grantId, tenantid: site.tenant, campusid: site.campus, time: instant(fixture.now()),
    datacontenttype: 'application/json', entityversion: 2, correlationid: 'trace', causationid: 'trigger', schemaversion: '1.0.0',
    data: { grantId: employee.grantId, principalId: employee.principal },
  };
  const consume = () => run('consumeIdentity', site, s => s.consumeIdentity(site, event));
  assert.equal(await consume(), 2);
  pool = await restart();
  assert.equal(await consume(), 0);
  await assert.rejects(replay(), { code: 'FORBIDDEN' });
  await assert.rejects(open().run(employee, employee.permissions[0], s => s.outbox(site)), { code: 'FORBIDDEN' });
}
