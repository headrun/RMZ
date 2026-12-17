// node_modules/.bin/tsx tests/postgres/run.ts notifications
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Authority, Input, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/notifications';
import type { Pool } from '@rmz/db-core';
import type { Delivery, Event } from '@rmz/event-store';
import { createPostgresService, type PostgresNotificationOptions } from '../src/index.ts';
import { createPostgresArrivalConsumer, type ReceptionProof } from '../src/postgres.ts';

const scope = { tenant: 'tenant-a', campus: 'campus-a', resource: 'tower-a' };
const workerActions = ['claimAttempt', 'lookupAttempt', 'retireUnregistered', 'revokeBindings'];
function actor(principal: string, role: string, shiftId?: string): Authority {
  return {
    ...scope, principal, role, sessionId: principal + '-session', grantId: principal + '-grant', grantVersion: 1,
    ...(shiftId ? { shiftId } : {}),
    permissions: role === 'notification-worker'
      ? ['events.consume', ...workerActions.map(action => 'notifications.' + action)]
      : Object.values(domain.operations).map(op => op.permission),
  };
}
const worker = actor('delivery', 'notification-worker');
const staff = actor('desk-a', 'reception', 'shift-1');
const replacement = actor('desk-b', 'reception', 'shift-2');
const source = actor('visitors-and-parcels', 'notification-source');
const adapter = actor('push-1', 'notification-adapter');
const denied = { code: 'FORBIDDEN' };
const bind: Input<'bindNotificationDevice'> = {
  app: 'front-office', platform: 'ANDROID', bindingId: 'b1', registrationRef: 'proof-1',
};

