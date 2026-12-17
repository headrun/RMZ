import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { authority, commandHeaders, guidance, id, failure as failureSchema, type Authority, type ErrorCode } from '@rmz/contracts/core';
import { binding, protocols, type Ports, type Provider } from '../../../../specs/integrations/campus/contract.ts';

export type Binding = z.output<typeof binding>;
export type Installation = { provider: Provider; binding: Binding };
export type Campus = { [P in Provider]: Ports<P> };
type Shapes = typeof protocols;
type Keys<P extends Provider> = keyof Shapes[P] & string;
type Body<T> = T extends { input: infer I extends z.ZodType } ? z.output<I> : never;
export type Value<P extends Provider, K extends Keys<P>> =
  Shapes[P][K] extends { output: infer O extends z.ZodType } ? z.output<O> : never;
type Message<P extends Provider> = {
  [K in Keys<P>]: { action: `${P}.${K}`; input: Body<Shapes[P][K]> }
}[Keys<P>];

// No principal, grant, role, session or operator credentials leave the service.
export type Packet = { binding: Binding; correlationId: string; operationId?: string } &
  { [P in Provider]: Message<P> }[Provider];
export type Authorize = (actor: Authority, request: Packet, response?: unknown) => boolean | Promise<boolean>;
export type LiveOptions = {
  bindings: Installation[];
  // Must check the current writer, permission, resource ownership and (for maps)
  // every returned edge against the approved site graph, before and after I/O.
  authorize: Authorize;
  // Verify original bytes/channel evidence at trusted ingress, including the exact parsed packet.
  verifyCallback: (request: Packet) => boolean | Promise<boolean>;
  // Authenticate upstream and return {binding, action, correlationId, output} or a
  // definitive normalised error in place of output. Throw on transport uncertainty.
  transport: (request: Packet, signal: AbortSignal) => Promise<unknown>;
  timeoutMs: number;
};

