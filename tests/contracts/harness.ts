import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { domains, failure, operations, type Authority, type Domain } from '@rmz/contracts';
import { createApiClient, type ApiTransport } from '../../packages/api-clients/src/index.ts';
import { createAuthorizer, createTokenIssuer, type GrantRecord } from '../../packages/auth-rbac/src/index.ts';
import {
  buildServiceServer, defineService, ServiceError, type Context, type GatewayCall,
} from '../../packages/service-runtime/src/index.ts';
import { buildGateway } from '../../services/api-edge-bff/src/index.ts';

const scope = { tenant: 'tenant-a', campus: 'campus-a' };
const time = Date.parse('2026-12-16T10:00:00Z');
export const traceparent = '00-3b028714401ebf562dce3597b43cf41b-0123456789abcdef-01';

// Synthetic broad permission set only for exercising wire shapes. The writer and
// example handlers stand in for business state. Nothing listens on a socket.
export function harness() {
  const actor: Authority = {
    ...scope, principal: 'actor-a', role: 'reception', shiftId: 'shift-a', resource: 'desk-a',
    grantId: 'grant-a', sessionId: 'session-a', grantVersion: 3,
    permissions: Object.values(operations).map(op => op.permission).filter(p => !p.endsWith('.bootstrap')),
  };
  const record: GrantRecord = {
    authority: actor, level: 3, grantActive: true, sessionActive: true, mfaVerified: true,
    grantStartsAtMs: time - 60_000, sessionExpiresAtMs: time + 300_000, grantEndsAtMs: time + 600_000,
  };
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const window = { kid: 'v1', notBeforeMs: time, signUntilMs: time + 600_000, verifyUntilMs: time + 900_000 };
  const reads = { edge: 0, service: 0 };
  function credentials(audience: string, layer: keyof typeof reads) {
    const realm = { issuer: 'synthetic-identity', audience, now: () => time };
    const issue = createTokenIssuer({ ...realm, key: { ...window, privateKey } });
    const verify = createAuthorizer({
      ...realm, keys: [{ ...window, publicKey }],
      writer: async () => { reads[layer]++; return record; },
    });
    return { issue, verify };
  }
  const edge = credentials('edge', 'edge');
  const token = edge.issue(record);
  const effects: { input: unknown; context: Context }[] = [];
  const statuses: number[] = [];
  const policy = { allowResource: true, delegate: true, wrongAudience: false, invalidOutput: false };
  const services = new Map<string, ReturnType<typeof buildServiceServer>>();
  const dispatch: Record<string, (call: GatewayCall) => Promise<unknown>> = {};
  const owners: readonly Domain[] = domains;
  for (const domain of owners) {
    const delegated = credentials(domain.name, 'service');
    const handlers = Object.fromEntries(Object.entries(domain.operations).map(([name, op]) => [
      name, (input: unknown, context: Context) => {
        effects.push({ input, context });
        return policy.invalidOutput ? { invalid: true } : op.example.output;
      },
    ]));
    const server = buildServiceServer({
      domain, service: defineService(domain, handlers), ready: async () => true,
      authenticateCaller: async (credential, audience) =>
        credential === 'gateway-' + domain.name && audience === domain.name ? 'edge' : null,
      authorize: async ({ caller, tenant, campus, permission, delegation, operation }, signal) => {
        if (caller !== 'edge') return null;
        if (domain.name === 'identity-and-tenancy' && ['requestOtp', 'verifySignIn'].includes(operation)) {
          return delegation ? null : 'bootstrap';
        }
        if (!delegation) return null;
        return delegated.verify(delegation, { tenant, campus, permission, signal }).catch(() => null);
      },
    });
    services.set(domain.name, server);
    dispatch[domain.name] = async call => {
      const proof = call.authority && policy.delegate
        ? (policy.wrongAudience ? edge : delegated).issue({ ...record, authority: call.authority }) : undefined;
      const reply = await server.inject({
        method: 'POST', url: '/internal/v1/' + call.operation,
        headers: {
          authorization: 'Bearer gateway-' + domain.name, 'content-type': 'application/json',
          'x-tenant-id': call.tenant, 'x-campus-id': call.campus, 'x-correlation-id': call.correlationId,
          ...(proof && { 'x-rmz-delegation': proof }), ...(call.traceparent && { traceparent: call.traceparent }),
          ...(call.operationId && { 'idempotency-key': call.operationId }),
        },
        payload: JSON.stringify(call.input),
      });
      if (reply.headers['x-correlation-id'] !== call.correlationId) throw new ServiceError('INTERNAL');
      if (reply.statusCode !== 200) throw new ServiceError(failure.parse(reply.json()).code);
      return reply.json();
    };
  }
  const gateway = buildGateway({
    domains, dispatch, verify: edge.verify,
    authorizeResource: async call => policy.allowResource && call.authority.resource === 'desk-a',
  });
  function client(binding: Authority | 'bootstrap' = actor, credential = token) {
    const transport: ApiTransport = async request => {
      const reply = await gateway.inject({
        method: request.method, url: request.path, payload: request.body,
        headers: { ...request.headers, ...(!request.bootstrap && { authorization: 'Bearer ' + credential }) },
      });
      statuses.push(reply.statusCode);
      return {
        status: reply.statusCode,
        headers: { 'x-correlation-id': String(reply.headers['x-correlation-id']), etag: reply.headers.etag },
        ...(reply.body && { body: reply.json() }),
      };
    };
    return createApiClient({
      transport, correlationId: randomUUID, traceparent: () => traceparent,
      ...(binding === 'bootstrap' ? { bootstrap: scope } : { authority: binding }),
    });
  }
  async function close() {
    await gateway.close();
    await Promise.all(Array.from(services.values(), server => server.close()));
  }
  return { actor, token, client, record, policy, reads, gateway, services, effects, statuses, close };
}
