import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { failure, guidance, id, operations, statusByCode, type ErrorCode, type OperationName } from '@rmz/contracts';
import { ServiceError } from '@rmz/service-runtime';
import { type ServiceName, type createServiceApp } from '../../../packages/platform-runtime/src/index.ts';
import { buildDeploymentGateway } from '../../../services/api-edge-bff/src/index.ts';
import { afterCommerce, afterCommerceRead, beforeCommerce, type commerceOptions } from '../options/commerce.ts';
import { beforeReport } from '../options/community.ts';
import { campus, projectEmployeeSession, tenant } from './grants.ts';
import { memberReader } from './member.ts';
import type { CampusOptions, CampusRequest, CampusResponse, CampusSession } from './types.ts';
import type { Security } from './authorization.ts';

type PrivateServer = Awaited<ReturnType<typeof createServiceApp>>;
const responseHeaders = (correlationId: string) => ({
  'content-type': 'application/json; charset=utf-8', 'x-correlation-id': correlationId, 'cache-control': 'private, no-store',
});

function refuse(code: ErrorCode, correlationId: string): CampusResponse {
  const [message, retry] = guidance[code];
  return {
    status: statusByCode[code], headers: responseHeaders(correlationId),
    body: JSON.stringify(failure.parse({ code, message, retry, correlationId })),
  };
}

function wireResponse(url: string, { body, status, headers }: CampusResponse) {
  return Object.defineProperty(new Response(body, { status, headers }), 'url', { value: url });
}

