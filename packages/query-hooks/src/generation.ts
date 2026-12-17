import { focusManager, onlineManager, QueryCache, QueryClient, type UseQueryOptions } from '@tanstack/react-query';
import { ApiError, type ApiClient } from '@rmz/api-clients';
import {
  isBootstrap, isTemporaryCredential, operations, type Input, type OperationName, type Output, type Scope,
} from '@rmz/contracts';
import { pollDelay, versionOf, type ReadOptions } from './polling.ts';
import { scopedKey } from './scopedKey.ts';

type ByMethod<M extends 'GET' | 'POST'> = {
  [K in OperationName]: (typeof operations)[K]['method'] extends M ? K : never;
}[OperationName];
export type QueryName = ByMethod<'GET'>;
export type MutationName = ByMethod<'POST'>;
export interface Command<K extends MutationName> {
  input: Input<K>;
  idempotencyKey: string;
  signal?: AbortSignal;
}

export class InactiveSessionError extends Error {
  constructor() {
    super('This query session is no longer active.');
    this.name = 'InactiveSessionError';
  }
}

// Used only as a React remount key. No identities or cache entries are global.
let nextGeneration = 0;

export class Generation {
  readonly key = ++nextGeneration;
  readonly cache: QueryClient;
  readonly #stop = new AbortController();
  readonly #pending = new Set<string>();
  readonly #reveals = new Map<AbortController, QueryName>();
  readonly #jitter = new WeakMap<Error, number>();

  constructor(
    private readonly scope: Scope,
    private readonly api: ApiClient,
    private readonly matches: () => boolean,
    private readonly bootstrap: boolean,
    private readonly onMismatch: () => void,
  ) {
    this.cache = new QueryClient({
      queryCache: new QueryCache({
        onError(error, query) {
          // A denied refetch must retire the previous representation without
          // clearing unrelated grants or starting another automatic request.
          if (error instanceof ApiError && error.code === 'FORBIDDEN') {
            query.setState({ data: undefined, dataUpdatedAt: 0, dataUpdateCount: 0 });
          }
        },
      }),
      defaultOptions: {
        queries: {
          retry: false, retryOnMount: false, refetchOnReconnect: false, refetchOnWindowFocus: false,
          // Preserve the exact validated representation for the SDK's weak ETag binding.
          structuralSharing: false,
        },
        // Never enqueue a command in an offline queue for a later operator.
        mutations: { retry: false, networkMode: 'always', gcTime: 30_000 },
      },
    });
  }

  active() {
    return !this.#stop.signal.aborted && this.matches();
  }

