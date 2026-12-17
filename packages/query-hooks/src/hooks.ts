'use client';

import { QueryClientProvider, useMutation, useQuery } from '@tanstack/react-query';
import { createContext, createElement, useContext, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { isTemporaryCredential, type Input, type Output } from '@rmz/contracts';
import { useCredential } from './credential.ts';
import { actionsFor, lifecycle, type QuerySession } from './session.ts';
import { once, type Command, type Generation, type MutationName, type QueryName } from './generation.ts';
import type { ReadOptions } from './polling.ts';

const Context = createContext<Generation | null>(null);

export function QuerySessionProvider({ session, children }: { session: QuerySession; children?: ReactNode }) {
  const { subscribe, snapshot } = session[lifecycle];
  const active = useSyncExternalStore(subscribe, snapshot, snapshot);
  if (!active) return null;
  // A TanStack observer owns its initial client. Remount even for a new grant
  // with the same key prefix, so neither the observer nor local form state crosses.
  return createElement(Context.Provider, { key: active.key, value: active },
    createElement(QueryClientProvider, { client: active.cache }, children));
}

function useGeneration() {
  const active = useContext(Context);
  if (!active) throw new Error('A QuerySessionProvider is required.');
  return active;
}

export function useQuerySession() {
  const active = useGeneration();
  return useMemo(() => actionsFor(active), [active]);
}

export function makeQueryHook<K extends QueryName>(operation: K) {
  if (isTemporaryCredential(operation)) {
    return function useScopedReveal(input: Input<K>, options?: ReadOptions<Output<K>>) {
      return useCredential(useGeneration(), operation, input, options?.enabled ?? true);
    };
  }
  return function useScopedRead(input: Input<K>, options?: ReadOptions<Output<K>>) {
    const active = useGeneration();
    const result = useQuery(active.query(operation, input, options), active.cache);
    const { error, status, isPending, isFetching, isFetchedAfterMount, isError, isSuccess } = result;
    return {
      data: !isError && active.active() ? result.data : undefined,
      error, status, isPending, isFetching, isFetchedAfterMount, isError, isSuccess,
      refetch: () => active.read(operation, input),
    };
  };
}

export interface CommandCallbacks<T> {
  onSuccess?: (data: T) => void;
  onError?: (error: Error) => void;
}

export function makeMutationHook<K extends MutationName>(operation: K) {
  return function useScopedCommand() {
    const active = useGeneration();
    const result = useMutation(active.mutation(operation), active.cache);
    const { data, error, status, isIdle, isPending, isError, isSuccess, reset } = result;
    async function mutateAsync(command: Command<K>, callbacks?: CommandCallbacks<Output<K>>) {
      active.assertActive();
      const { signal } = command;
      return active.check(result.mutateAsync(once(command), {
        onSuccess: value => {
          if (active.active() && !signal?.aborted) callbacks?.onSuccess?.(value);
        },
        onError: reason => {
          if (active.active() && !signal?.aborted) callbacks?.onError?.(reason);
        },
      }));
    }
    return {
      data: active.active() ? data : undefined, error, status, isIdle, isPending, isError, isSuccess,
      mutateAsync, reset,
      mutate(command: Command<K>, callbacks?: CommandCallbacks<Output<K>>) {
        // Like TanStack's mutate, errors are reported through state and onError.
        void mutateAsync(command, callbacks).catch(() => {});
      },
    };
  };
}