export function connectGateway(security: Security, apps: Map<ServiceName, PrivateServer>,
  commerce: ReturnType<typeof commerceOptions> & Pick<CampusOptions, 'reporting'>) {
  const gateway = buildDeploymentGateway({
    ...security.gateway,
    async transport(request) {
      // A closed in-process peer map. There is no external fetch or URL selected by user input.
      const frame = security.requests.getStore();
      const call = frame?.call;
      if (!frame || !call || !frame.proof || !frame.workload ||
        request.headers.get('x-rmz-delegation') !== frame.proof ||
        request.headers.get('authorization') !== 'Bearer ' + frame.workload) throw new Error('Missing pilot proof');
      const service = call.domain as ServiceName;
      const operation = call.operation as OperationName;
      const pathname = '/internal/v1/' + operation;
      const target = apps.get(service);
      if (!target || request.url !== security.gateway.services[service].origin + pathname) {
        throw new Error('Invalid pilot target');
      }
      const payload = await request.text();
      const proof = frame.proof;
      frame.proof = undefined;
      request.signal.throwIfAborted();
      const { authority: actor, correlationId, operationId } = call;

      // S01 verifies the primary employment on every hop. Only this read
      // projects the additional resources attached to that employment. All
      // consent, privacy and administrator operations continue to S01.
      if (operation === 'getIdentitySession' && frame.session.portal === 'customer') {
        const peer = security.adapters(service);
        const signal = request.signal;
        const caller = await peer.authenticateCaller(frame.workload, service, signal);
        const input = operations.getIdentitySession.input.parse(JSON.parse(payload));
        const verified = await peer.verifyDelegation(proof, { tenant, campus, signal,
          permission: operations.getIdentitySession.permission });
        if (!caller || !isDeepStrictEqual(verified, actor) ||
          !await peer.authorizeResource({ ...call, input, caller }, verified, signal)) {
          return wireResponse(request.url, refuse('FORBIDDEN', correlationId));
        }
        const session = projectEmployeeSession(frame.session, verified, input.cursor, input.limit, frame.rows);
        if (!session) return wireResponse(request.url, refuse('INVALID_INPUT', correlationId));
        return wireResponse(request.url, { status: 200, headers: responseHeaders(correlationId), body: JSON.stringify(session) });
      }
      return security.serialize(service, request.signal, async () => {
        const permission = operations[operation].permission;
        if (!await security.prepareParking(actor, request.signal) || !await security.verify(actor, permission, request.signal)) {
          return wireResponse(request.url, refuse('FORBIDDEN', correlationId));
        }
        await security.prepareReception(actor, operation);
        try {
          await beforeReport(commerce, actor, operation, call.input);
        } catch (error) {
          if (error instanceof ServiceError) return wireResponse(request.url, refuse(error.code, correlationId));
          throw error;
        }
        await beforeCommerce(commerce, actor, operation, call.input);
        request.signal.throwIfAborted();
        const result = await target.inject({
          method: 'POST', url: pathname, headers: Object.fromEntries(request.headers.entries()), payload,
        });
        request.signal.throwIfAborted();
        if (result.statusCode === 200 && operationId) {
          const output = operations[operation].output.strict().parse(result.json());
          await afterCommerce(commerce, actor, operation, output, operationId, call.input);
        } else if (result.statusCode === 200 && operation === 'getPaymentIntent') {
          const intent = operations.getPaymentIntent.output.strict().parse(result.json());
          await afterCommerceRead(commerce, actor, operation, intent);
        }
        return wireResponse(request.url, {
          status: result.statusCode, body: result.body,
          headers: {
            'x-correlation-id': String(result.headers['x-correlation-id']),
            'content-type': String(result.headers['content-type']),
          },
        });
      });
    },
  });
  async function request(session: CampusSession, input: CampusRequest): Promise<CampusResponse> {
    const { method, path, headers, body } = input;
    const correlationId = id.safeParse(headers['x-correlation-id']).data ?? randomUUID();
    if (!path.startsWith('/api/v1/') || (method !== 'GET' && method !== 'POST') ||
      method === 'GET' && !!body || headers.authorization !== undefined ||
      headers['x-rmz-delegation'] !== undefined) return refuse('INVALID_INPUT', correlationId);
    if (headers['x-rmz-session-id'] !== session.sessionId) return refuse('UNAUTHENTICATED', correlationId);
    if (headers['x-tenant-id'] !== tenant || headers['x-campus-id'] !== campus) return refuse('FORBIDDEN', correlationId);
    const grantId = headers['x-rmz-grant-id'];
    if (!grantId) return refuse('FORBIDDEN', correlationId);
    const deadline = AbortSignal.timeout(15_000);
    const signal = input.signal ? AbortSignal.any([deadline, input.signal]) : deadline;
    let submitted = false;
    try {
      const { rows, visit, outstanding, owners } = await security.select(session, signal, grantId);
      if (!rows.length) return refuse('UNAUTHENTICATED', correlationId);
      const grant = rows.find(row => row.authority.grantId === grantId);
      if (!grant) return refuse('FORBIDDEN', correlationId);
      const internal: Record<string, string> = {
        'x-tenant-id': tenant, 'x-campus-id': campus,
        'x-correlation-id': correlationId, authorization: 'Bearer ' + security.issue(grant),
      };
      for (const name of ['idempotency-key', 'if-none-match', 'content-type', 'traceparent']) {
        if (headers[name] !== undefined) internal[name] = headers[name];
      }
      signal.throwIfAborted();
      const remaining = outstanding?.find(row => row.grants.includes(grant))?.proof;
      return await security.requests.run({ grant, rows, session, visit, remaining, signal, owners }, async () => {
        submitted = true;
        const reply = await gateway.inject({ method, url: path, headers: internal, payload: body });
        signal.throwIfAborted();
        return {
          status: reply.statusCode,
          headers: { ...responseHeaders(correlationId), ...(reply.headers.etag && { etag: String(reply.headers.etag) }) },
          body: reply.body,
        };
      });
    } catch {
      return refuse(method === 'POST' && submitted ? 'UNKNOWN_OUTCOME' : 'UNAVAILABLE', correlationId);
    }
  }
  security.context.readForMember = memberReader(security, request);
  return { gateway, request };
}