  assertActive() {
    if (this.active()) return;
    if (!this.#stop.signal.aborted) this.onMismatch();
    throw new InactiveSessionError();
  }

  retire() {
    this.#stop.abort();
    this.#conceal();
    // clear() alone detaches the query but leaves a mounted observer's
    // interval and last result alive until React unmounts. Reset after fencing
    // so all observers are disabled before they shed their current snapshot.
    void this.cache.resetQueries();
    this.cache.clear();
  }

  // Recheck both fulfillment and rejection, even if the transport ignored abort.
  async check<T>(promise: Promise<T>): Promise<T> {
    try {
      return await promise;
    } finally {
      this.assertActive();
    }
  }

  query<K extends QueryName>(
    operation: K, input: Input<K>, { enabled = true, poll }: ReadOptions<Output<K>> = {},
  ): UseQueryOptions<Output<K>> {
    const scope = this.scope;
    if (this.bootstrap || operations[operation].method !== 'GET' || isTemporaryCredential(operation)) {
      throw new InactiveSessionError();
    }
    // GET contracts are strict and flat. Snapshot before hashing so caller mutation
    // cannot change the transport target or insert credentials in the key.
    const parsed = operations[operation].input.safeParse(input);
    if (!parsed.success) throw new ApiError('INVALID_INPUT', 'local');
    const params = parsed.data as Input<K>;
    return {
      queryKey: scopedKey(scope, operation, params),
      enabled: () => enabled && this.active(),
      refetchIntervalInBackground: false,
      refetchInterval: ({ state }) => {
        if (!enabled || !this.active() || !poll) return false;
        const { data, error, errorUpdateCount } = state;
        // Re-renders must not keep resampling jitter and postponing a retry.
        if (error && !this.#jitter.has(error)) this.#jitter.set(error, Math.random());
        return pollDelay(poll, data, error, errorUpdateCount, error ? this.#jitter.get(error) : 0);
      },
      queryFn: async ({ signal }) => {
        this.assertActive();
        const previous = this.cache.getQueryData<Output<K>>(scopedKey(scope, operation, params));
        const snapshot = await this.check(this.api.call(operation, params, { signal, previous }));
        const before = versionOf(previous, poll);
        const after = versionOf(snapshot, poll);
        if (before === undefined || after === undefined || (after >= before && after <= before + 1)) {
          return snapshot;
        }
        // Do not assemble a history from partial, skipped or reordered events.
        if (signal.aborted) throw new InactiveSessionError();
        const current = await this.check(this.api.call(operation, params, { signal, refresh: true }));
        const version = versionOf(current, poll);
        if (version === undefined || version < Math.max(before, after)) {
          throw new Error('Unable to confirm the current server version.');
        }
        return current;
      },
    };
  }

  async read<K extends QueryName>(operation: K, input: Input<K>): Promise<Output<K>> {
    this.assertActive();
    if (isTemporaryCredential(operation)) {
      const request = this.openReveal(operation);
      try {
        const result = await this.reveal(operation, input, request);
        this.assertActive();
        if (request.signal.aborted) throw new InactiveSessionError();
        return result;
      } finally {
        request.abort();
      }
    }
    return this.check(this.cache.fetchQuery(this.query(operation, input)));
  }

  // Track cancellation only. Neither a TanStack query nor its settled promise
  // may retain a credential, even during an active display or after a 403.
  openReveal(operation: QueryName) {
    this.assertActive();
    if (this.bootstrap || !isTemporaryCredential(operation) || !focusManager.isFocused() || !onlineManager.isOnline()) {
      throw new InactiveSessionError();
    }
    const controller = new AbortController();
    this.#reveals.set(controller, operation);
    const cancel = (active: boolean) => { if (!active) controller.abort(); };
    const focus = focusManager.subscribe(cancel);
    const online = onlineManager.subscribe(cancel);
    controller.signal.addEventListener('abort', () => {
      this.#reveals.delete(controller);
      focus();
      online();
    }, { once: true });
    return controller;
  }

  async reveal<K extends QueryName>(operation: K, input: Input<K>, request: AbortController) {
    this.assertActive();
    const check = () => {
      if (this.#reveals.get(request) !== operation) throw new InactiveSessionError();
    };
    check();
    try {
      return await this.check(this.api.call(operation, input, { signal: request.signal, refresh: true }));
    } finally {
      check();
    }
  }

  #conceal(operation?: QueryName) {
    for (const [request, name] of this.#reveals) {
      if (!operation || operation === name) request.abort();
    }
  }

  invalidate(operation: QueryName) {
    this.assertActive();
    this.#conceal(operation);
    const scope = this.scope;
    const filter = { queryKey: scopedKey(scope, operation) };
    // Cancel even an initial read with no data, which TanStack may otherwise
    // deduplicate against the refresh after a command.
    void this.cache.cancelQueries(filter);
    return this.cache.invalidateQueries(filter);
  }

  mutation<K extends MutationName>(operation: K) {
    const scope = this.scope;
    const meta = operations[operation];
    if (meta.method !== 'POST' || isBootstrap(meta.permission.split('.')[0], operation, meta) !== this.bootstrap) {
      throw new InactiveSessionError();
    }
    return {
      mutationKey: scopedKey(scope, operation),
      mutationFn: async (take: () => Command<K>): Promise<Output<K>> => {
        const { input, signal, idempotencyKey } = take();
        this.assertActive();
        if (signal?.aborted) throw new InactiveSessionError();
        if (this.#pending.has(idempotencyKey)) throw new Error('Submission already in progress.');
        this.#pending.add(idempotencyKey);
        // A command can consume a proof, including when its acknowledgement is lost.
        this.#conceal();
        const controller = new AbortController();
        const cancel = () => controller.abort();
        this.#stop.signal.addEventListener('abort', cancel);
        signal?.addEventListener('abort', cancel);
        try {
          const result = await this.check(this.api.call(operation, input, {
            idempotencyKey, signal: controller.signal,
          }));
          if (controller.signal.aborted) throw new InactiveSessionError();
          // Commands cross service boundaries. Refresh each observed operation
          // once and mark its inactive pages stale, only in this generation.
          const reads = new Set(this.cache.getQueryCache().getAll().map(q => q.queryKey[5] as QueryName));
          for (const read of reads) void this.invalidate(read);
          return result;
        } finally {
          signal?.removeEventListener('abort', cancel);
          this.#stop.signal.removeEventListener('abort', cancel);
          this.#pending.delete(idempotencyKey);
        }
      },
    };
  }

  async submit<K extends MutationName>(operation: K, command: Command<K>): Promise<Output<K>> {
    this.assertActive();
    const mutations = this.cache.getMutationCache();
    const mutation = mutations.build(this.cache, this.mutation(operation));
    try {
      return await this.check(mutation.execute(once(command)));
    } finally {
      mutations.remove(mutation);
    }
  }
}

/** Keep command bodies out of mutation state after dispatch. Disable replay even within a generation. */
export function once<K extends MutationName>(command: Command<K> | undefined) {
  return () => {
    if (!command) throw new Error('A submission cannot be replayed.');
    const value = command;
    command = undefined;
    return value;
  };
}
