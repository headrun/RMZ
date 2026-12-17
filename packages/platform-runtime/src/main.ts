import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { isServiceName, runService, type DeploymentAdapter } from './index.ts';

// Only the operator's read-only deployment module provides workload and database
// credentials. No URL, shell command, adapter source or default module is accepted.
export async function main(environment: NodeJS.ProcessEnv) {
  const { RMZ_SERVICE: name, RMZ_ADAPTER: path, HOST: host, PORT: port } = environment;
  if (!isServiceName(name) || !path || !isAbsolute(path) || !host || !port || !/^[1-9]\d{0,4}$/.test(port)) {
    throw new TypeError('Missing or invalid deployment settings');
  }
  const adapter: DeploymentAdapter = await import(pathToFileURL(path).href);
  const app = await runService(name, adapter, { host, port: Number(port) });
  stopOnSignals(app);
}

export function stopOnSignals(app: FastifyInstance) {
  let draining: Promise<void> | undefined;
  function stop() {
    draining ??= app.close().catch(() => {
      process.exitCode = 1;
      console.error('Private service shutdown failed.');
    }).finally(() => {
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
    });
    return draining;
  }
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  return stop;
}

if (import.meta.main) {
  void main(process.env).catch(() => {
    process.exitCode = 1;
    console.error('Private service startup failed.');
  });
}
