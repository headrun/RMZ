import { describe, expect, it } from 'vitest';
import type { Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/notifications';
import type { Input, Output } from '@rmz/contracts';
import {
  createService, type ArrivalConfirmation, type NotificationIntent, type NotificationOptions,
} from '../src/index.ts';

const base = { tenant: 't1', campus: 'c1', resource: 'desk-1' };
const time = Date.parse('2026-12-16T09:00:00Z');
const expiry = new Date(time + 60_000).toISOString();
const route = { channel: 'SMS', expiresAt: expiry, accountId: 'sms-1' } as const;
function actor(principal: string, role: string, shiftId?: string): Authority {
  return {
    ...base, role, principal, sessionId: 'session-' + principal, grantId: 'grant-' + principal,
    grantVersion: 1, ...(shiftId ? { shiftId } : {}),
    permissions: Object.values(domain.operations).map(operation => operation.permission),
  };
}
const employee = actor('host-1', 'employee');
const staff = actor('reception-1', 'reception', 'shift-1');
const source = actor('visitors-and-parcels', 'notification-source');
const adapter = actor(route.accountId, 'notification-adapter');
const intent: NotificationIntent = {
  ...base, ...route, id: 'm1', source: source.principal, businessKey: 'invitation-1',
  purpose: 'INVITE', recipientId: employee.principal,
};
const bind: Input<'bindNotificationDevice'> = {
  app: 'front-office', platform: 'ANDROID', bindingId: 'b1', registrationRef: 'device-1',
};
const ref = { ...base, id: intent.id };

function setup(overrides: NotificationOptions = {}) {
  let now = time;
  let sequence = 0;
  const service = createService({
    clock: () => now,
    active: () => true,
    verifyRegistration: () => ({ app: bind.app, platform: bind.platform, installationId: 'tablet', expiresAt: expiry }),
    resolveIntent: () => intent,
    isEligible: () => true,
    ...overrides,
  });
  async function call<K extends keyof typeof domain.operations>(
    operation: K, input: Input<K>, authority: Authority, op = 'synthetic-operation-id-' + ++sequence,
  ) {
    return await service.dispatch({
      domain: domain.name, operation, input, authority, tenant: authority.tenant, campus: authority.campus,
      correlationId: 'trace', operationId: op,
    }) as Output<K>;
  }
  const queue = (intentId = intent.id) => call('queueNotification', { intentId }, source);
  const status = (id = intent.id) => call('getNotificationStatus', { id }, source);
  function record(outcome: Input<'recordNotificationReceipt'>['outcome'], receiptId: string,
    extra: Partial<Input<'recordNotificationReceipt'>> = {}, who = adapter) {
    const { attemptId, version } = service.lookupAttempt(ref);
    return call('recordNotificationReceipt', {
      id: intent.id, attemptId, expectedVersion: version, receiptId,
      outcome, observedAt: new Date(now).toISOString(), ...extra,
    }, who);
  }
  return { service, call, queue, status, record, advance: (ms: number) => { now += ms; } };
}

describe('PRD-37, PRD-42 binding isolation and handover', () => {
  it('checks live authority before and after dispatch, including a replay of the same key', async () => {
    const missing = setup({ active: undefined });
    await expect(missing.call('bindNotificationDevice', bind, staff)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    let current = true;
    const { call } = setup({ active: () => current });
    const register = () => call('bindNotificationDevice', bind, staff, 'bind-authority-1010101010');
    await register();
    const replay = register();
    current = false;
    await expect(replay).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(register()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    current = true;
    await expect(register()).resolves.toMatchObject({ state: 'ACTIVE', version: 1 });
  });

  it('checks app, duty, device proof and service dependencies', async () => {
    const { call } = setup();
    for (const actor of [employee, { ...staff, shiftId: undefined }, { ...staff, role: 'guard' }]) {
      await expect(call('bindNotificationDevice', bind, actor)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(call('bindNotificationDevice', { ...bind, platform: 'IOS' }, staff))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(setup({ verifyRegistration: undefined }).call('bindNotificationDevice', bind, staff))
      .rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(setup({ verifyRegistration: () => ({
      app: bind.app, platform: bind.platform, installationId: 'tablet', expiresAt: new Date(time).toISOString(),
    }) }).call('bindNotificationDevice', bind, staff)).rejects.toMatchObject({ code: 'EXPIRED' });
  });

  it('scopes replay and status to the current operator, session and installation', async () => {
    const { call } = setup();
    const bindHere = () => call('bindNotificationDevice', bind, staff, 'bind-operation-1212121212');
    const [first, second] = await Promise.all([bindHere(), bindHere()]);
    expect(first).toEqual(second);
    expect(first).toEqual({ id: 'b1', state: 'ACTIVE', version: 1, expiresAt: expiry });
    const read = (who: Authority) => call('getNotificationBinding', { id: 'b1' }, who);
    for (const delta of [
      { sessionId: 'next' }, { grantId: 'other' }, { grantVersion: 2 }, { resource: 'desk-2' },
      { principal: 'staff-2' }, { role: 'guard' }, { shiftId: 'shift-2' },
    ]) {
      await expect(read({ ...staff, ...delta })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    for (const delta of [{ tenant: 't2' }, { campus: 'c2' }]) {
      await expect(read({ ...staff, ...delta })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    await expect(read(staff)).resolves.toEqual(first);
    await expect(call('bindNotificationDevice', { ...bind, bindingId: 'other' }, staff))
      .rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(call('revokeNotificationDevice', { id: 'b1', expectedVersion: 2 }, staff))
      .rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    await expect(call('revokeNotificationDevice', { id: 'b1', expectedVersion: 1 }, staff))
      .resolves.toMatchObject({ state: 'REVOKED', version: 2 });
    await expect(bindHere()).rejects.toMatchObject({ code: 'EXPIRED' });
  });

  it('allows Employee without a shift, expires and retires only a matched session', async () => {
    const { service, call, advance } = setup({
      verifyRegistration: () => ({ app: 'employee', platform: 'IOS', expiresAt: expiry, installationId: 'phone' }),
    });
    const input = { ...bind, app: 'employee', platform: 'IOS' } as const;
    await call('bindNotificationDevice', input, employee);
    expect(service.revokeBindings({ ...employee, sessionId: 'stale' })).toBe(0);
    advance(60_000);
    await expect(call('getNotificationBinding', { id: bind.bindingId }, employee))
      .resolves.toMatchObject({ state: 'EXPIRED' });
    expect(service.revokeBindings(employee)).toBe(1);
    expect(service.revokeBindings(employee)).toBe(0);
  });

  it('rejects late hints on a reassigned tablet and rechecks target authority', async () => {
    let allowed = true;
    const push: NotificationIntent = {
      ...intent, recipientId: staff.principal, channel: 'PUSH', target: 'NOTICE',
      targetId: 'broadcast-9', bindingId: bind.bindingId,
    };
    const { service, call, queue } = setup({
      resolveIntent: () => push, isEligible: (_, owner) => allowed && owner?.sessionId === staff.sessionId,
    });
    await call('bindNotificationDevice', bind, staff);
    await queue();
    const claim = service.claimAttempt(ref);
    expect(claim.binding).toMatchObject({ bindingId: bind.bindingId, app: bind.app });
    expect(Object.keys(claim.data!)).toEqual(['hintId']);
    const hint = { id: claim.data!.hintId, bindingId: bind.bindingId };
    await expect(call('resolveNotificationHint', hint, staff))
      .resolves.toEqual({ id: intent.id, version: 2, target: 'NOTICE', targetId: 'broadcast-9' });
    allowed = false;
    await expect(call('resolveNotificationHint', hint, staff)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    allowed = true;
    const replacement = actor('reception-2', 'reception', 'shift-2');
    await call('bindNotificationDevice', { ...bind, bindingId: 'b2', registrationRef: 'device-2' }, replacement);
    await expect(call('resolveNotificationHint', hint, staff)).rejects.toMatchObject({ code: 'EXPIRED' });
    await expect(call('resolveNotificationHint', { ...hint, bindingId: 'b2' }, replacement))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(service.revokeBindings(staff)).toBe(0);
    await expect(call('getNotificationBinding', { id: 'b2' }, replacement)).resolves.toMatchObject({ state: 'ACTIVE' });
  });

  it('retires only the exact binding with a confirmed unregistered provider attempt', async () => {
    const push: NotificationIntent = {
      ...intent, recipientId: staff.principal, channel: 'PUSH', target: 'NOTICE',
      targetId: 'broadcast-9', bindingId: bind.bindingId,
    };
    const { service, call, queue, record } = setup({ resolveIntent: () => push });
    await call('bindNotificationDevice', bind, staff);
    await queue();
    const claim = service.claimAttempt(ref);
    expect(() => service.retireUnregistered(claim)).toThrow('FORBIDDEN');
    await record('PERMANENT_FAILURE', 'invalid-registration');
    expect(() => service.retireUnregistered({ ...claim, accountRef: 'other' })).toThrow('FORBIDDEN');
    expect(service.retireUnregistered(claim)).toBe(true);
    await call('bindNotificationDevice', { ...bind, bindingId: 'b2', registrationRef: 'device-2' }, staff);
    expect(service.retireUnregistered(claim)).toBe(false);
    await expect(call('getNotificationBinding', { id: 'b2' }, staff)).resolves.toMatchObject({ state: 'ACTIVE' });
  });

  it('suppresses expired work and refuses missing registrations before dispatch', async () => {
    const push: NotificationIntent = {
      ...intent, channel: 'PUSH', target: 'VISIT', targetId: 'visit-1', bindingId: 'missing',
    };
    const { service, queue, status } = setup({ resolveIntent: () => push });
    await queue();
    expect(() => service.claimAttempt(ref)).toThrow('FORBIDDEN');
    await expect(status()).resolves.toMatchObject({ state: 'SUPPRESSED' });
    const expired = setup();
    await expired.queue();
    expired.advance(60_000);
    expect(() => expired.service.claimAttempt(ref)).toThrow('FORBIDDEN');
    await expect(expired.status()).resolves.toMatchObject({ state: 'SUPPRESSED' });
  });
});

describe('intent, dispatch and authenticated receipt lifecycle', () => {
  it('requires protected source, scoped resolution and fresh eligibility before I/O', async () => {
    const { call, queue, service, status } = setup({ isEligible: undefined });
    await expect(call('queueNotification', { intentId: 'm1' }, employee)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(setup({ resolveIntent: undefined }).queue()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(setup({ resolveIntent: () => undefined }).queue()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    for (const delta of [{ tenant: 't2' }, { resource: 'r2' }, { purpose: 'HOST_ARRIVAL' }]) {
      await expect(setup({ resolveIntent: () => ({ ...intent, ...delta }) }).queue())
        .rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(queue()).resolves.toMatchObject({ state: 'QUEUED', version: 1 });
    await expect(call('getNotificationStatus', { id: 'm1' }, employee)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(() => service.lookupAttempt(ref)).toThrow('NOT_FOUND');
    expect(() => service.claimAttempt(ref)).toThrow('UNAVAILABLE');
    expect(() => service.claimAttempt({ ...ref, resource: 'r2' })).toThrow('FORBIDDEN');
    await expect(status()).resolves.toMatchObject({ state: 'QUEUED' });
    const withdrawn = setup({ isEligible: () => false });
    await withdrawn.queue();
    expect(() => withdrawn.service.claimAttempt(ref)).toThrow('FORBIDDEN');
    await expect(withdrawn.status()).resolves.toMatchObject({ state: 'SUPPRESSED' });
  });

  it('deduplicates independent commands, checks request digests and preserves the original outcome', async () => {
    const { queue, call, service } = setup({ resolveIntent: id => ({ ...intent, id }) });
    const op = 'notification-idempotency-1';
    const first = await call('queueNotification', { intentId: 'm1' }, source, op);
    expect(await queue('another')).toEqual(first);
    service.claimAttempt(ref);
    expect(await call('queueNotification', { intentId: 'm1' }, source, op)).toEqual(first);
    await expect(call('queueNotification', { intentId: 'm2' }, source, op))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('fails closed when a source supplies an invalid channel, target or opaque identifier', async () => {
    for (const delta of [
      { channel: 'CHAT' }, { channel: 'PUSH', bindingId: 'b1', target: 'https', targetId: 'id' },
      { recipientId: 'invalid id' },
    ]) {
      const { queue } = setup({ resolveIntent: () => ({ ...intent, ...delta }) as NotificationIntent });
      await expect(queue()).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
  });

  it('requires account, attempt, timestamp and version consistency, deduplicating webhook races', async () => {
    const { service, queue, call, record, status } = setup();
    await queue();
    const attempt = service.claimAttempt(ref);
    await expect(record('ACCEPTED', 'receipt', {}, employee)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(record('ACCEPTED', 'receipt', {}, { ...adapter, principal: 'sms-2' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(record('ACCEPTED', 'receipt', { attemptId: 'bad' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(record('ACCEPTED', 'receipt', { expectedVersion: 1 })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    const [a, b] = await Promise.all([record('ACCEPTED', 'receipt'), record('ACCEPTED', 'receipt')]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ id: 'receipt', attemptId: attempt.attemptId, version: 1 });
    await expect(call('getNotificationReceipt', { id: a.id }, adapter)).resolves.toEqual(a);
    await expect(call('getNotificationReceipt', { id: a.id }, source)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call('getNotificationReceipt', { id: a.id }, { ...adapter, campus: 'elsewhere' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(record('DELIVERED', 'receipt')).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(status()).resolves.toMatchObject({ state: 'ACCEPTED', version: 3 });
  });

  it('recovers an ambiguous provider response only by lookup and handles reordered evidence', async () => {
    const { service, queue, record, status } = setup();
    await queue();
    const attempt = service.claimAttempt(ref);
    for (const state of ['DISPATCHING', 'UNKNOWN', 'ACCEPTED', 'DELIVERED'] as const) {
      if (state !== 'DISPATCHING') await record(state, 'evidence-' + state);
      if (state === 'ACCEPTED') await record('UNKNOWN', 'late-unknown');
      await expect(status()).resolves.toMatchObject({ state, channel: 'SMS' });
      expect(() => service.claimAttempt(ref)).toThrow('CONFLICT');
      expect(service.lookupAttempt(ref)).toMatchObject({ attemptId: attempt.attemptId, providerKey: attempt.providerKey });
    }
    await record('PERMANENT_FAILURE', 'late-failure');
    await expect(status()).resolves.toMatchObject({ state: 'DELIVERED' });
    expect(service.lookupAttempt(ref).disputed).toBe(true);
  });

  it.each(['EMAIL', 'WHATSAPP'] as const)('bounds %s retry and reuses the provider key', async channel => {
    const { service, queue, record, status, advance } = setup({ resolveIntent: () => ({ ...intent, channel }) });
    await queue();
    const original = service.claimAttempt(ref);
    await record('RETRYABLE_FAILURE', 'receipt-1');
    await expect(status()).resolves.toMatchObject({ state: 'RETRY_WAIT', channel });
    expect(() => service.claimAttempt(ref)).toThrow('RATE_LIMITED');
    advance(1300);
    const retry = service.claimAttempt(ref);
    expect(retry.attemptId).not.toBe(original.attemptId);
    expect(retry.providerKey).toBe(original.providerKey);
    await record('RETRYABLE_FAILURE', 'receipt-2');
    await expect(status()).resolves.toMatchObject({ state: 'FAILED' });
    expect(() => service.claimAttempt(ref)).toThrow('CONFLICT');
  });

  it('blocks a scheduled resend on contradictory evidence and a permanent rejection', async () => {
    for (const first of ['RETRYABLE_FAILURE', 'PERMANENT_FAILURE'] as const) {
      const { service, queue, record, status, advance } = setup();
      await queue();
      service.claimAttempt(ref);
      await record(first, 'failure');
      if (first === 'RETRYABLE_FAILURE') {
        await record('DELIVERED', 'late-success');
        await expect(status()).resolves.toMatchObject({ state: 'UNKNOWN' });
        expect(service.lookupAttempt(ref).disputed).toBe(true);
      } else await expect(status()).resolves.toMatchObject({ state: 'FAILED' });
      advance(5000);
      expect(() => service.claimAttempt(ref)).toThrow('CONFLICT');
    }
  });
});

describe('PRD-10, W-03, W-04, W-13 reception-only host alert', () => {
  const data = { visitId: 'visit', memberId: 'member', hostId: 'host-1', arrivalId: 'arrival' };
  const event = {
    specversion: '1.0', id: 'event1', source: '/services/visitors-and-parcels',
    type: 'visitor.arrival-confirmed', subject: data.memberId, time: new Date(time).toISOString(),
    datacontenttype: 'application/json', tenantid: base.tenant, campusid: base.campus, entityversion: 2,
    correlationid: 'trace', causationid: 'check-in', schemaversion: '1.0.0', data,
  };
  const proof: ArrivalConfirmation = { ...base, ...route, ...data, version: 2, checkpoint: 'RECEPTION' };

  it('deduplicates event IDs and guest business keys independently, preserving separate group members', async () => {
    const { service, status } = setup();
    const first = service.consumeArrival(event, proof);
    expect(first).toMatchObject({ id: data.arrivalId, state: 'QUEUED' });
    expect(service.consumeArrival(event, proof)).toEqual(first);
    const same = { ...data, arrivalId: 'other' };
    expect(service.consumeArrival({ ...event, id: 'event2', data: same }, { ...proof, ...same })).toEqual(first);
    const second = { ...data, memberId: 'member2', arrivalId: 'arrival2' };
    const groupEvent = { ...event, id: 'event3', subject: second.memberId, data: second };
    expect(service.consumeArrival(groupEvent, { ...proof, ...second })).toMatchObject({ id: 'arrival2' });
    expect(() => service.consumeArrival({ ...groupEvent, id: event.id }, { ...proof, ...second })).toThrow('CONFLICT');
    service.claimAttempt({ ...base, id: data.arrivalId });
    await expect(status(data.arrivalId)).resolves.toMatchObject({ state: 'DISPATCHING' });
    expect(() => service.claimAttempt({ ...base, id: same.arrivalId })).toThrow('NOT_FOUND');
    await expect(status(second.arrivalId)).resolves.toMatchObject({ state: 'QUEUED' });
  });

  it('rejects a forged producer, stale lookup, wrong scopes, gate and unrecognised payload fields', () => {
    const { service } = setup();
    for (const change of [{ source: 'gate' }, { entityversion: 3 }, { tenantid: 't2' }, { campusid: 'c2' }]) {
      expect(() => service.consumeArrival({ ...event, ...change }, proof)).toThrow('FORBIDDEN');
    }
    expect(() => service.consumeArrival(event, { ...proof, checkpoint: 'GATE' } as unknown as ArrivalConfirmation))
      .toThrow('FORBIDDEN');
    expect(() => service.consumeArrival({ ...event, data: { ...data, location: 'gate' } }, proof)).toThrow('INVALID_INPUT');
    expect(() => service.consumeArrival(event, { ...proof, expiresAt: event.time })).toThrow('EXPIRED');
    expect(service.consumeArrival(event, proof).version).toBe(1);
  });
});
