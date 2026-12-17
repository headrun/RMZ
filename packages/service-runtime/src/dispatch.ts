import { createHmac, randomBytes } from 'node:crypto';
import {
  authority, commandHeaders, parseInput, headers, isBootstrap, statusByCode,
  type Authority, type Domain, type ErrorCode, type Operation,
} from '@rmz/contracts/core';
import { ServiceError, type Context, type GatewayCall, type Handlers, type Service } from './index.ts';

type Outcome = { ok: true; value: unknown } | { ok: false; code: ErrorCode };
interface Entry {
  digest: string;
  binding: string;
  outcome: Promise<Outcome>;
}

// The gateway resolves current authority against the writer before every call.
// Never derive an actor, privilege or resource from a command body.
function authorize(call: GatewayCall, op: Operation): Authority {
  if (call.tenant === 'identity-vault' || call.campus === 'identity-vault') throw new ServiceError('FORBIDDEN');
  if (isBootstrap(call.domain, call.operation, op)) {
    if (call.authority !== undefined) throw new ServiceError('FORBIDDEN');
    return {
      tenant: call.tenant, campus: call.campus, principal: 'bootstrap', role: 'bootstrap',
      resource: 'bootstrap', grantId: 'bootstrap', grantVersion: 0, sessionId: 'bootstrap',
      permissions: [op.permission],
    };
  }

  const parsed = authority.safeParse(call.authority);
  if (!parsed.success) throw new ServiceError('UNAUTHENTICATED');
  const actor = parsed.data;
  if (actor.tenant !== call.tenant || actor.campus !== call.campus || actor.role === 'bootstrap' ||
    op.permission === 'identity-and-tenancy.bootstrap' ||
    op.permission !== `${call.domain}.${call.operation}` || !actor.permissions.includes(op.permission)) {
    throw new ServiceError('FORBIDDEN');
  }
  return actor;
}

export function prepare<D extends Domain>(domain: D, call: GatewayCall) {
  if (!call || typeof call !== 'object') throw new ServiceError('INVALID_INPUT');
  const { operation, tenant, campus, correlationId, operationId, traceparent } = call;
  if (call.domain !== domain.name || typeof operation !== 'string' ||
    !Object.hasOwn(domain.operations, operation)) throw new ServiceError('NOT_FOUND');
  const op = domain.operations[operation];
  const command = op.method === 'POST';
  const requestHeaders = {
    'x-tenant-id': tenant, 'x-campus-id': campus, 'x-correlation-id': correlationId,
    'idempotency-key': operationId,
  };
  if (!(command ? commandHeaders : headers).safeParse(requestHeaders).success) {
    throw new ServiceError('INVALID_INPUT');
  }
  const actor = authorize(call, op);
  const parsed = parseInput<D['operations'][string]['input']>(op.input, call.input);
  if (!parsed.success) throw new ServiceError('INVALID_INPUT');
  const context: Context = {
    domain: domain.name, operation, tenant, campus, correlationId, authority: actor,
    ...(traceparent !== undefined ? { traceparent } : {}),
    ...(command ? { operationId } : {}),
  };
  return { operation, op, command, context, input: parsed.data };
}

export const singleUse = new Set([
  'identity-and-tenancy.verifySignIn', 'identity-and-tenancy.issueLoginCode',
  'identity-and-tenancy.issueVisitorHandoff', 'access-and-safety.issueCampusCredential',
]);

// Only the original caller may receive a credential or session response. Even
// a concurrent duplicate must reconcile rather than reuse a one-time proof.
function forReplay(domain: string, operation: string, pending: Promise<Outcome>): Promise<Outcome> {
  if (singleUse.has(domain + '.' + operation)) {
    return pending.then((outcome) => outcome.ok ? { ok: false, code: 'UNKNOWN_OUTCOME' } : outcome);
  }
  return pending;
}

// Object member order is immaterial on the wire. Keep arrays in caller order.
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, node: unknown) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
    const record = node as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
  });
}

async function invoke(op: Operation, run: () => unknown): Promise<Outcome> {
  const uncertain = op.method === 'POST' ? 'UNKNOWN_OUTCOME' : 'INTERNAL';
  try {
    const output = op.output.strict().safeParse(await run());
    if (!output.success) return { ok: false, code: uncertain };
    return { ok: true, value: output.data };
  } catch (error) {
    // Never cache an exception, its metadata or a schema validation message.
    const code = error instanceof ServiceError && typeof error.code === 'string' && Object.hasOwn(statusByCode, error.code)
      ? error.code : uncertain;
    return { ok: false, code };
  }
}

/**
 * Local, single-instance dispatch. The command journal cannot survive a restart
 * or coordinate replicas. Durable services must commit their own business-key
 * guard, outcome and outbox with the effect in one scoped transaction.
 */
export function defineService<D extends Domain>(domain: D, handlers: Partial<Handlers<D>>): Service {
  const journal = new Map<string, Entry>();
  const secret = randomBytes(32);
  // Avoid storing proof material or an offline-verifiable digest of short codes.
  const digest = (data: unknown) => createHmac('sha256', secret).update(canonical(data)).digest('hex');

  return {
    async dispatch(call) {
      const { operation, op, command, context, input } = prepare(domain, call);
      const { tenant, campus, operationId, authority: actor } = context;
      const handler = handlers[operation];
      if (!Object.hasOwn(handlers, operation) || typeof handler !== 'function') {
        throw new ServiceError('UNAVAILABLE');
      }
      const run = () => invoke(op, () => handler(input, context));
      let outcome: Outcome;
      if (!command) {
        outcome = await run();
      } else {
        // Match db-core's primary key. New traces and renewed sessions do not
        // create another effect. A duty change requires a scoped status lookup.
        const { principal, grantId, grantVersion, role, resource, shiftId, sessionId } = actor;
        const key = digest([domain.name, operation, tenant, campus, principal, grantId, role, resource, operationId]);
        const binding = digest([sessionId, grantVersion, shiftId]);
        const request = digest([key, op.path, input]);
        const entry = journal.get(key);
        if (entry) {
          if (entry.binding !== binding) throw new ServiceError('FORBIDDEN');
          if (entry.digest !== request) throw new ServiceError('IDEMPOTENCY_CONFLICT');
          outcome = await entry.outcome;
        } else {
          // Install the promise before invoking even a synchronous handler.
          // Retain uncertain outcomes so a retry cannot repeat the effect.
          const pending = Promise.resolve().then(run);
          journal.set(key, { digest: request, binding, outcome: forReplay(domain.name, operation, pending) });
          outcome = await pending;
        }
      }
      if (!outcome.ok) throw new ServiceError(outcome.code);
      return structuredClone(outcome.value);
    },
  };
}
