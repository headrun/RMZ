import { createContext, createElement, useContext, useEffect, useMemo, useSyncExternalStore,
  type ReactNode } from 'react';
import { ApiError, type ApiClient } from '@rmz/api-clients';
import type { Authority } from '@rmz/contracts/core';
import { createQuerySession, QuerySessionProvider, type QuerySession } from '@rmz/query-hooks';
import { createShiftController, type OperationalApp, type ShiftAdapter, type ShiftSession } from './controller.ts';
import type { PendingRef, Reconciliation } from './journal.ts';

export interface OperationalBindings {
  adapter: ShiftAdapter;
  createClient(auth: Authority, signal: AbortSignal): ApiClient | Promise<ApiClient>;
  lookup?(ref: PendingRef, auth: Authority, signal: AbortSignal, read: QuerySession['read']):
    ReturnType<Reconciliation['lookup']>;
}

function connectOperations({ adapter, createClient, lookup }: OperationalBindings) {
  let bound: { authority: Authority; signal: AbortSignal; queries: QuerySession } | undefined;
  const controller = createShiftController(adapter, {
    async connect(authority, signal) {
      const api = await createClient(authority, signal);
      if (signal.aborted) {
        api.close();
        return;
      }
      try {
        const guarded: ApiClient = {
          matches: value => api.matches(value),
          matchesBootstrap: (tenant, campus) => api.matchesBootstrap(tenant, campus),
          close: () => api.close(),
          async call(operation, input, options) {
            try {
              return await api.call(operation, input, options);
            } catch (error) {
              // An expired SDK can unmount every query observer before an
              // individual screen sees its 401. Restore the public gate here.
              if (!signal.aborted && (error instanceof ApiError && error.code === 'UNAUTHENTICATED' ||
                  !api.matches(authority))) void controller.lock('expired');
              throw error;
            }
          },
        };
        const queries = createQuerySession(authority, guarded);
        bound = { authority, signal, queries };
        signal.addEventListener('abort', () => {
          bound = undefined;
          queries.close();
        }, { once: true });
      } catch (error) {
        api.close();
        throw error;
      }
    },
    lookup: lookup ? async (ref, auth, signal) => {
      if (signal.aborted || bound?.signal !== signal || auth !== bound.authority) {
        throw new Error('Inactive shift');
      }
      return lookup(ref, auth, signal, bound.queries.read);
    } : undefined,
  });
  return { controller, app: adapter.app, current: () => bound };
}

const ShiftContext = createContext<ReturnType<typeof createShiftController> | null>(null);
const OperationsContext = createContext<ReturnType<typeof connectOperations> | null>(null);
const DutyContext = createContext<Authority | null>(null);

/** Mount once per installed app with stable device dependencies. No default identity. */
export function ShiftSessionProvider({ adapter, children }: { adapter: ShiftAdapter; children: ReactNode }) {
  const controller = useMemo(() => createShiftController(adapter), [adapter]);
  useEffect(() => controller.mount(), [controller]);
  return createElement(ShiftContext.Provider, { value: controller }, children);
}

export function OperationalProvider({ adapter, createClient, lookup, children }:
  OperationalBindings & { children: ReactNode }) {
  const binding = useMemo(() => connectOperations({ adapter, createClient, lookup }),
    [adapter, createClient, lookup]);
  useEffect(() => binding.controller.mount(), [binding]);
  return createElement(ShiftContext.Provider, { value: binding.controller },
    createElement(OperationsContext.Provider, { value: binding }, children));
}

export function useOperationalSetup(app: OperationalApp) {
  return useContext(OperationsContext)?.app === app;
}

export function useShiftSession(): ShiftSession {
  const provider = useContext(ShiftContext);
  const controller = useMemo(() => provider ?? createShiftController(), [provider]);
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
}

/** Gate the protected route tree on the exact controller snapshot and abort signal. */
export function OperationalScope({ app, session, children, fallback = null }: {
  app: OperationalApp; session: ShiftSession; children: ReactNode; fallback?: ReactNode;
}) {
  const binding = useContext(OperationsContext);
  const bound = binding?.current();
  if (!binding || !bound || binding.app !== app || session.phase !== 'active' ||
      session !== binding.controller.getSnapshot() || !session.isCurrent() ||
      session.signal !== bound.signal || session.shiftId !== bound.authority.shiftId ||
      session.scope.principal !== bound.authority.principal || session.scope.role !== bound.authority.role ||
      session.scope.tenant !== bound.authority.tenant || session.scope.campus !== bound.authority.campus ||
      session.scope.resource !== bound.authority.resource) return fallback;
  return createElement(DutyContext.Provider, { key: session.generation, value: bound.authority },
    createElement(QuerySessionProvider, { session: bound.queries }, children));
}

export function useOperationalAuthority(): Readonly<Authority> {
  const auth = useContext(DutyContext);
  if (!auth) throw new Error('An active operational scope is required.');
  return auth;
}
