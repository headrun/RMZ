import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/access-and-safety';
import type { DurableContext, GatewayCall } from '@rmz/service-runtime';
import { createPostgresService, createService } from '../src/index.ts';
import type { Input, Key, Output } from '../src/model.ts';
import {
  admin, campaign, durableFixture, employee, exerciseKey, gate, guard, instant, other, reader, second, site, visitor, worker,
} from './durable-fixture.ts';

// Clone each collection independently on every open. Any accidental in-memory
// alias between an index and a domain entity will disappear on the next step.
function store() {
  const rows = new Map<string, unknown>();
  const published: unknown[] = [];
  const options = durableFixture();
  function open(actor: Authority) {
    function collection<T>(name: string, empty: T) {
      const copy = rows.has(name) ? structuredClone(rows.get(name)) as T : empty;
      rows.set(name, copy);
      return copy;
    }
    function unsupported(): never { throw new Error('Only the PostgreSQL harness may exercise SQL'); }
    const state: DurableContext = {
      actor, service: domain.name, get client(): never { return unsupported(); },
      set: <V>(name: string) => collection(name, new Set<V>()),
      list: <V>(name: string) => collection(name, [] as V[]),
      map: <K, V>(name: string) => collection(name, new Map<K, V>()),
      secret: () => exerciseKey, seal: unsupported, open: unsupported, beforeCommit: unsupported, afterCommit: unsupported,
      publish: event => { published.push(event); },
    };
    return createService(options.options, state, exerciseKey);
  }
  function request<K extends Key>(actor: Authority, operation: K, input: Input<K>): GatewayCall {
    return {
      operation, input, domain: domain.name, authority: actor, operationId: randomUUID(), correlationId: randomUUID(),
      tenant: actor.tenant, campus: actor.campus,
    };
  }
  function call<K extends Key>(actor: Authority, operation: K, input: Input<K>) {
    return open(actor).dispatch(request(actor, operation, input)) as Promise<Output<K>>;
  }
  return { ...options, open, published, rows, call, request };
}

