import { isDeepStrictEqual } from 'node:util';
import { authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/visitors-and-parcels';
import {
  definePostgresService, defineService, type DurableContext, type GatewayCall, type PersistenceOptions,
} from '@rmz/service-runtime';
import { VisitorStore, ensure, type Actions, type Options } from './common.ts';
import { parcelHandlers } from './parcels.ts';
import { visitHandlers } from './visits.ts';

export type {
  Options, OutstandingLookup, OutstandingOwnerProof, OutstandingOwnerQuery, OutstandingVisitEntitlement, Validation,
} from './common.ts';

/** One instance per scoped transaction, or a process-local writer when state is omitted. */
export function createService(options: Options = {}, state?: DurableContext) {
  const store = new VisitorStore(options, state);
  const { handlers: visits, checkVisitReplay, ...access } = visitHandlers(store);
  const { handlers: parcels, checkParcelReplay, ...custody } = parcelHandlers(store);
  const handlers = {
    ...visits, ...parcels,
    getVisitorOperationStatus: ({ id }, ctx) => store.status(ctx, id),
  } satisfies Actions;
  const service = defineService(domain, handlers);

  async function dispatch(call: GatewayCall) {
    const parsed = authority.safeParse(call.authority);
    ensure(parsed.success, 'UNAUTHENTICATED');
    const actor = parsed.data;
    ensure(actor.tenant === call.tenant && actor.campus === call.campus);
    ensure(!state || isDeepStrictEqual(actor, state.actor));
    store.checkActive(actor, call.operation);
    // A lost duty after mutation must roll back the whole SQL transaction, including code attempts.
    state?.beforeCommit(async () => store.checkActive(actor, call.operation));
    const result = await service.dispatch({ ...call, authority: actor });
    if (!state) store.checkActive(actor, call.operation);
    return result;
  }

  return {
    dispatch, ...access, ...custody,
    notificationIntents: () => store.notifications(),
    checkReplay(call: GatewayCall, value: unknown) {
      ensure(state);
      store.checkActive(state.actor, call.operation);
      checkVisitReplay(call, value);
      checkParcelReplay(call, value);
    },
  };
}

export function createPostgresService(options: Options, persistence: PersistenceOptions) {
  return definePostgresService(domain, persistence, state => createService(options, state), {
    checkReplay: (service, call, value) => service.checkReplay(call, value),
    // Only failed code attempts and expiry audits can change state before these refusals.
    keepRefusal: (call, code) => call.operation === 'collectParcel' && (code === 'FORBIDDEN' || code === 'EXPIRED'),
  });
}
