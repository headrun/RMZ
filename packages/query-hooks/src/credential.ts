'use client';

import { useMemo, useSyncExternalStore } from 'react';
import type { QueryStatus } from '@tanstack/react-query';
import { ApiError } from '@rmz/api-clients';
import { operations, type Input, type Output } from '@rmz/contracts';
import { InactiveSessionError, type Generation, type QueryName } from './generation.ts';

// One mounted display owns the value. React snapshots hold a revocable getter,
// so a retained result cannot expose an old code after dismissal or replacement.
function display<K extends QueryName>(active: Generation, operation: K, id: string, enabled: boolean) {
  let notify: (() => void) | undefined;
  let request: AbortController | undefined;
  let value: Output<K> | undefined;
  let expiresAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function state(status: QueryStatus, isFetching = false, error: Error | null = null) {
    const owner = request;
    return {
      get data() {
        return status === 'success' && owner === request && active.active() && Date.now() < expiresAt
          ? value : undefined;
      },
      error, status, isFetching, isPending: status === 'pending', isFetchedAfterMount: status !== 'pending',
      isError: status === 'error', isSuccess: status === 'success', refetch,
    };
  }
  let current = state('pending');
  function update(next: typeof current) {
    current = next;
    notify?.();
  }

  async function refetch(): Promise<Output<K>> {
    if (!notify || !enabled) throw new InactiveSessionError();
    request?.abort();
    const owner = active.openReveal(operation);
    request = owner;
    owner.signal.addEventListener('abort', () => {
      clearTimeout(timer);
      value = undefined;
      request = undefined;
      update(state('pending'));
    }, { once: true });
    update(state('pending', true));
    try {
      const result = await active.reveal(operation, { id } as Input<K>, owner);
      if (request !== owner || !active.active()) throw new InactiveSessionError();
      const subject = 'orderId' in result ? result.orderId : 'id' in result ? result.id : undefined;
      if (subject !== id || !('expiresAt' in result)) throw new ApiError('INTERNAL', 'local');
      expiresAt = Date.parse(result.expiresAt);
      const remaining = expiresAt - Date.now();
      if (!(remaining > 0)) throw new ApiError('EXPIRED', 'local');
      value = result;
      timer = setTimeout(() => owner.abort(), Math.min(remaining, 2_147_483_647));
      update(state('success'));
      return result;
    } catch (error) {
      if (request === owner) {
        owner.abort();
        update(state('error', false, error instanceof ApiError ? error : new ApiError('UNAVAILABLE', 'local')));
      }
      throw error;
    }
  }

  return {
    snapshot: () => current,
    subscribe(listener: () => void) {
      notify = listener;
      // The first Strict Mode subscription can be torn down immediately.
      let attached = true;
      if (enabled) queueMicrotask(() => {
        if (attached && !request) void refetch().catch(() => {});
      });
      return () => {
        attached = false;
        notify = undefined;
        request?.abort();
      };
    },
  };
}

export function useCredential<K extends QueryName>(active: Generation, operation: K, input: Input<K>, enabled: boolean) {
  const parsed = operations[operation].input.safeParse(input);
  if (!parsed.success || !('id' in parsed.data)) throw new ApiError('INVALID_INPUT', 'local');
  const { id } = parsed.data;
  const view = useMemo(() => display(active, operation, id, enabled), [active, operation, id, enabled]);
  return useSyncExternalStore(view.subscribe, view.snapshot, view.snapshot);
}
