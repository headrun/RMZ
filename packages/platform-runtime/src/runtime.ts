import { AuthError, type Authorizer } from '@rmz/auth-rbac';
import { authority, domains, isBootstrap, type Authority, type Domain } from '@rmz/contracts';
import type { Pool } from '@rmz/db-core';
import {
  buildServiceServer, ServiceError, type PersistenceOptions, type ServiceAuthorization, type ServiceServerOptions,
} from '@rmz/service-runtime';
import type { FastifyInstance } from 'fastify';
import { checkServicePool } from './database.ts';
import { instantiate, isServiceName, type ServiceName, type ServiceOptions } from './registry.ts';

type AccessRequest = Omit<ServiceAuthorization, 'delegation'>;
type Bootstrap = (request: AccessRequest, signal: AbortSignal) => Promise<boolean>;

interface Adapters extends PersistenceOptions {
  authenticateCaller: ServiceServerOptions['authenticateCaller'];
  /** Verify a short-lived proof for this service's audience against the current writer. */
  verifyDelegation: Authorizer;
  authorizeResource(request: AccessRequest, actor: Authority, signal: AbortSignal): Promise<boolean>;
  /** Check active generation and service dependencies. */
  ready(signal: AbortSignal): Promise<boolean>;
  timeoutMs?: number;
  /** Release non-pool resources after the server drains. */
  close?(): Promise<void>;
}

export type Deployment<K extends ServiceName = ServiceName> = {
  [N in K]: Adapters & { service: N; options: ServiceOptions<N> } &
    (N extends 'identity-and-tenancy' ? { authorizeBootstrap: Bootstrap } : { authorizeBootstrap?: never });
}[K];

function policy(domain: Domain, config: Deployment): ServiceServerOptions['authorize'] {
  const { verifyDelegation, authorizeResource, authorizeBootstrap } = config;
  return async ({ delegation, ...request }, signal) => {
    const { tenant, campus, permission, operation } = request;
    if (isBootstrap(domain.name, operation, domain.operations[operation])) {
      return !delegation && await authorizeBootstrap?.(request, signal) === true ? 'bootstrap' : null;
    }
    if (!delegation) return null;
    try {
      const actor = authority.safeParse(await verifyDelegation(delegation, { tenant, campus, permission, signal }));
      if (!actor.success || actor.data.tenant !== tenant || actor.data.campus !== campus ||
          actor.data.role === 'bootstrap' || !actor.data.permissions.includes(permission) || signal.aborted) return null;
      if (await authorizeResource(request, structuredClone(actor.data), signal) !== true) return null;
      return actor.data;
    } catch (error) {
      throw new ServiceError(error instanceof AuthError ? error.code : 'UNAVAILABLE');
    }
  };
}

const active = new WeakSet<Pool>();

async function requireReady(ready: Adapters['ready'], timeoutMs: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const deadline = new Promise<false>(resolve => {
      controller.signal.addEventListener('abort', () => resolve(false), { once: true });
    });
    if (!await Promise.race([ready(controller.signal), deadline])) throw new Error('Private service not ready');
  } finally {
    clearTimeout(timer);
  }
}

function claim(config: Deployment) {
  const { pool, close } = config;
  if (!pool || typeof pool.connect !== 'function' || typeof pool.end !== 'function' ||
      pool.ended || pool.ending || active.has(pool)) throw new Error('Expected a dedicated service pool');
  active.add(pool);
  let disposed = false;
  return async () => {
    if (disposed) return;
    disposed = true;
    try {
      if (!pool.ended) await pool.end();
    } finally {
      active.delete(pool);
      if (typeof close === 'function') await close();
    }
  };
}

/** Own the supplied private pool for the lifetime of one server. No listener starts here. */
export async function createServiceApp(config: Deployment): Promise<FastifyInstance> {
  const dispose = claim(config);
  let key: Buffer | undefined;
  try {
    const { service, pool, verify, authenticateCaller, ready, timeoutMs = 10_000 } = config;
    const domain = domains.find(candidate => candidate.name === service);
    if (!domain || !isServiceName(service) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 ||
        timeoutMs > 2_147_483_647 || !(config.key instanceof Uint8Array) || config.key.byteLength !== 32 ||
        !config.key.some(byte => byte !== 0) || typeof verify !== 'function' ||
        typeof authenticateCaller !== 'function' || typeof ready !== 'function' ||
        typeof config.verifyDelegation !== 'function' || typeof config.authorizeResource !== 'function' ||
        (service === 'identity-and-tenancy' && typeof config.authorizeBootstrap !== 'function') ||
        (config.close !== undefined && typeof config.close !== 'function')) {
      throw new TypeError('Incomplete private service deployment');
    }
    const available = async (signal: AbortSignal) => !signal.aborted && await ready(signal) === true &&
      !signal.aborted && await checkServicePool(pool, service) && !signal.aborted;
    const authorize = policy(domain, config);
    key = Buffer.from(config.key);
    const options = Object.freeze({ ...config.options });
    await requireReady(available, timeoutMs);
    const instance = await instantiate(service, options, { pool, key, verify });
    const app = buildServiceServer({
      domain, service: instance, authenticateCaller, ready: available,
      authorize, timeoutMs,
    });
    app.addHook('onClose', async () => {
      try { await dispose(); } finally { key?.fill(0); }
    });
    await app.ready();
    return app;
  } catch {
    key?.fill(0);
    await dispose().catch(() => {});
    // Dependency errors can contain credentials or private query details.
    throw new Error('Private service initialization failed');
  }
}

export async function discard(config: Deployment) {
  await claim(config)();
}
