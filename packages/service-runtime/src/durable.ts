import { randomUUID } from 'node:crypto';
import { authority, id, statusByCode, type Authority, type Domain, type ErrorCode } from '@rmz/contracts/core';
import { UnknownCommitError, withRecords, type Pool, type Records } from '@rmz/db-core';
import { prepare } from './dispatch.ts';
import { ServiceError, type GatewayCall, type Service } from './index.ts';
import { execute, transaction, type Outcome, type TransactionWork } from './transactions.ts';

export interface PersistenceOptions {
  pool: Pool;
  key: Uint8Array;
  /** Resolve current authority against the writer without taking this repository lock. */
  verify: (actor: Authority, permission: string) => boolean | Promise<boolean>;
}

export interface DurableContext extends Records {
  /** Exactly the permission verified for this transaction. Private proof readers must require a match. */
  readonly permission?: string;
  publish(event: unknown, businessKey: string): void;
  beforeCommit(effect: () => Promise<void>): void;
  afterCommit(effect: () => void | Promise<void>): void;
}

export interface PostgresServiceOptions<S extends Service> {
  checkReplay?(instance: S, call: GatewayCall, value: unknown, state: DurableContext): void | Promise<void>;
  /** Opt in only for an exact command and denial with safe, intentional security or expiry state. */
  keepRefusal?(call: GatewayCall, code: ErrorCode): boolean;
}

export function definePostgresService<S extends Service>(
  domain: Domain, persistence: PersistenceOptions, build: (state: DurableContext) => S,
  options: PostgresServiceOptions<S> = {},
): Service & {
  run<T>(actor: Authority, permission: string,
    work: (instance: S, state: DurableContext) => T | Promise<T>): Promise<T>;
} {
  const { pool, verify } = persistence;
  if (!(persistence.key instanceof Uint8Array) || persistence.key.byteLength !== 32
    || typeof verify !== 'function' || typeof pool?.connect !== 'function') {
    throw new TypeError('Invalid service persistence configuration');
  }
  const key = Buffer.from(persistence.key);

  async function scoped<T>(
    actor: Authority, permission: string, correlationId: string,
    work: TransactionWork<T>,
  ): Promise<T> {
    if (!actor.permissions.includes(permission) || actor.tenant === 'identity-vault' || actor.campus === 'identity-vault') {
      throw new ServiceError('FORBIDDEN');
    }
    async function check() {
      if (await verify(structuredClone(actor), permission) !== true) throw new ServiceError('FORBIDDEN');
    }
    const wakeups: (() => Promise<void> | void)[] = [];
    let outcome: Outcome<T>;
    try {
      await check();
      outcome = await withRecords(pool, actor, domain.name, key, async records => {
        await check();
        return transaction(domain, records, correlationId, permission, wakeups, work);
      }, check);
    } catch (error) {
      if (error instanceof UnknownCommitError) throw new ServiceError('UNKNOWN_OUTCOME');
      if (error instanceof ServiceError && typeof error.code === 'string' && Object.hasOwn(statusByCode, error.code)) {
        throw new ServiceError(error.code);
      }
      throw new ServiceError('UNAVAILABLE');
    }
    // The transaction is closed. A wakeup is optional and can never reverse the commit.
    await Promise.allSettled(wakeups.map(async wake => wake()));
    if (!outcome.ok) throw new ServiceError(outcome.code);
    return outcome.value;
  }

  return {
    async dispatch(request) {
      const { context, op, input, command } = prepare(domain, request);
      const { authority: actor, ...metadata } = context;
      const call: GatewayCall = {
        ...metadata, input,
        ...(request.authority === undefined ? {} : { authority: structuredClone(actor) }),
      };
      return scoped(actor, op.permission, context.correlationId, (state, records, discard) =>
        execute(state, records, discard, call, op, command, build, options));
    },
    async run<T>(actor: Authority, permission: string, work: (instance: S, state: DurableContext) => T | Promise<T>) {
      const parsed = authority.safeParse(actor);
      if (!parsed.success || parsed.data.role === 'bootstrap' ||
        permission === 'identity-and-tenancy.bootstrap' || !id.safeParse(permission).success) {
        throw new ServiceError('FORBIDDEN');
      }
      return scoped<T>(parsed.data, permission, randomUUID(), async state => {
        const instance = build(state);
        const value = await work(instance, state);
        if (Object.is(value, instance) || value === state || value === state.client) throw new ServiceError('FORBIDDEN');
        return { ok: true, value: structuredClone(value) };
      });
    },
  };
}
