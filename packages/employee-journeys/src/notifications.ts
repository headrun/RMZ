import { operations, type Input, type Output } from '@rmz/contracts';
import { check, type Context } from './scope.ts';

type Hint = Output<'resolveNotificationHint'>;
type Registration = Pick<Input<'bindNotificationDevice'>, 'registrationRef' | 'platform'>;

export function notifications(ctx: Context) {
  async function preferences() {
    const result = await ctx.read('getNotificationPreferences', {});
    check(new Set(result.settings.map(s => s.topic + '/' + s.channel)).size === result.settings.length);
    return result;
  }
  async function activity() {
    const result = await ctx.read('listActivityNotifications', {});
    check(new Set(result.items.map(row => row.id)).size === result.items.length);
    return result;
  }
  async function status(id: string) {
    const record = await ctx.read('getNotificationBinding', { id });
    check(record.id === id);
    if (record.state === 'ACTIVE') check(Date.parse(record.expiresAt) > ctx.now(), 'EXPIRED');
    return record;
  }
  async function active(id: string) {
    const record = await status(id);
    check(record.state === 'ACTIVE', 'EXPIRED');
    return record;
  }
  return {
    status,
    inbox: {
      preferences, activity,
      update(input: Input<'updateNotificationPreferences'>) {
        return ctx.exclusive('notification-settings', async () => {
          const parsed = operations.updateNotificationPreferences.input.safeParse(input);
          check(parsed.success, 'INVALID_INPUT');
          const { expectedVersion, changes } = parsed.data;
          check(new Set(changes.map(s => s.topic + '/' + s.channel)).size === changes.length, 'INVALID_INPUT');
          const resource = ctx.resourceFor('updateNotificationPreferences');
          check(resource === ctx.resourceFor('getNotificationPreferences'));
          const current = await preferences();
          check(current.version === expectedVersion, 'VERSION_CONFLICT');
          check(changes.every(change => current.settings.some(setting => !setting.locked &&
            setting.topic === change.topic && setting.channel === change.channel)));
          return ctx.withReference('updateNotificationPreferences', resource, parsed.data, receipt => {
            check(receipt.version > expectedVersion && changes.every(change => receipt.settings.some(setting =>
              setting.topic === change.topic && setting.channel === change.channel && setting.enabled === change.enabled)));
            return receipt;
          });
        });
      },
      markRead(input: Input<'markNotificationsRead'>) {
        return ctx.exclusive('notification-activity', async () => {
          const parsed = operations.markNotificationsRead.input.safeParse(input);
          check(parsed.success, 'INVALID_INPUT');
          const { ids } = parsed.data;
          check(new Set(ids).size === ids.length, 'INVALID_INPUT');
          const resource = ctx.resourceFor('markNotificationsRead');
          check(resource === ctx.resourceFor('listActivityNotifications'));
          const current = await activity();
          check(ids.every(id => current.items.some(item => item.id === id)));
          return ctx.withReference('markNotificationsRead', resource, parsed.data, receipt => {
            check(receipt.ids.length === ids.length && ids.every(id => receipt.ids.includes(id)));
            return receipt;
          });
        });
      },
    },
    bind({ platform, registrationRef }: Registration) {
      return ctx.exclusive('register-device', () => {
        const bindingId = ctx.id();
        return ctx.withReference('bindNotificationDevice', bindingId,
          { app: 'employee', bindingId, platform, registrationRef }, receipt => {
            check(receipt.id === bindingId && receipt.state === 'ACTIVE' && Date.parse(receipt.expiresAt) > ctx.now());
            return receipt;
          });
      });
    },
    revoke({ id, expectedVersion }: Input<'revokeNotificationDevice'>) {
      return ctx.exclusive('register-device', async () => {
        const record = await status(id);
        if (record.state !== 'ACTIVE') return record;
        check(record.version === expectedVersion, 'VERSION_CONFLICT');
        return ctx.withReference('revokeNotificationDevice', id, { id, expectedVersion }, receipt => {
          check(receipt.id === id && receipt.state === 'REVOKED' && receipt.version > expectedVersion);
          return receipt;
        });
      });
    },
    // Never treat a hint or notification ID as evidence about the destination.
    async resolve<T>({ id, bindingId }: Input<'resolveNotificationHint'>, refresh: (hint: Hint) => Promise<T>) {
      const initial = await active(bindingId);
      const hint = await ctx.read('resolveNotificationHint', { id, bindingId });
      const result = await ctx.live(() => refresh(hint));
      check((await active(bindingId)).version === initial.version, 'VERSION_CONFLICT');
      return result;
    },
  };
}
