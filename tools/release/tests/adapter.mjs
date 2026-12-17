// Only the release smoke test copies this into a temporary directory outside the build contexts.
import { randomBytes } from 'node:crypto';

const deny = async () => { throw new Error('Unexpected dispatch'); };
const denials = {
  'identity-and-tenancy': { employeeResources: () => [], visitorActive: () => false },
  mobility: { visitorAccess: () => undefined },
  'food-ordering': { visit: () => null },
  'payments-and-finance': { visitorPayment: () => undefined, source: () => undefined },
};

export function denialOptions(service, callbacks) {
  const options = Object.fromEntries(callbacks.map(name => [name, deny]));
  // Match the resolver's return type without granting resources or masking absent callbacks.
  for (const [name, resolve] of Object.entries(denials[service] ?? {})) {
    if (Object.hasOwn(options, name)) options[name] = resolve;
  }
  return options;
}

export async function createDeployment(service, bindings) {
  if (!Object.isFrozen(bindings) || bindings.expectedGeneration !== 1
    || typeof bindings.AuthError !== 'function' || typeof bindings.ServiceError !== 'function'
    || (service === 'api-edge-bff' ? 'Pool' in bindings : typeof bindings.Pool !== 'function')) {
    throw new Error('Unexpected release binding');
  }
  const callbacks = JSON.parse(process.env.TEST_CALLBACKS);
  let checks = 0;
  const shared = {
    service,
    ready: async signal => !signal.aborted && ++checks <= 2,
    close: async () => console.log('adapter closed'),
  };
  if (service === 'api-edge-bff') {
    return {
      ...shared,
      options: {
        verify: async () => { throw new bindings.AuthError('UNAUTHENTICATED'); },
        authorizeResource: deny, workloadToken: deny, exchangeActor: deny, transport: deny,
        services: Object.fromEntries(Object.keys(callbacks).map(name => [name, {
          origin: 'https://' + name + '.invalid', audience: name,
        }])),
      },
    };
  }
  const options = denialOptions(service, callbacks[service]);
  if (service === 'reporting') {
    Object.assign(options, { bigQuery: { read: deny }, maximumBytesBilled: 1, maxSnapshotAgeMs: 1 });
  }
  return {
    ...shared, options, key: randomBytes(32),
    authenticateCaller: async (token, audience) => token === 'probe' && audience === service ? 'tester' : null,
    authorizeResource: deny, verifyDelegation: deny, verify: deny,
    ...(service === 'identity-and-tenancy' ? { authorizeBootstrap: deny } : {}),
    pool: {
      async connect() {
        return {
          getTransactionStatus: () => 'I',
          async query(sql, values) {
            if (!sql.includes('rmz_repository_roles') || values[0] !== service) return deny();
            return { rowCount: 1, rows: [{ service_id: service }] };
          },
          release() {},
        };
      },
      async end() { console.log('pool closed'); },
    },
  };
}
