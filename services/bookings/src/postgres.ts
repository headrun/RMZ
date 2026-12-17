import { domain } from '@rmz/contracts/bookings';
import { definePostgresService, ServiceError, type DurableContext, type GatewayCall,
  type PersistenceOptions } from '@rmz/service-runtime';
import type { Authority } from '@rmz/contracts/core';
import { createService, currentEmployment, type Options } from './index.ts';
import { install, load } from './sql.ts';
import { firstDelivery } from './inbox.ts';
import type { Allocation, Tower } from './inventory.ts';

type Local = ReturnType<typeof createService>;
const roles = {
  'booking-inventory': 'bookings.inventory',
  'booking-recovery': 'bookings.recovery',
  'booking-legacy': 'bookings.legacy',
  'outbox-publisher': 'events.publish',
} as const;

async function bindEmployee(state: DurableContext, options: Options) {
  const resolve = () => currentEmployment(options.checkGrant?.(structuredClone(state.actor)));
  const employmentId = resolve();
  await state.client.query("SELECT set_config('app.booking_employment_id', $1, true)", [employmentId]);
  state.beforeCommit(async () => {
    if (resolve() !== employmentId) throw new ServiceError('FORBIDDEN');
  });
  return employmentId;
}

function worker(state: DurableContext, options: Options) {
  const { actor } = state;
  let opened: Promise<Local> | undefined;
  function instance() {
    return opened ??= load(state).then(({ loaded, now }) => createService({ ...options, now }, loaded));
  }
  function requireScope(scope: Tower, ...allowed: (keyof typeof roles)[]) {
    if (scope.tenant !== actor.tenant || scope.campus !== actor.campus || scope.resource !== actor.resource ||
      !allowed.some(role => role === actor.role && actor.permissions.includes(roles[role]))) {
      throw new ServiceError('FORBIDDEN');
    }
  }
  return {
    async dispatch(call: GatewayCall) {
      if (!['employee','site-admin','lobby-manager'].includes(actor.role)) throw new ServiceError('FORBIDDEN');
      if (actor.role === 'employee') await bindEmployee(state, options);
      return (await instance()).dispatch(call);
    },
    async installInventory(allocations?: readonly Allocation[]) {
      requireScope(actor, 'booking-inventory','booking-legacy');
      if (opened) throw new ServiceError('CONFLICT');
      const seeds = allocations ?? options.allocations?.filter(a => a.tenant === actor.tenant
        && a.campus === actor.campus && a.resource === actor.resource
        && (actor.role !== 'booking-legacy' || a.allocation === 'LEGACY')) ?? [];
      if (!seeds.length) throw new ServiceError('INVALID_INPUT');
      await install(state, seeds);
    },
    async runExpiry(scope: Tower) {
      requireScope(scope, 'booking-recovery');
      (await instance()).runExpiry(scope);
    },
    async loseInventory(scope: Tower, slotId: string) {
      requireScope(scope, 'booking-inventory');
      (await instance()).loseInventory(scope, slotId);
    },
    async onFunding(scope: Tower, notice: Parameters<Local['onFunding']>[1]) {
      requireScope(scope, 'booking-recovery');
      if (!await firstDelivery(state, notice)) return;
      (await instance()).onFunding(scope, notice);
    },
    async reconcileBooking(scope: Tower, bookingId: string) {
      requireScope(scope, 'booking-recovery');
      (await instance()).reconcileBooking(scope, bookingId);
    },
    async onDeparture(scope: Tower, notice: Parameters<Local['onDeparture']>[1]) {
      requireScope(scope, 'booking-recovery','booking-legacy');
      if (!await firstDelivery(state, notice)) return;
      (await instance()).onDeparture(scope, notice);
    },
    async onLegacyClosure(scope: Tower, closure: Parameters<Local['onLegacyClosure']>[1]) {
      requireScope(scope, 'booking-legacy');
      (await instance()).onLegacyClosure(scope, closure);
    },
    async recordFulfilment(scope: Tower, bookingId: string, expectedVersion: number) {
      requireScope(scope, 'booking-recovery');
      (await instance()).recordFulfilment(scope, bookingId, expectedVersion);
    },
    async legacyCases(scope: Tower) {
      requireScope(scope, 'booking-legacy');
      return (await instance()).legacyCases(scope);
    },
    async pendingDecisions(scope: Tower) {
      requireScope(scope, 'booking-recovery');
      return (await instance()).pendingDecisions(scope);
    },
    async outbox(scope: Tower) {
      requireScope(scope, 'outbox-publisher');
      const result = await state.client.query(`SELECT envelope FROM outbox_events
        WHERE source='/services/bookings' ORDER BY created_at,event_id`);
      return result.rows.map(row => row.envelope);
    },
  };
}

type Worker = ReturnType<typeof worker>;

export function createPostgresService(options: Options, persistence: PersistenceOptions) {
  const runtime = definePostgresService(domain, persistence, state => worker(state, options), {
    // The booking may have expired or lost funding during the authoritative check.
    // Persist its release and compensation work even though the command was denied.
    keepRefusal: (call, code) => (call.operation === 'confirmBooking' && (code === 'EXPIRED' || code === 'CONFLICT'))
      || (call.operation === 'cancelBooking' && code === 'EXPIRED'),
    async checkReplay(_instance, call, _value, state) {
      const { actor, client } = state;
      if (call.operation === 'setBookingSlotAvailability') {
        const current = options.checkGrant?.(structuredClone(actor));
        if (actor.role !== 'site-admin' || !current?.active || !current.mfa
          || !(await client.query('SELECT 1 FROM booking_slots WHERE slot_id=$1', [call.input.id])).rowCount) {
          throw new ServiceError('FORBIDDEN');
        }
      } else {
        if (actor.role !== 'employee') throw new ServiceError('FORBIDDEN');
        const employmentId = await bindEmployee(state, options);
        const row = await client.query(`SELECT 1 FROM booking_reservations WHERE booking_id=$1
          AND owner='PLATFORM' AND member_id=$2 AND employment_id=$3`,
        [call.input.bookingId ?? call.input.id, actor.principal, employmentId]);
        if (row.rowCount !== 1) throw new ServiceError('FORBIDDEN');
      }
    },
  });
  return {
    dispatch: runtime.dispatch,
    async run<T>(actor: Authority, permission: string, task: (worker: Omit<Worker, 'dispatch'>) => Promise<T> | T) {
      if (!Object.hasOwn(roles, actor.role) || roles[actor.role as keyof typeof roles] !== permission) {
        throw new ServiceError('FORBIDDEN');
      }
      return runtime.run(actor, permission, instance => task(instance));
    },
  };
}
