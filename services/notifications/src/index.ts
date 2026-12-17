import { createHash } from 'node:crypto';
import { authority, envelope, id, type Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/notifications';
import { domain as visitors } from '@rmz/contracts/visitors-and-parcels';
import {
  definePostgresService, defineService, ServiceError, type DurableContext,
  type GatewayCall, type PersistenceOptions,
} from '@rmz/service-runtime';
import { createBindings, key, type Boundary, type RegistrationVerifier } from './bindings.ts';
import {
  createDelivery, SuppressedDelivery, type AttemptRef, type Eligibility, type HostRoute, type MessageRef,
  type NotificationIntent, type Route,
} from './delivery.ts';
import { createPostgresArrivalConsumer, type PostgresArrivalOptions } from './postgres.ts';
import { createPreferences, type PreferenceOptions } from './preferences.ts';
import type { Delivery } from '@rmz/event-store';

export type { NotificationIntent, MessageRef, AttemptRef, Route } from './delivery.ts';
export type { Registration } from './bindings.ts';

const arrivalPayload = visitors.emits['visitor.arrival-confirmed'];
export type ArrivalConfirmation = Boundary & ReturnType<typeof arrivalPayload.parse> & Route & {
  checkpoint: 'RECEPTION';
  version: number;
};

export interface NotificationOptions extends PreferenceOptions {
  clock?: () => number;
  active?: (actor: Authority, operation: string) => boolean;
  verifyRegistration?: RegistrationVerifier;
  resolveIntent?: (intentId: string, actor: Authority) => NotificationIntent | undefined;
  isEligible?: Eligibility;
  resolveHostAlert?: HostRoute;
}

function routeOf(route: Route): Route {
  const { expiresAt, accountId, channel } = route;
  if (!domain.operations.getNotificationStatus.output.shape.channel.unwrap().safeParse(channel).success) {
    throw new ServiceError('INVALID_INPUT');
  }
  if (route.channel !== 'PUSH') return { expiresAt, accountId, channel: route.channel };
  const { bindingId, target, targetId } = route;
  if (!id.safeParse(bindingId).success || !id.safeParse(targetId).success ||
      !domain.operations.resolveNotificationHint.output.shape.target.safeParse(target).success) {
    throw new ServiceError('INVALID_INPUT');
  }
  return { expiresAt, accountId, channel: 'PUSH', bindingId, target, targetId };
}

function buildService(options: NotificationOptions, state?: DurableContext) {
  const now = options.clock ?? Date.now;
  const bindings = createBindings(now, options.verifyRegistration, state);
  const preferences = createPreferences(options, now, state);
  const eligible: Eligibility = (intent, owner) => {
    if (!options.isEligible || (owner && !options.active)) throw new ServiceError('UNAVAILABLE');
    if (owner && options.active?.(structuredClone(owner), 'resolveNotificationHint') !== true) return false;
    return preferences.permitsRoute(intent, owner) && options.isEligible(intent, owner);
  };
  const delivery = createDelivery(now, bindings, eligible, state, proof => {
    const route = options.resolveHostAlert?.(proof);
    return route && routeOf(route);
  });
  const processed = new Map<string, string>();

  // The subscriber must supply a fresh, authenticated Visitors lookup, not the event as proof.
  function consumeArrival(raw: unknown, confirmed: ArrivalConfirmation) {
    // A durable subscription must use the authenticated inbox and Visitors receipt.
    if (state) throw new ServiceError('FORBIDDEN');
    const event = envelope.safeParse(raw);
    if (!event.success) throw new ServiceError('INVALID_INPUT');
    const message = event.data;
    const payload = arrivalPayload.safeParse(message.data);
    if (!payload.success) throw new ServiceError('INVALID_INPUT');
    const { visitId, memberId, arrivalId, hostId } = payload.data;
    if (message.source !== '/services/visitors-and-parcels' || message.type !== 'visitor.arrival-confirmed' ||
        message.subject !== memberId || message.entityversion !== confirmed.version ||
        message.tenantid !== confirmed.tenant || message.campusid !== confirmed.campus ||
        confirmed.checkpoint !== 'RECEPTION' || confirmed.visitId !== visitId ||
        confirmed.memberId !== memberId || confirmed.hostId !== hostId || confirmed.arrivalId !== arrivalId ||
        (confirmed.channel === 'PUSH' && (confirmed.target !== 'VISIT' || confirmed.targetId !== visitId))) {
      throw new ServiceError('FORBIDDEN');
    }
    const eventKey = key(confirmed, message.source, message.id);
    const fingerprint = JSON.stringify([visitId, memberId, hostId, arrivalId, confirmed.version, confirmed.resource]);
    if (processed.has(eventKey) && processed.get(eventKey) !== fingerprint) throw new ServiceError('CONFLICT');
    const status = delivery.enqueue({
      tenant: confirmed.tenant, campus: confirmed.campus, resource: confirmed.resource,
      source: visitors.name, id: arrivalId, recipientId: hostId, purpose: 'HOST_ARRIVAL',
      businessKey: createHash('sha256').update(JSON.stringify([visitId, memberId, hostId])).digest('hex'),
      ...routeOf(confirmed),
    });
    processed.set(eventKey, fingerprint);
    return status;
  }

  const service = defineService(domain, {
    getNotificationPreferences: (_, { authority }) => preferences.get(authority),
    updateNotificationPreferences: preferences.update,
    listActivityNotifications: (_, { authority }) => preferences.list(authority),
    markNotificationsRead: preferences.mark,
    getNotificationOperation: (input, { authority }) => preferences.outcome(authority, input),
    bindNotificationDevice: (input, { authority }) => bindings.register(input, authority),
    getNotificationBinding: ({ id }, { authority }) => bindings.get(authority, id),
    revokeNotificationDevice: (input, { authority }) => bindings.revoke(authority, input),
    resolveNotificationHint: (input, { authority }) => delivery.hint(authority, input),
    queueNotification: ({ intentId }, { authority }) => {
      if (authority.role !== 'notification-source') throw new ServiceError('FORBIDDEN');
      if (!options.resolveIntent) throw new ServiceError('UNAVAILABLE');
      const intent = options.resolveIntent(intentId, structuredClone(authority));
      if (!intent) throw new ServiceError('NOT_FOUND');
      const { id, tenant, campus, resource, purpose, source, businessKey, recipientId } = intent;
      if (id !== intentId || source !== authority.principal || tenant !== authority.tenant ||
          campus !== authority.campus || resource !== authority.resource || purpose === 'HOST_ARRIVAL') {
        throw new ServiceError('FORBIDDEN');
      }
      return delivery.enqueue({ id, tenant, campus, resource, purpose, source, businessKey, recipientId, ...routeOf(intent) });
    },
    getNotificationStatus: ({ id }, { authority }) => delivery.status(authority, id),
    recordNotificationReceipt: (input, { authority }) => delivery.record(authority, input),
    getNotificationReceipt: ({ id }, { authority }) => delivery.receipt(authority, id),
  });

  async function dispatch(call: GatewayCall) {
    const verified = authority.safeParse(call?.authority);
    if (!verified.success) throw new ServiceError('UNAUTHENTICATED');
    const actor = verified.data;
    const { operation, input, tenant, campus } = call;
    if (actor.tenant !== tenant || actor.campus !== campus) throw new ServiceError('FORBIDDEN');
    const checkCurrent = () => {
      if (!options.active) throw new ServiceError('UNAVAILABLE');
      if (options.active(structuredClone(actor), operation) !== true) throw new ServiceError('FORBIDDEN');
    };
    checkCurrent();
    const bindingId = input?.bindingId;
    const result = await service.dispatch({ ...call, authority: actor });
    checkCurrent();
    // The shared journal may return the original binding after rotation or revocation.
    // Fence that response too, including a handover while the handler was in flight.
    if (operation === 'bindNotificationDevice' || operation === 'resolveNotificationHint') {
      bindings.get(actor, String(bindingId), true);
    }
    return result;
  }

  async function checkReplay(call: GatewayCall) {
    const actor = call.authority;
    if (!actor || options.active?.(structuredClone(actor), call.operation) !== true) {
      throw new ServiceError('FORBIDDEN');
    }
    if (call.operation === 'bindNotificationDevice') bindings.get(actor, String(call.input.bindingId), true);
    if (call.operation === 'revokeNotificationDevice') bindings.get(actor, String(call.input.id));
    if (call.operation === 'markNotificationsRead') {
      await preferences.verifyVisible(actor, domain.operations.markNotificationsRead.input.parse(call.input).ids);
    }
  }

  return {
    checkReplay,
    dispatch, consumeArrival, revokeBindings: bindings.revokeBindings,
    claimAttempt: delivery.claimAttempt, lookupAttempt: delivery.lookupAttempt,
    retireUnregistered: delivery.retireUnregistered,
  };
}

export function createService(options: NotificationOptions = {}) {
  const { dispatch, consumeArrival, revokeBindings, claimAttempt, lookupAttempt, retireUnregistered } = buildService(options);
  return { dispatch, consumeArrival, revokeBindings, claimAttempt, lookupAttempt, retireUnregistered };
}

function workerActions(service: ReturnType<typeof buildService>, actor: Authority, permission: string) {
  if (actor.role !== 'notification-worker' || ![
    'notifications.claimAttempt', 'notifications.lookupAttempt',
    'notifications.retireUnregistered', 'notifications.revokeBindings',
  ].includes(permission)) throw new ServiceError('FORBIDDEN');
  function guard(action: string, scope: Boundary) {
    if (permission !== 'notifications.' + action ||
        actor.tenant !== scope.tenant || actor.campus !== scope.campus || actor.resource !== scope.resource) {
      throw new ServiceError('FORBIDDEN');
    }
  }
  return {
    claimAttempt(ref: MessageRef) {
      guard('claimAttempt', ref);
      try { return service.claimAttempt(ref); }
      catch (error) {
        // A definitive suppression is a committed result. Other faults must roll back.
        if (error instanceof SuppressedDelivery) return null;
        throw error;
      }
    },
    lookupAttempt(ref: MessageRef) {
      guard('lookupAttempt', ref);
      return service.lookupAttempt(ref);
    },
    retireUnregistered(ref: AttemptRef) {
      guard('retireUnregistered', ref);
      return service.retireUnregistered(ref);
    },
    revokeBindings(scope: Parameters<typeof service.revokeBindings>[0]) {
      guard('revokeBindings', scope);
      return service.revokeBindings(scope);
    },
  };
}

export type PostgresNotificationOptions = NotificationOptions & {
  arrivals?: Pick<PostgresArrivalOptions, 'confirmArrival' | 'eligibleUntil'>;
};

export function createPostgresService(options: PostgresNotificationOptions, persistence: PersistenceOptions) {
  const durable = definePostgresService(domain, persistence, state => buildService(options, state), {
    checkReplay: (instance, call) => instance.checkReplay(call),
  });
  const subscriber = options.arrivals && createPostgresArrivalConsumer({
    ...options.arrivals, pool: persistence.pool, digestKey: persistence.key,
    verify: async (worker, permission) => persistence.verify(structuredClone(worker), permission),
  });
  return {
    dispatch: durable.dispatch,
    async consumeArrival(worker: Authority, delivery: Delivery) {
      if (!subscriber) throw new ServiceError('UNAVAILABLE');
      return subscriber.consume(worker, delivery);
    },
    run<T>(actor: Authority, permission: string,
      work: (worker: ReturnType<typeof workerActions>, state: DurableContext) => T | Promise<T>) {
      return durable.run(actor, permission, (service, state) =>
        work(workerActions(service, structuredClone(state.actor), permission), state));
    },
  };
}
