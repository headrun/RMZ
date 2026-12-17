import type { ApiClient } from '@rmz/api-clients';
import { authority, scope, type Authority, type Scope } from '@rmz/contracts/core';
import { Generation, InactiveSessionError } from './generation.ts';

// Internal provider binding. Consumers use the scoped actions, never a raw QueryClient.
export const lifecycle = Symbol('query lifecycle');

export function actionsFor(generation: Generation) {
  return {
    read: generation.read.bind(generation),
    submit: generation.submit.bind(generation),
    invalidate: generation.invalidate.bind(generation),
    /** Bind event handlers, push hints and the last step after any asynchronous work. */
    guard<A extends unknown[], T>(callback: (...args: A) => T) {
      return (...args: A) => generation.active() ? callback(...args) : undefined;
    },
  };
}

function sessionFor(bound: Scope, api: ApiClient, matches: () => boolean, bootstrap: boolean) {
  if (!matches()) throw new InactiveSessionError();
  const listeners = new Set<() => void>();
  const create = () => new Generation(bound, api, matches, bootstrap, close);
  let current: Generation | undefined = create();
  let closed = false;
  let epoch = 0;

  function notify() {
    for (const listener of listeners) listener();
  }

  function suspend() {
    epoch++;
    const outgoing = current;
    current = undefined;
    outgoing?.retire();
    notify();
  }

  function close() {
    if (closed) return;
    closed = true;
    suspend();
    api.close();
  }

  function active() {
    if (!current?.active()) throw new InactiveSessionError();
    return current;
  }

  return {
    [lifecycle]: {
      snapshot: () => current?.active() ? current : undefined,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
    get read() { return actionsFor(active()).read; },
    get submit() { return actionsFor(active()).submit; },
    get invalidate() { return actionsFor(active()).invalidate; },
    get guard() { return actionsFor(active()).guard; },
    suspend,
    close,
    async resume(revalidate: () => Promise<Authority>) {
      if (closed || current || bootstrap) throw new InactiveSessionError();
      const attempt = ++epoch;
      const fresh = authority.parse(await revalidate());
      if (closed || attempt !== epoch) throw new InactiveSessionError();
      if (!matches() || !api.matches(fresh)) {
        close();
        throw new InactiveSessionError();
      }
      current = create();
      notify();
    },
  };
}

/** Create once per sign-in or server request. The SDK instance belongs exclusively to this session. */
export function createQuerySession(value: Authority, api: ApiClient) {
  const verified = authority.parse(value);
  const { principal, tenant, campus, role, resource } = verified;
  return sessionFor({ principal, tenant, campus, role, resource }, api, () => api.matches(verified), false);
}

/** Pre-authentication data and protected reads never share a cache. */
export function createBootstrapSession(tenant: string, campus: string, api: ApiClient) {
  const bound = scope.parse({ principal: 'bootstrap', role: 'bootstrap', resource: 'bootstrap', tenant, campus });
  return sessionFor(bound, api, () => api.matchesBootstrap(tenant, campus), true);
}

export type QuerySession = ReturnType<typeof createQuerySession>;
