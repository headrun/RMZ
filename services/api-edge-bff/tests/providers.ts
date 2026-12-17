import { domains, type Domain } from '@rmz/contracts';
import { buildServiceServer, type Service, type ServiceServerOptions } from '@rmz/service-runtime';
import { vi } from 'vitest';
import type { DeploymentGatewayOptions as Options } from '../src/index.ts';

const services = Object.fromEntries(domains.map(({ name }) => [name, {
  origin: 'https://' + name + '.private.invalid', audience: 'internal-' + name,
}])) as Options['services'];

export function providers() {
  const verify = vi.fn<Options['verify']>(async (_token, { permission }) => ({
    tenant: 'tenant-a', campus: 'campus-a', principal: 'employee-a', sessionId: 'session-a',
    role: 'employee', resource: 'test-resource', grantId: 'grant-a', grantVersion: 7, permissions: [permission],
  }));
  const authorizeResource = vi.fn<Options['authorizeResource']>(async () => true);
  const workloadToken = vi.fn<Options['workloadToken']>(async target => 'workload-' + target.audience);
  const exchangeActor = vi.fn<Options['exchangeActor']>(async ({ target, operation }) =>
    'delegated-' + target.audience + '-' + operation);
  const transport = vi.fn<Options['transport']>();
  return { verify, authorizeResource, services, workloadToken, exchangeActor, transport };
}

export function response(request: Request, body: unknown, status = 200) {
  const response = Response.json(body, { status, headers: {
    'x-correlation-id': request.headers.get('x-correlation-id')!,
    'set-cookie': 'untrusted=discard', 'x-internal': 'discard',
  } });
  // An injected Fastify response has no network URL. Bind it to the selected synthetic peer.
  return Object.defineProperty(response, 'url', { value: request.url });
}

export function privateServers(
  routes: readonly Domain[], dispatch: Service['dispatch'], authorize?: ServiceServerOptions['authorize'],
) {
  const apps = new Map(routes.map(domain => {
    const audience = 'internal-' + domain.name;
    const app = buildServiceServer({
      domain, service: { dispatch }, ready: async () => true,
      authenticateCaller: async (token, name) => name === domain.name && token === 'workload-' + audience ? 'edge' : null,
      authorize: authorize ?? (async ({ delegation, operation, permission, caller }) => {
        if (caller !== 'edge') return null;
        if (permission === 'identity-and-tenancy.bootstrap' && !delegation) return 'bootstrap';
        if (delegation !== 'delegated-' + audience + '-' + operation) return null;
        return {
          tenant: 'tenant-a', campus: 'campus-a', principal: 'employee-a', sessionId: 'session-a',
          role: 'employee', resource: 'test-resource', grantId: 'grant-a', grantVersion: 7, permissions: [permission],
        };
      }),
    });
    return ['https://' + domain.name + '.private.invalid', app] as const;
  }));
  return {
    async transport(request: Request) {
      const url = new URL(request.url);
      const server = apps.get(url.origin)!;
      const reply = await server.inject({
        method: 'POST', url: url.pathname, payload: await request.text(), headers: Object.fromEntries(request.headers),
      });
      const result = response(request, reply.json(), reply.statusCode);
      result.headers.set('x-correlation-id', String(reply.headers['x-correlation-id']));
      return result;
    },
    async close() { await Promise.all([...apps.values()].map(app => app.close())); },
  };
}
