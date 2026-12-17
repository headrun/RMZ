import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Authority, Input, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/notifications';
import { ServiceError } from '@rmz/service-runtime';
import { createService, type NotificationOptions } from '../src/index.ts';

const actor = {
  tenant: 'tenant-a', campus: 'campus-a', role: 'employee', resource: 'employment-a',
  principal: 'owner', grantId: 'grant-a', grantVersion: 1, sessionId: 'session-a',
  permissions: Object.values(domain.operations).map(op => op.permission),
};
const order = { ...actor, version: 1, target: 'ORDER', targetId: 'order-1', title: 'Order ready' } as const;
const alert = { ...actor, version: 2, target: 'INCIDENT', targetId: 'case-1', title: 'SOS received' } as const;
const quiet = { topic: 'ORDERS', channel: 'IN_APP', enabled: false } as const;
const edit = { changes: [quiet], expectedVersion: 1 };

function setup(options: NotificationOptions = {}) {
  let now = Date.parse('2026-12-16T10:00:00Z');
  const service = createService({ active: () => true, activity: async () => [order, alert],
    clock: () => now, ...options });
  async function call<K extends keyof typeof domain.operations>(operation: K, input: Input<K>,
    authority: Authority = actor, operationId: string = randomUUID()) {
    const { tenant, campus } = authority;
    return await service.dispatch({ operation, domain: domain.name, authority, tenant, campus, input,
      operationId, correlationId: randomUUID() }) as Output<K>;
  }
  return { service, call, tick() { now += 5_000; } };
}

describe('Scoped preference enforcement and current employee activity', () => {
  it('locks every safety and account channel, rejects mixed and duplicate writes and scopes revisions', async () => {
    const { call } = setup();
    const baseline = await call('getNotificationPreferences', {});
    expect(baseline.settings).toHaveLength(35);
    expect(baseline.settings.filter(item => item.locked && item.enabled)).toHaveLength(10);
    for (const topic of ['SECURITY', 'SAFETY'] as const) {
      await expect(call('updateNotificationPreferences', {
        ...edit, changes: [quiet, { topic, channel: 'SMS', enabled: false }],
      })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(call('updateNotificationPreferences', { ...edit, changes: [quiet, quiet] }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(await call('getNotificationPreferences', {})).toEqual(baseline);
    const key = randomUUID();
    const update = () => call('updateNotificationPreferences', edit, actor, key);
    const next = await update();
    expect(next.version).toBe(2);
    expect(await update()).toEqual(next);
    await expect(call('updateNotificationPreferences', edit)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    const input = { operation: 'updateNotificationPreferences', id: key } as const;
    expect(await call('getNotificationOperation', input, { ...actor, sessionId: 'renewed' }))
      .toEqual({ outcome: { status: 'COMMITTED', version: 2, id: key } });
    await expect(call('getNotificationOperation', input, {
      ...actor, permissions: [domain.operations.getNotificationOperation.permission],
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    for (const change of [{ tenant: 'other' }, { campus: 'other' }, { principal: 'other' }, { resource: 'other' }]) {
      const other = { ...actor, ...change };
      expect(await call('getNotificationPreferences', {}, other)).toEqual(baseline);
      expect(await call('getNotificationOperation', input, other)).toEqual({ outcome: { status: 'MISSING' } });
    }
    for (const change of [{ role: 'outlet' }, { shiftId: 'staff-shift' }]) {
      await expect(call('getNotificationPreferences', {}, { ...actor, ...change })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
  });

  it('marks only current, visible versions without hiding mandatory activity or restoring withdrawn content', async () => {
    let version = 1;
    const { call, tick } = setup({ activity: async () => [{ ...order, version }, alert] });
    const list = async () => (await call('listActivityNotifications', {})).items;
    const [first, second] = await list();
    const ids = [first.id];
    const operationId = randomUUID();
    await expect(call('markNotificationsRead', { ids: [first.id, first.id] })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(call('markNotificationsRead', { ids: [first.id, 'foreign'] })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await list())[0].read).toBe(false);
    expect(await call('markNotificationsRead', { ids }, actor, operationId)).toEqual({ ids });
    expect(await call('getNotificationOperation', { operation: 'markNotificationsRead', id: operationId }))
      .toEqual({ outcome: { id: operationId, status: 'COMMITTED', version: 1 } });
    tick();
    expect(await list()).toEqual([{ ...first, read: true }, second]);
    version++;
    await expect(call('markNotificationsRead', { ids })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const [next] = await list();
    expect(next.read).toBe(false);
    expect(next.id).not.toEqual(first.id);
    await call('updateNotificationPreferences', edit);
    expect(await list()).toEqual([second]);
    await expect(call('markNotificationsRead', { ids: [next.id] })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('denies missing dependencies, malformed, stale, duplicate and cross-scope projections', async () => {
    for (const activity of [
      undefined, async () => { throw new Error('down'); }, async () => [alert, alert], async () => [{ ...order, title: '' }],
    ]) {
      await expect(setup({ activity }).call('listActivityNotifications', {})).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    }
    for (const activity of [
      async () => { throw new ServiceError('FORBIDDEN'); }, async () => [{ ...order, principal: 'other' }],
      async () => [{ ...order, version: 0 }],
    ]) {
      await expect(setup({ activity }).call('listActivityNotifications', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
  });

  it('rechecks optional external channel choices when claiming queued work and never grants consent', async () => {
    let eligible = true;
    let scope: string | undefined = actor.resource;
    const source = { ...actor, principal: 'food-ordering', role: 'notification-source', resource: 'outlet-a' };
    const { call, service } = setup({
      resolveIntent: id => ({
        ...source, source: source.principal, recipientId: actor.principal, id, businessKey: id, purpose: 'ORDER_READY',
        expiresAt: '2026-12-16T11:00:00Z', channel: 'EMAIL', accountId: 'email-adapter',
      }),
      isEligible: () => eligible, preferenceResource: () => scope,
    });
    async function queue() {
      const id = randomUUID();
      await call('queueNotification', { intentId: id }, source);
      return () => service.claimAttempt({ ...source, id });
    }
    expect(await queue()).toThrow('FORBIDDEN');
    const choice = { ...quiet, channel: 'EMAIL', enabled: true } as const;
    await call('updateNotificationPreferences', { expectedVersion: 1, changes: [choice] });
    expect((await queue())()).toMatchObject({ channel: 'EMAIL' });
    eligible = false;
    expect(await queue()).toThrow('FORBIDDEN');
    eligible = true;
    scope = undefined;
    expect(await queue()).toThrow('FORBIDDEN');
    scope = actor.resource;
    const pending = await queue();
    await call('updateNotificationPreferences', { expectedVersion: 2, changes: [{ ...choice, enabled: false }] });
    expect(pending).toThrow('FORBIDDEN');
  });
});