export async function exercise(pool: Pool, restart: () => Promise<Pool>) {
  const key = randomBytes(32);
  let now = Date.now();
  const expiresAt = new Date(now + 3_600_000).toISOString();
  const event = {
    specversion: '1.0', type: 'visitor.arrival-confirmed', source: '/services/visitors-and-parcels',
    id: randomUUID(), tenantid: scope.tenant, campusid: scope.campus, entityversion: 2,
    datacontenttype: 'application/json', time: new Date(now).toISOString(), subject: 'member-1',
    correlationid: 'trace', causationid: 'scan', schemaversion: '1.0.0',
    data: { visitId: 'visit-1', memberId: 'member-1', hostId: 'host-1', arrivalId: 'arrival-1' },
  } satisfies Event;
  const proof: ReceptionProof = {
    ...scope, ...event.data, version: event.entityversion, checkpoint: 'RECEPTION', grantId: 'host-grant', grantVersion: 7,
  };
  const delivery: Delivery = { producer: 'visitors-and-parcels', resource: scope.resource, event };
  let hostActive = true;
  const arrivals = {
    confirmArrival: async () => proof,
    eligibleUntil: async (receipt: ReceptionProof) => hostActive && receipt.grantId === proof.grantId &&
      receipt.grantVersion === proof.grantVersion ? expiresAt : null,
  };
  const verify = async (subject: Authority, permission: string) =>
    subject.permissions.includes(permission) && subject.grantVersion === 1;
  const reader = actor('reader-1', 'employee');
  let published = true;
  const options: PostgresNotificationOptions = {
    activity: async () => published ? [{
      ...scope, principal: reader.principal, role: reader.role, target: 'NOTICE', targetId: 'bulletin-1',
      title: 'Courtyard event', version: 2,
    }] : [],
    arrivals, clock: () => now, active: subject => subject.grantVersion === 1,
    verifyRegistration: () => ({ installationId: 'tablet-1', app: bind.app, platform: bind.platform, expiresAt }),
    resolveIntent: id => ({
      ...scope, id, source: source.principal, purpose: 'NOTICE', businessKey: id, expiresAt,
      channel: 'PUSH', accountId: adapter.principal, target: 'NOTICE', targetId: 'notice-' + id,
      bindingId: id === 'retire' ? 'b3' : 'b1', recipientId: id === 'retire' ? replacement.principal : staff.principal,
    }),
    resolveHostAlert: () => ({ channel: 'SMS', accountId: 'sms-1', expiresAt }),
    isEligible: (intent, owner) => intent.arrival ? hostActive && intent.arrival.grantVersion === proof.grantVersion
      : owner?.principal === intent.recipientId && owner.grantVersion === 1,
  };
  const connect = () => createPostgresService(options, { pool, key, verify });
  let service = connect();
  async function cold() {
    pool = await restart();
    service = connect();
  }
  async function call<K extends keyof typeof domain.operations>(
    operation: K, input: Input<K>, authority: Authority, operationId: string = randomUUID(),
  ) {
    return await service.dispatch({
      domain: domain.name, operation, input, authority, tenant: authority.tenant, campus: authority.campus,
      correlationId: randomUUID(), operationId,
    }) as Output<K>;
  }
  const status = (id: string) => call('getNotificationStatus', { id }, source);
  const claim = (id: string) => service.run(worker, 'notifications.claimAttempt',
    api => api.claimAttempt({ ...scope, id }));
  const lookup = (id: string) => service.run(worker, 'notifications.lookupAttempt',
    api => api.lookupAttempt({ ...scope, id }));
  const queue = (intentId: string) => call('queueNotification', { intentId }, source);
  const bindId = randomUUID();
  const register = () => call('bindNotificationDevice', bind, staff, bindId);
  const prefs = await call('getNotificationPreferences', {}, reader);
  assert.equal(prefs.settings.length, 35);
  const edit = { expectedVersion: prefs.version, changes: [{ topic: 'ORDERS', channel: 'EMAIL', enabled: true }] } satisfies Input<'updateNotificationPreferences'>;
  const preferenceKey = randomUUID();
  const saved = await call('updateNotificationPreferences', edit, reader, preferenceKey);
  const [notice] = (await call('listActivityNotifications', {}, reader)).items;
  const changeKey = randomUUID();
  const mark = () => call('markNotificationsRead', { ids: [notice.id] }, reader, changeKey);
  await mark();
  const [one, two] = await Promise.all([register(), register()]);
  assert.deepEqual(one, two);
  await cold();
  const successor = { ...reader, sessionId: 'new-session' };
  assert.deepEqual(await call('getNotificationPreferences', {}, successor), saved);
  assert.deepEqual(await call('getNotificationPreferences', {}, { ...reader, resource: 'other' }), prefs);
  assert.deepEqual(await call('getNotificationPreferences', {}, { ...reader, principal: 'other' }), prefs);
  assert.deepEqual(await call('getNotificationOperation', {
    id: preferenceKey, operation: 'updateNotificationPreferences',
  }, successor), { outcome: { status: 'COMMITTED', id: preferenceKey, version: saved.version } });
  assert.deepEqual(await call('getNotificationOperation', {
    id: changeKey, operation: 'markNotificationsRead',
  }, { ...reader, grantId: 'other' }), { outcome: { status: 'MISSING' } });
  assert.deepEqual(await call('listActivityNotifications', {}, successor), { items: [{ ...notice, read: true }] });
  assert.deepEqual(await mark(), { ids: [notice.id] });
  published = false;
  await assert.rejects(mark(), { code: 'NOT_FOUND' });
  assert.deepEqual(await call('listActivityNotifications', {}, reader), { items: [] });
  await assert.rejects(call('updateNotificationPreferences', edit, reader), { code: 'VERSION_CONFLICT' });
  await assert.rejects(call('updateNotificationPreferences', {
    expectedVersion: saved.version, changes: [{ topic: 'SECURITY', channel: 'PUSH', enabled: false }],
  }, reader), denied);
  assert.deepEqual(await call('getNotificationPreferences', {}, reader), saved);
  assert.deepEqual(await register(), one);
  await assert.rejects(call('bindNotificationDevice', { ...bind, registrationRef: 'changed' }, staff, bindId),
    { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(call('bindNotificationDevice', { ...bind, bindingId: 'another' }, staff), { code: 'CONFLICT' });
  const read = (authority: Authority) => call('getNotificationBinding', { id: bind.bindingId }, authority);
  for (const change of [{ tenant: 'tenant-b' }, { campus: 'campus-b' }]) {
    await assert.rejects(read({ ...staff, ...change }), { code: 'NOT_FOUND' });
  }
  for (const change of [{ resource: 'tower-b' }, { principal: 'desk-b' }, { shiftId: 'shift-2' },
    { grantVersion: 2 }, { grantId: 'different' }, { sessionId: 'later' }]) {
    await assert.rejects(read({ ...staff, ...change }), denied);
  }
  assert.deepEqual(await read(staff), one);
  const id = 'message-1';
  const queued = await queue(id);
  await cold();
  assert.deepEqual(await queue(id), queued);
  await assert.rejects(service.run(worker, 'notifications.lookupAttempt', api =>
    api.claimAttempt({ ...scope, id })), denied);
  await assert.rejects(service.run(worker, 'notifications.claimAttempt', api =>
    api.claimAttempt({ ...scope, resource: 'tower-b', id })), denied);
  const race = await Promise.allSettled([claim(id), claim(id)]);
  const winner = race.find(value => value.status === 'fulfilled')?.value;
  assert(winner?.data);
  assert.equal(race.find(value => value.status === 'rejected')?.reason.code, 'CONFLICT');
  await cold();
  assert.equal((await lookup(id)).providerKey, winner.providerKey);
  assert.equal((await status(id)).state, 'DISPATCHING');
  const hint = { id: winner.data.hintId, bindingId: bind.bindingId };
  assert.equal((await call('resolveNotificationHint', hint, staff)).targetId, 'notice-' + id);
  const receipt = {
    id, receiptId: randomUUID(), attemptId: winner.attemptId, expectedVersion: winner.version,
    outcome: 'UNKNOWN', observedAt: new Date(now).toISOString(),
  } as const;
  const op = randomUUID();
  await assert.rejects(call('recordNotificationReceipt', receipt, { ...adapter, principal: 'other' }), denied);
  const first = await call('recordNotificationReceipt', receipt, adapter, op);
  await cold();
  assert.deepEqual(await call('recordNotificationReceipt', receipt, adapter, op), first);
  assert.deepEqual(await call('recordNotificationReceipt', receipt, adapter), first);
  assert.deepEqual(await call('getNotificationReceipt', { id: first.id }, adapter), first);
  await assert.rejects(call('getNotificationReceipt', { id: first.id }, { ...adapter, resource: 'another' }), denied);
  assert.equal((await status(id)).state, 'UNKNOWN');
  await assert.rejects(claim(id), { code: 'CONFLICT' });
  await call('recordNotificationReceipt', {
    ...receipt, outcome: 'DELIVERED', expectedVersion: (await lookup(id)).version, receiptId: randomUUID(),
  }, adapter);
  await cold();
  assert.equal((await status(id)).state, 'DELIVERED');
  await queue('late');
  async function replace(bindingId: string) {
    return call('bindNotificationDevice', { ...bind, bindingId, registrationRef: randomUUID() }, replacement);
  }
  await replace('b2');
  await cold();
  assert.equal((await read(staff)).state, 'REVOKED');
  await assert.rejects(register(), { code: 'EXPIRED' });
  await assert.rejects(call('resolveNotificationHint', hint, staff), { code: 'EXPIRED' });
  await assert.rejects(call('resolveNotificationHint', { ...hint, bindingId: 'b2' }, replacement), denied);
  assert.equal(await claim('late'), null);
  await cold();
  assert.equal((await status('late')).state, 'SUPPRESSED');
  assert.equal((await call('revokeNotificationDevice', { id: 'b2', expectedVersion: 1 }, replacement)).state, 'REVOKED');
  await replace('b3');
  await queue('retire');
  const invalid = await claim('retire');
  assert(invalid);
  await call('recordNotificationReceipt', {
    ...receipt, id: 'retire', attemptId: invalid.attemptId, expectedVersion: invalid.version,
    receiptId: randomUUID(), outcome: 'PERMANENT_FAILURE',
  }, adapter);
  await cold();
  assert.equal(await service.run(worker, 'notifications.retireUnregistered', api => api.retireUnregistered(invalid)), true);
  await replace('b4');
  await cold();
  assert.equal(await service.run(worker, 'notifications.revokeBindings', api => api.revokeBindings(staff)), 0);
  assert.equal(await service.run(worker, 'notifications.revokeBindings', api => api.revokeBindings(replacement)), 1);
  assert.equal(await service.consumeArrival(worker, delivery), 'APPLIED');
  await cold();
  assert.equal(await service.consumeArrival(worker, delivery), 'DUPLICATE');
  // A later valid grant cannot acquire the previous lease or change the old intent.
  proof.grantVersion++;
  await assert.rejects(service.consumeArrival(worker, delivery), denied);
  await assert.rejects(service.consumeArrival(worker, { ...delivery, event: { ...event, id: randomUUID() } }), denied);
  proof.grantVersion--;
  hostActive = false;
  await assert.rejects(service.consumeArrival(worker, delivery), denied);
  hostActive = true;
  assert.equal((await status(proof.arrivalId)).state, 'QUEUED');
  const host = await claim(proof.arrivalId);
  assert(host && host.channel === 'SMS');
  const sms = { ...adapter, principal: host.accountRef };
  await call('recordNotificationReceipt', {
    ...receipt, id: host.intentId, attemptId: host.attemptId, expectedVersion: host.version,
    receiptId: randomUUID(), outcome: 'RETRYABLE_FAILURE',
  }, sms);
  await cold();
  await assert.rejects(claim(proof.arrivalId), { code: 'RATE_LIMITED' });
  now += 2_000;
  const retry = await claim(proof.arrivalId);
  assert(retry && retry.providerKey === host.providerKey && retry.attemptId !== host.attemptId);
  await call('recordNotificationReceipt', {
    ...receipt, id: retry.intentId, attemptId: retry.attemptId, expectedVersion: retry.version,
    receiptId: randomUUID(), outcome: 'DELIVERED',
  }, sms);
  await replace('b5');
  now = Date.parse(expiresAt);
  await cold();
  assert.equal((await call('getNotificationBinding', { id: 'b5' }, replacement)).state, 'EXPIRED');
  const subscriber = createPostgresArrivalConsumer({ ...arrivals, verify, pool, digestKey: key });
  const final = await subscriber.lookup(worker, delivery);
  assert.equal(final?.state, 'DELIVERED');
  assert.deepEqual(await status(proof.arrivalId), final);
  await assert.rejects(claim(proof.arrivalId), { code: 'CONFLICT' });
}
