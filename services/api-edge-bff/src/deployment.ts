import type { Authorizer } from '@rmz/auth-rbac';
import {
  domains, failure, guidance, isBootstrap, statusByCode,
  type Authority, type Domain, type ErrorCode,
} from '@rmz/contracts';
import { ServiceError, type GatewayCall } from '@rmz/service-runtime';
import { browserHosts, type DeploymentBrowser } from './credentials.ts';
import type { GatewayOptions } from './index.ts';

export type ServiceName = (typeof domains)[number]['name'];
export interface ServiceTarget {
  readonly service: ServiceName;
  /** Canonical private HTTPS endpoint and configured workload audience. */
  readonly origin: string;
  readonly audience: string;
}

export interface ActorExchange {
  target: ServiceTarget;
  subjectToken: string;
  authority: Authority;
  permission: string;
  operation: string;
  correlationId: string;
  operationId?: string;
}

export interface DeploymentGatewayOptions {
  verify: Authorizer;
  authorizeResource: GatewayOptions['authorizeResource'];
  services: Readonly<Record<ServiceName, Omit<ServiceTarget, 'service'>>>;
  workloadToken(target: ServiceTarget, signal: AbortSignal): Promise<string>;
  /** Return a fresh delegation for target.service, scoped to this grant and operation. */
  exchangeActor(request: ActorExchange, signal: AbortSignal): Promise<string>;
  /** Single-attempt, peer-authenticated HTTPS. Never follow redirects or retry an effect. */
  transport(request: Request): Promise<Response>;
  browser?: DeploymentBrowser | readonly DeploymentBrowser[];
  timeoutMs?: number;
}

export type PrepareDispatch = (
  call: GatewayCall, token: string | undefined, signal: AbortSignal,
) => Promise<() => Promise<unknown>>;

function routes(config: DeploymentGatewayOptions['services']) {
  const targets = new Map<string, ServiceTarget>();
  const origins = new Set<string>();
  const audiences = new Set<string>();
  if (!config || Object.keys(config).length !== domains.length) throw new TypeError('Incomplete service map');
  for (const { name } of domains) {
    const value = Object.hasOwn(config, name) && config[name];
    if (!value || typeof value.origin !== 'string' || !value.origin.startsWith('https://')
      || URL.parse(value.origin)?.origin !== value.origin || origins.has(value.origin)
      || typeof value.audience !== 'string' || !/^[!-~]{1,256}$/.test(value.audience) || audiences.has(value.audience)) {
      throw new TypeError('Invalid service endpoint or audience for ' + name);
    }
    origins.add(value.origin);
    audiences.add(value.audience);
    targets.set(name, Object.freeze({ service: name, origin: value.origin, audience: value.audience }));
  }
  return targets;
}

function checkToken(value: unknown, differentFrom?: string): asserts value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._~+/-]{1,8192}={0,2}$/.test(value)
    || value === differentFrom) throw new Error('Invalid internal credential');
}

// Transport exceptions, including exceptions shaped like public errors, are not
// authenticated service refusals. Only the canonical private wire envelope is.
async function receive(transport: DeploymentGatewayOptions['transport'], request: Request,
  correlationId: string, command: boolean) {
  let refusal: ErrorCode;
  try {
    const response = await transport(request);
    request.signal.throwIfAborted();
    if (response.redirected || response.url !== request.url
      || response.headers.get('x-correlation-id') !== correlationId
      || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel();
      throw new Error('Unverified service response');
    }
    const value: unknown = await response.json();
    request.signal.throwIfAborted();
    if (response.status === 200) return value;
    const { code, correlationId: echoed, message, retry } = failure.parse(value);
    if (echoed !== correlationId || statusByCode[code] !== response.status
      || message !== guidance[code][0] || retry !== guidance[code][1]) throw new Error('Invalid rejection');
    refusal = code;
  } catch {
    throw new ServiceError(command ? 'UNKNOWN_OUTCOME' : 'UNAVAILABLE');
  }
  // A service-side 5xx cannot establish that the command had no effect.
  if (command && statusByCode[refusal] >= 500) throw new ServiceError('UNKNOWN_OUTCOME');
  throw new ServiceError(refusal);
}

export function deployment(options: DeploymentGatewayOptions) {
  const { verify, authorizeResource, workloadToken, exchangeActor, transport, browser, timeoutMs } = options;
  if (![verify, authorizeResource, workloadToken, exchangeActor, transport].every(fn => typeof fn === 'function')) {
    throw new TypeError('Gateway security and transport providers are required');
  }
  const targets = routes(options.services);
  const hosts = browserHosts(browser);
  function bind(domain: Domain): PrepareDispatch {
    const target = targets.get(domain.name)!;
    return async (call, subjectToken, signal) => {
      const spec = domain.operations[call.operation];
      const bootstrap = isBootstrap(domain.name, call.operation, spec);
      const command = spec.method === 'POST';
      const { correlationId, operationId, operation, authority } = call;
      try {
        const workload = await workloadToken(target, signal);
        signal.throwIfAborted();
        checkToken(workload, subjectToken);
        const headers: Record<string, string> = {
          authorization: 'Bearer ' + workload,
          'content-type': 'application/json',
          'x-tenant-id': call.tenant,
          'x-campus-id': call.campus,
          'x-correlation-id': correlationId,
        };
        if (call.traceparent) headers.traceparent = call.traceparent;
        if (operationId) headers['idempotency-key'] = operationId;
        if (!bootstrap) {
          if (!authority || !subjectToken) throw new Error('Missing actor');
          const proof = await exchangeActor({
            target, subjectToken, authority: structuredClone(authority),
            permission: spec.permission, operation, correlationId, operationId,
          }, signal);
          signal.throwIfAborted();
          checkToken(proof, subjectToken);
          if (proof === workload) throw new Error('Mixed credentials');
          headers['x-rmz-delegation'] = proof;
        }
        const request = new Request(target.origin + '/internal/v1/' + operation, {
          method: 'POST', headers, body: JSON.stringify(call.input), signal,
          redirect: 'error', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
        });
        return () => receive(transport, request, correlationId, command);
      } catch {
        // No private request has started. Discard provider errors and secrets.
        throw new ServiceError('UNAVAILABLE');
      }
    };
  }
  return {
    domains, bind, verify, authorizeResource, timeoutMs,
    selectBrowser: (host: string) => hosts.get(host),
  };
}