it('keeps only the proof digest, links a single scan and physical passage, and blocks a role change on replay', async () => {
  const repo = store();
  const input = { issuanceId: 'nfc', medium: 'NFC' } as const;
  const proof = await repo.call(employee, 'issueCampusCredential', input);
  const stored = [...(repo.rows.get('credentialByProof') as Map<string, unknown>).values()];
  expect(stored).toHaveLength(1);
  expect(JSON.stringify(stored)).not.toContain(proof.presentationRef);
  await expect(repo.call(employee, 'issueCampusCredential', input)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
  const observation = { readerId: gate.resource, scanId: 'same', presentationRef: proof.presentationRef };
  const decision = await repo.call(gate, 'validateCampusPass', observation);
  expect(await repo.call(gate, 'validateCampusPass', observation)).toEqual(decision);
  await expect(repo.call({ ...gate, sessionId: 'fresh-login' }, 'validateCampusPass', observation))
    .rejects.toMatchObject({ code: 'FORBIDDEN' });
  const crossing = { id: decision.validationId, expectedVersion: 1, passageId: 'cross' };
  const entry = await repo.call(reader, 'confirmCampusPassage', crossing);
  expect((await repo.call(employee, 'listMyCampusEntries', {})).entries).toEqual([entry]);
  repo.sites[0].readers[0].principal = 'replacement-reader';
  expect(() => repo.open(gate).checkReplay(repo.request(gate, 'validateCampusPass', observation), decision)).toThrow('FORBIDDEN');
});

it('withholds a cached location after expiry while preserving the recorded response', async () => {
  const repo = store();
  const location = { source: 'MANUAL', landmark: 'Synthetic corridor', observedAt: instant(repo.now()) } as const;
  const { incidentId: id } = await repo.call(employee, 'createIncident', { signalId: 'signal', location });
  const accept = { id, expectedVersion: 1 };
  const assignment = await repo.call(guard, 'acceptIncident', accept);
  expect(assignment.location).toEqual(location);
  const response = { id, expectedVersion: 2, response: { action: 'ARRIVE' } } as const;
  const arrived = await repo.call(guard, 'recordIncidentResponse', response);
  repo.advance(repo.sites[0].locationMaxAgeMs + 1);
  repo.open(guard).checkReplay(repo.request(guard, 'recordIncidentResponse', response), arrived);
  expect(() => repo.open(guard).checkReplay(repo.request(guard, 'acceptIncident', accept), assignment)).toThrow('UNKNOWN_OUTCOME');
  const fresh = await repo.call(guard, 'getIncident', { id });
  expect(fresh.location).toBeUndefined();
  expect(fresh.state).toBe('ON_SCENE');
});

it('keeps the original guard and shift on a case and round when a duty identifier is reused', async () => {
  const repo = store();
  const signal = { signalId: 'incoming' };
  const { incidentId } = await repo.call(visitor, 'createIncident', signal);
  await repo.call(visitor, 'createIncident', signal);
  expect(repo.published).toHaveLength(1);
  const accept = { id: incidentId, expectedVersion: 1 };
  const assigned = await repo.call(guard, 'acceptIncident', accept);
  const point = { roundId: 'round', checkpointId: 'p1', expectedVersion: 1, proofId: 'proof' };
  const round = await repo.call(guard, 'recordPatrolCheckpoint', point);
  expect((await repo.call(guard, 'getPatrolRound', { id: 'round' })).remainingCheckpointIds).toEqual(['p2']);
  repo.sites[0].duties[0].shiftId = 'later';
  const replacement = { ...guard, shiftId: 'later' };
  await expect(repo.call(replacement, 'getIncident', { id: incidentId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(repo.call(replacement, 'getPatrolRound', { id: 'round' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(() => repo.open(replacement).checkReplay(repo.request(replacement, 'acceptIncident', accept), assigned)).toThrow('FORBIDDEN');
  expect(() => repo.open(replacement).checkReplay(repo.request(replacement, 'recordPatrolCheckpoint', point), round)).toThrow('FORBIDDEN');
  expect(() => repo.open(other).outbox(site)).toThrow('FORBIDDEN');
  const process = repo.open(worker('processEscalations', site, 'team'));
  expect(process.processEscalations(site)).toBe(1);
  expect(repo.open(worker('outbox')).outbox(site).dispatches.at(-1)?.target).toBe('STAFFED_ESCALATION');
});

it('exchanges signed broadcast references and receipt counts between isolated repositories', async () => {
  const origin = store();
  const tenant = store();
  const { broadcastId } = await origin.call(admin, 'createEmergencyBroadcast', campaign);
  const notices = origin.open(worker('outbox')).outbox(site);
  expect(notices.broadcastIntents).toHaveLength(2);
  const transfer = notices.broadcastHandoffs[0];
  const receive = () => tenant.open(worker('receiveBroadcast', second));
  expect(() => receive().receiveBroadcast({ ...transfer, signature: 'forged' })).toThrow('FORBIDDEN');
  receive().receiveBroadcast(transfer);
  receive().receiveBroadcast(transfer);
  const pending = tenant.open(worker('outbox', second)).outbox(second);
  expect(pending.broadcastIntents).toHaveLength(1);
  tenant.open(worker('recordBroadcastDelivery', second)).recordBroadcastDelivery({
    ...second, ...pending.broadcastIntents[0], receipt: 'FAILED',
  });
  const report = tenant.open(worker('outbox', second)).outbox(second).broadcastReports[0];
  const apply = () => origin.open(worker('reconcileBroadcast'));
  expect(() => apply().reconcileBroadcast({ ...report, value: { ...report.value, version: 99 } })).toThrow('FORBIDDEN');
  apply().reconcileBroadcast(report);
  apply().reconcileBroadcast(pending.broadcastReports[0]);
  for (const intent of notices.broadcastIntents) {
    origin.open(worker('recordBroadcastDelivery')).recordBroadcastDelivery({ ...site, ...intent, receipt: 'DELIVERED' });
  }
  const result = await origin.call(admin, 'getEmergencyBroadcast', { id: broadcastId });
  expect(result.state).toBe('PARTIAL_FAILURE');
  expect(result.cohorts.map(c => [c.delivered, c.failed])).toEqual([[1, 0], [0, 1], [1, 0]]);
  expect(origin.open(worker('outbox')).outbox(site).broadcastHandoffs).toHaveLength(0);
});

it('does not accept an absent PostgreSQL pool or a default encryption key', () => {
  expect(() => createPostgresService({}, {
    pool: undefined as never, key: Buffer.alloc(0), verify: () => false,
  })).toThrow('Invalid service persistence configuration');
});
