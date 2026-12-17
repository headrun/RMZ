import { lstat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AuthError } from '../../packages/auth-rbac/src/index.ts';
import { ServiceError } from '../../packages/service-runtime/src/index.ts';

function positive(value) {
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
}

// Config is deployment-owned. An image can never switch to a sibling service.
export async function boot(service, nodeVersion, start, Pool) {
  let app;
  let stopping = false;
  const startupDeadline = setTimeout(() => {
    console.error('Runtime startup denied');
    process.exit(1);
  }, 30000);
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => process.exit(1), 9000);
    deadline.unref();
    try {
      await app?.close();
      process.exitCode = 0;
    } catch {
      console.error('Runtime shutdown failed');
      process.exitCode = 1;
    }
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  try {
    const host = process.env.HOST;
    const port = process.env.PORT;
    const path = process.env.RMZ_ADAPTER;
    const name = process.env.RMZ_SERVICE;
    if (process.versions.node !== nodeVersion || process.env.NODE_ENV !== 'production'
      || (name !== undefined && name !== service)
      || process.env.RMZ_DEPLOYMENT_MODE !== 'active' || !positive(process.env.RMZ_EXPECTED_GENERATION)
      || !['127.0.0.1', '0.0.0.0', '::1', '::'].includes(host) || !positive(port) || Number(port) > 65535
      || !path || !isAbsolute(path) || !(await lstat(path)).isFile()) throw new Error();
    const adapter = await import(pathToFileURL(path).href);
    if (typeof adapter.createDeployment !== 'function' || stopping) throw new Error();
    // Keep instanceof checks intact across the adapter boundary (including pg.DatabaseError).
    const bindings = Object.freeze({
      AuthError, ServiceError, ...(Pool ? { Pool } : {}),
      expectedGeneration: Number(process.env.RMZ_EXPECTED_GENERATION),
    });
    app = await start(service, {
      createDeployment: name => adapter.createDeployment(name, bindings),
    }, { host, port: Number(port) });
    if (stopping) await app.close();
    else console.log('Runtime listening', service);
  } catch {
    // Adapter exceptions can include secret material. Never print the original error.
    console.error('Runtime startup denied');
    process.exitCode = 1;
    setTimeout(() => process.exit(1), 1000).unref();
  } finally {
    clearTimeout(startupDeadline);
  }
}
