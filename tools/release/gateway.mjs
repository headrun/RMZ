import { buildDeploymentGateway } from '../../services/api-edge-bff/src/index.ts';
import { ServiceError } from '../../packages/service-runtime/src/index.ts';

async function ready(config) {
  const signal = AbortSignal.timeout(5000);
  let cancel;
  const expired = new Promise(resolve => {
    cancel = () => resolve(false);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    return await Promise.race([config.ready(signal), expired]) === true && !signal.aborted;
  } catch {
    return false;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export async function startGateway(service, adapter, address) {
  const config = await adapter.createDeployment(service);
  let app;
  try {
    if (!config || config.service !== service || typeof config.ready !== 'function'
        || (config.close !== undefined && typeof config.close !== 'function')) throw new Error();
    if (!await ready(config)) throw new Error();
    app = buildDeploymentGateway(config.options);
    app.addHook('onRequest', async () => {
      if (!await ready(config)) throw new ServiceError('UNAVAILABLE');
    });
    app.addHook('onClose', async () => { await config.close?.(); });
    await app.listen(address);
    return app;
  } catch {
    if (app) await app.close();
    else if (typeof config?.close === 'function') await config.close();
    throw new Error('Gateway unavailable');
  }
}