export class Rejection extends Error {
  constructor(readonly code: ErrorCode) { super(code); }
}
export function requireThat(condition: unknown, code: ErrorCode = 'CONFLICT'): asserts condition {
  if (!condition) throw new Rejection(code);
}
export function routeKey(target: Binding) {
  return JSON.stringify([target.environment, target.accountId, target.interfaceVersion, target.tenantId, target.campusId]);
}
export function digest(input: unknown) {
  return createHash('sha256').update(JSON.stringify(input, (_, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value,
  )).digest('hex');
}

const base = z.strictObject({ authority, binding, correlationId: id });
const mutation = base.extend({ operationId: commandHeaders.shape['idempotency-key'] });
const reference = z.strictObject({ binding, action: id, correlationId: id });
const reply = z.union([
  reference.extend({ output: z.unknown() }),
  reference.extend({ error: failureSchema }),
]);
const shiftRoles = new Set(['guard', 'valet', 'parking', 'reception', 'supervisor']);
type Schema = { direction: string; input: z.ZodType; output: z.ZodType };
type Dispatch = (packet: Packet, actor: Authority) => unknown;
type Result = { ok: true; value: unknown } | { ok: false; error: z.output<typeof failureSchema> };

function failure(code: ErrorCode, correlationId: string): Result {
  const [message, retry] = guidance[code];
  return { ok: false, error: { code, message, retry, correlationId } };
}

function checkRoute(request: Extract<Packet, { action: 'maps.route' }>['input'], response: unknown) {
  const result = protocols.maps.route.output.parse(response);
  if (result.state === 'NO_ROUTE') return;
  const { legs } = result;
  requireThat(legs[0].from.locationId === request.fromLocationId &&
    legs.at(-1)?.to.locationId === request.toLocationId &&
    legs.every((leg, i) => i === 0 || isDeepStrictEqual(legs[i - 1].to, leg.from)), 'UNAVAILABLE');
}

// Per-process coalescing only. The authenticated provider must also persist operation
// IDs and outcomes atomically and enforce business-key uniqueness across replicas.
export function connect(options: Pick<LiveOptions, 'authorize' | 'bindings' | 'verifyCallback'>,
  simulation: boolean, dispatch: Dispatch): Campus {
  const routes = new Set<string>();
  for (const { provider, binding: target } of options.bindings) {
    const key = provider + routeKey(binding.parse(target));
    requireThat((target.environment === 'SIMULATION') === simulation && !routes.has(key), 'INVALID_INPUT');
    routes.add(key);
  }
  const journal = new Map<string, { fingerprint: string; result: Promise<unknown> }>();

  function method(provider: Provider, name: string, schema: Schema) {
    const command = schema.direction === 'command';
    const callback = schema.direction === 'callback';
    return async (raw: unknown, input: unknown): Promise<Result> => {
      const context = (command ? mutation : base).safeParse(raw);
      const correlation = context.data?.correlationId ?? 'invalid-context';
      const body = schema.input.safeParse(input);
      if (!context.success || !body.success) return failure('INVALID_INPUT', correlation);
      const { binding: target, authority: actor } = context.data;
      const route = provider + routeKey(target);
      const packet = { action: provider + '.' + name, input: body.data, binding: target,
        correlationId: correlation, ...('operationId' in context.data ? { operationId: context.data.operationId } : {}),
      } as Packet;
      let dispatched = false;
      try {
        requireThat(routes.has(route) && actor.campus === target.campusId && actor.tenant === target.tenantId &&
          actor.permissions.length && actor.role !== 'bootstrap' && (!shiftRoles.has(actor.role) || actor.shiftId),
        'FORBIDDEN');
        if ('operationId' in packet.input) {
          requireThat(commandHeaders.shape['idempotency-key'].safeParse(packet.input.operationId).success, 'INVALID_INPUT');
        }
        if (packet.action === 'parking.release' && packet.input.approval.type === 'PENDING_EXCEPTION') {
          requireThat(actor.role === 'parking', 'FORBIDDEN');
        }
        if (packet.action === 'parking.custody' && packet.input.action.type !== 'REQUEST_RETURN') {
          requireThat(actor.role === 'valet', 'FORBIDDEN');
        }
        if (callback) {
          const event = packet.input as Binding;
          requireThat(routeKey(event) === routeKey(target) &&
            await options.verifyCallback(structuredClone(packet)) === true, 'FORBIDDEN');
        }
        const authorised = async (output?: unknown) =>
          await options.authorize(structuredClone(actor), structuredClone(packet), structuredClone(output)) === true;
        requireThat(await authorised(), 'FORBIDDEN');
        const send = async () => {
          try {
            return schema.output.parse(await dispatch(structuredClone(packet), structuredClone(actor)));
          } catch (error) {
            // Keep untrusted bodies, secrets and exception messages out of the journal.
            if (error instanceof Rejection) throw error;
            throw new Rejection(command ? 'UNKNOWN_OUTCOME' : 'UNAVAILABLE');
          }
        };
        dispatched = true;
        let result: unknown;
        if (command) {
          const key = JSON.stringify([route, packet.operationId]);
          const fingerprint = digest([actor.principal, actor.grantId, actor.grantVersion, actor.role, actor.resource,
            actor.shiftId, packet.action, packet.input]);
          let entry = journal.get(key);
          if (!entry) {
            entry = { fingerprint, result: Promise.resolve().then(send) };
            journal.set(key, entry);
          }
          requireThat(entry.fingerprint === fingerprint, 'IDEMPOTENCY_CONFLICT');
          result = await entry.result;
        } else result = await send();
        const parsed = structuredClone(result);
        if (packet.action === 'maps.route') checkRoute(packet.input, parsed);
        // Reject responses for a different operation, vehicle, event, session or map.
        for (const field of ['credentialId', 'sessionId', 'reservationId', 'slotId', 'invoiceId', 'providerSessionId',
          'attemptId', 'obligationId', 'eventId', 'mapVersion', 'bayId']) {
          if (Object.hasOwn(packet.input, field) && parsed && typeof parsed === 'object' && Object.hasOwn(parsed, field)
            && Reflect.get(parsed, field) !== Reflect.get(packet.input, field)) throw new Error('Mismatched response');
        }
        requireThat(await authorised(parsed), 'FORBIDDEN');
        return { ok: true, value: parsed };
      } catch (error) {
        const code = error instanceof Rejection ? error.code : dispatched && command ? 'UNKNOWN_OUTCOME' : 'UNAVAILABLE';
        return failure(code, correlation);
      }
    };
  }

  // The map is built exclusively from the same runtime schemas that define Ports.
  return Object.fromEntries(Object.entries(protocols).map(([provider, methods]) => [
    provider, Object.fromEntries(Object.entries(methods).map(([name, schema]) =>
      [name, method(provider as Provider, name, schema)])),
  ])) as Campus;
}

export function createCampusAdapter(options: LiveOptions): Campus {
  requireThat(typeof options.transport === 'function' && typeof options.authorize === 'function' &&
    typeof options.verifyCallback === 'function' && Number.isSafeInteger(options.timeoutMs) &&
    options.timeoutMs > 0 && options.timeoutMs <= 2_147_483_647, 'INVALID_INPUT');
  const { transport, timeoutMs } = options;
  return connect(options, false, async packet => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('Timeout')); }, timeoutMs);
      });
      const response = reply.parse(await Promise.race([transport(structuredClone(packet), controller.signal), timeout]));
      if (!isDeepStrictEqual(response.binding, packet.binding) || response.action !== packet.action ||
        response.correlationId !== packet.correlationId) throw new Error('Invalid provider reply');
      if ('error' in response) {
        if (response.error.correlationId !== packet.correlationId) throw new Error('Unbound provider error');
        throw new Rejection(response.error.code);
      }
      return response.output;
    } finally {
      clearTimeout(timer);
    }
  });
}
