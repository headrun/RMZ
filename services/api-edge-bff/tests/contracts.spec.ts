import { isTemporaryCredential } from "@rmz/contracts/core";
import { randomUUID } from 'node:crypto';
import { domains, isBootstrap, operations, type Domain } from '@rmz/contracts';
import type { GatewayCall } from '@rmz/service-runtime';
import { expect, it } from 'vitest';
import { buildDeploymentGateway, buildGateway } from '../src/index.ts';
import { privateServers, providers } from './providers.ts';

const tenant = 'tenant-a';
const campus = 'campus-a';
const context = { 'x-tenant-id': tenant, 'x-campus-id': campus, 'x-correlation-id': 'trace-a' };
const traceparent = '00-a7f605ae3ff3432f8a90b67593ee9312-6a773ec8162b08f1-01';

// Contract transport, not proof of a domain effect or a partner interaction.
it.each(['direct', 'private'])('routes every example through its %s owner with only two bootstrap exceptions', async mode => {
  const contracts: readonly Domain[] = domains;
  const calls: GatewayCall[] = [];
  const decisions: string[] = [];
  const dispatch = Object.fromEntries(contracts.map(domain => [domain.name, async (call: GatewayCall) => {
    expect(call.domain).toBe(domain.name);
    calls.push(call);
    return domain.operations[call.operation].example.output;
  }]));
  const services = mode === 'private' ? privateServers(domains, call => dispatch[call.domain](call)) : undefined;
  const options = providers();
  options.authorizeResource.mockImplementation(async call => {
    decisions.push(call.operation);
    return true;
  });
  if (services) options.transport.mockImplementation(services.transport);
  const app = services ? buildDeploymentGateway(options) : buildGateway({ ...options, domains, dispatch });
  const publicPaths: string[] = [];
  try {
    for (const domain of contracts) {
      for (const [key, op] of Object.entries(domain.operations)) {
        const bootstrap = isBootstrap(domain.name, key, op);
        if (bootstrap) publicPaths.push(op.path);
        const fields = { ...op.example.input as Record<string, unknown> };
        const path = op.path.replace(/\{(\w+)\}/g, (_, name: string) => {
          const value = fields[name];
          delete fields[name];
          return encodeURIComponent(String(value));
        });
        const params = new URLSearchParams(Object.entries(fields).map(([k, v]) => [k, String(v)]));
        const command = op.method === 'POST';
        const operationId = randomUUID();
        const request = {
          method: op.method,
          url: !command && params.size ? path + '?' + params.toString() : path,
          headers: {
            ...context, traceparent,
            ...(command ? { 'content-type': 'application/json', 'idempotency-key': operationId } : {}),
          },
          ...(command ? { payload: JSON.stringify(fields) } : {}),
        };
        if (!bootstrap) {
          const denied = await app.inject(request);
          expect(denied.statusCode, key).toBe(401);
        }
        const reply = await app.inject(bootstrap ? request : {
          ...request, headers: { ...request.headers, authorization: 'Bearer test-access' },
        });
        expect(reply.statusCode, key).toBe(200);
        expect(reply.json(), key).toEqual(op.example.output);
        expect(reply.headers['x-correlation-id']).toBe('trace-a');
        expect(reply.headers['cache-control']).toBe('private, no-store');
        expect(reply.headers['set-cookie']).toBeUndefined();
        expect(reply.headers['x-internal']).toBeUndefined();
        if (services) {
          const req = options.transport.mock.lastCall![0];
          const target = { service: domain.name, audience: 'internal-' + domain.name,
            origin: 'https://' + domain.name + '.private.invalid' };
          expect(req.url).toBe(target.origin + '/internal/v1/' + key);
          expect(req).toMatchObject({ method: 'POST', cache: 'no-store', credentials: 'omit', redirect: 'error' });
          expect(JSON.stringify(Object.fromEntries(req.headers))).not.toContain('test-access');
          expect(req.headers.has('x-rmz-delegation')).toBe(!bootstrap);
          expect(options.workloadToken.mock.lastCall![0]).toEqual(target);
          if (!bootstrap) expect(options.exchangeActor.mock.lastCall![0]).toMatchObject({
            target, subjectToken: 'test-access', permission: op.permission, operation: key,
            correlationId: 'trace-a', operationId: command ? operationId : undefined,
          });
        }
        if (command || isTemporaryCredential(key)) expect(reply.headers.etag).toBeUndefined();
        else expect(reply.headers.etag).toMatch(/^"[\w-]{43}"$/);
        const call = calls.at(-1);
        expect(call).toMatchObject({
          tenant, campus, traceparent, operation: key, domain: domain.name, input: op.example.input,
          correlationId: 'trace-a',
        });
        expect(call?.operationId).toBe(command ? operationId : undefined);
        if (bootstrap) expect(call?.authority).toBeUndefined();
        else expect(call?.authority?.permissions).toEqual([op.permission]);
      }
    }
    expect(publicPaths.sort()).toEqual(['/api/v1/auth/otp/request', '/api/v1/auth/verify']);
    expect(calls).toHaveLength(Object.keys(operations).length);
    expect(decisions).toEqual(calls.filter(call => call.authority).map(call => call.operation));
    if (services) {
      expect(options.transport).toHaveBeenCalledTimes(calls.length);
      expect(options.exchangeActor).toHaveBeenCalledTimes(calls.length - 2);
    }
  } finally {
    await app.close();
    await services?.close();
  }
});
