import { isIP } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { createServiceApp, discard, type Deployment } from './runtime.ts';
import { isServiceName, type ServiceName } from './registry.ts';

export interface Address { host: string; port: number }
export interface DeploymentAdapter {
  createDeployment(service: ServiceName): Promise<Deployment>;
}

function valid(address: Address) {
  return address && isIP(address.host) !== 0 &&
    Number.isInteger(address.port) && address.port >= 0 && address.port <= 65_535;
}

/** Explicit opt-in only. Port zero is available to isolated local callers. */
export async function startService(config: Deployment, address: Address): Promise<FastifyInstance> {
  if (!valid(address)) {
    await discard(config);
    throw new TypeError('Expected a bind address and port');
  }
  const { host, port } = address;
  const app = await createServiceApp(config);
  try {
    await app.listen({ host, port });
    return app;
  } catch {
    await app.close();
    throw new Error('Private service could not bind');
  }
}

export async function runService(name: ServiceName, adapter: DeploymentAdapter, address: Address) {
  if (!isServiceName(name) || !valid(address) || typeof adapter?.createDeployment !== 'function') {
    throw new TypeError('Invalid private service deployment');
  }
  const config = await adapter.createDeployment(name);
  if (config?.service !== name) {
    if (config) await discard(config);
    throw new TypeError('Deployment does not match the selected service');
  }
  return startService(config, address);
}
