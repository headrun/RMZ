import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { authority, commandHeaders, guidance, id, instant } from '@rmz/contracts/core';
import type { ErrorCode } from '@rmz/contracts/core';
import { z } from 'zod';
import type { payments, pos, PaymentProvider } from '../../../../specs/integrations/commerce/contract.ts';

type Protocol = Record<string, { input: z.ZodType; output: z.ZodType }>;
type Payment = typeof payments;
type Pos = typeof pos;
export type PaymentRoute = z.infer<Payment['capabilities']['input']>;
export type PosRoute = z.infer<Pos['capabilities']['input']>;
export type Delivery = Parameters<PaymentProvider['receiveCallback']>[0];
type Context = Parameters<PaymentProvider['startCheckout']>[0];
type Scope = PaymentRoute | PosRoute;
export type Exchange<P extends Protocol> = {
  [K in keyof P]: { operation: K; input: z.infer<P[K]['input']> }
}[keyof P];
export type PaymentExchange = Exchange<Payment>;
export type PosExchange = Exchange<Pos>;
export type Authorize<P extends Protocol> = (context: Context, request: Exchange<P>) => Promise<boolean>;

// Supply a serializable transaction over the protected journal. Commit before resolving,
// roll back on throw, and fence a stale writer. Never keep the transaction open across I/O.
export interface Repository<T> {
  atomic<V>(change: (state: T) => V): Promise<V>;
}
export function journal() {
  return {
    operations: new Map<string, string>(),
    deliveries: new Map<string, string>(),
    // The durable inbox is drained by the owning service's authenticated status worker.
    inbox: new Map<string, { eventId: string; businessKey: string; occurredAt: string }>(),
  };
}
type Journal = ReturnType<typeof journal>;
const contextSchema = z.strictObject({
  authority, correlationId: id, operationId: commandHeaders.shape['idempotency-key'],
});
export const hint = z.strictObject({ accountId: id, providerRef: id, occurredAt: instant });
export type CallbackHint = z.infer<typeof hint>;
export interface Transport<P extends Protocol> {
  environment: PaymentRoute['environment'];
  // The scoped transport maps vendor wire formats. Never forward session or grant data.
  send(request: Exchange<P>, signal: AbortSignal): Promise<unknown>;
  // Authenticate exact raw bytes before parsing. Resolve a minimal order lookup hint.
  authenticate(delivery: Delivery): Promise<CallbackHint | null>;
}
export interface Settings<P extends Protocol, S extends Journal> {
  route: z.infer<P['capabilities']['input']>;
  policy: z.infer<P['capabilities']['output']>;
  now(): number;
  // Check fresh writer authority, originating grant, business ownership and the EXACT
  // server-approved payload (including pricing, funding, capture and recipient binding).
  authorize: Authorize<P>;
  repository: Repository<S>;
  transport: Transport<P>;
  timeoutMs?: number;
}
class Rejection extends Error {
  code: ErrorCode;
  constructor(code: ErrorCode) {
    super(code);
    this.code = code;
  }
}
export function requireThat(ok: unknown, code: ErrorCode = 'CONFLICT'): asserts ok {
  if (!ok) throw new Rejection(code);
}
export const same = isDeepStrictEqual;
export const unknownOutcome = { status: 'UNKNOWN', retry: 'LOOKUP' } as const;
export const key = (...fields: unknown[]) => JSON.stringify(fields);
export const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

export function reserve(state: Journal, context: Context, operation: string, input: unknown) {
  const a = context.authority;
  const index = key(a.principal, a.tenant, a.campus, a.role, a.resource, a.grantId, a.grantVersion,
    a.shiftId, operation, context.operationId);
  const fingerprint = digest(JSON.stringify(input)); // strict parsed schema order
  const prior = state.operations.get(index);
  requireThat(!prior || fingerprint === prior, 'IDEMPOTENCY_CONFLICT');
  state.operations.set(index, fingerprint);
  return !prior;
}

export function boundary<P extends Protocol, S extends Journal>(
  protocol: P, config: Settings<P, S>, domain: 'payments-and-finance' | 'food-ordering',
  simulation: boolean, locate: (state: S, ref: string) => string | undefined,
) {
  const route: Scope = protocol.capabilities.input.parse(config.route) as Scope;
  const policy = protocol.capabilities.output.parse(config.policy) as z.infer<P['capabilities']['output']>;
  const { authorize, repository, transport, now, timeoutMs = 8000 } = config;
  requireThat(transport?.environment === route.environment && simulation === (route.environment === 'SIMULATION')
    && (!simulation || ['development', 'test'].includes(process.env.NODE_ENV ?? ''))
    && typeof authorize === 'function' && typeof repository?.atomic === 'function'
    && typeof transport.send === 'function' && typeof transport.authenticate === 'function'
    && typeof now === 'function' && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60_000, 'INVALID_INPUT');
  const scope = key(domain, route.tenantId, route.campusId);
  const merchant = key(domain, route.vendor, route.environment, route.accountId);
  const resource = 'outletId' in route ? route.outletId : route.accountId;

  function operation<K extends keyof P & string>(
    name: K, run: (input: z.infer<P[K]['input']>, ctx: Context, check: () => Promise<void>) =>
      Promise<z.infer<P[K]['output']>>,
  ) {
    return async (context: Context, raw: z.infer<P[K]['input']>) => {
      let correlationId = 'invalid';
      let reserved = false;
      try {
        const parsed = contextSchema.safeParse(context);
        requireThat(parsed.success, 'UNAUTHENTICATED');
        const ctx = parsed.data;
        correlationId = ctx.correlationId;
        const a = ctx.authority;
        requireThat(a.tenant === route.tenantId && a.campus === route.campusId && a.resource === resource
          && a.role === domain && a.permissions.includes(domain + '.' + name), 'FORBIDDEN');
        const request = protocol[name].input.safeParse(raw);
        requireThat(request.success, 'INVALID_INPUT');
        const input = request.data as z.infer<P[K]['input']>;
        const binding = (input as { route?: Scope }).route ?? input;
        requireThat(same(binding, route), 'FORBIDDEN');
        const check = async () => requireThat(
          await authorize(structuredClone(ctx), structuredClone({ operation: name, input }) as Exchange<P>) === true,
          'FORBIDDEN',
        );
        await check();
        const beforeSend = async () => {
          reserved = true;
          await check();
        };
        const value = await run(input, ctx, beforeSend);
        await check();
        return { ok: true as const, value: protocol[name].output.parse(value) as z.infer<P[K]['output']> };
      } catch (error) {
        const code = error instanceof Rejection ? error.code : reserved ? 'UNKNOWN_OUTCOME' : 'UNAVAILABLE';
        const [message, retry] = guidance[code];
        return { ok: false as const, error: { code, message, retry, correlationId } };
      }
    };
  }

  async function send<K extends keyof P & string>(name: K, input: z.infer<P[K]['input']>) {
    requireThat(transport.environment === route.environment, 'FORBIDDEN');
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const raw = await Promise.race([
        transport.send(structuredClone({ operation: name, input }) as Exchange<P>, controller.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => { controller.abort(); reject(new Rejection('UNAVAILABLE')); }, timeoutMs);
        }),
      ]);
      return protocol[name].output.parse(raw) as z.infer<P[K]['output']>;
    } finally {
      clearTimeout(timer);
    }
  }

  async function receiveCallback(delivery: Delivery) {
    const event = id.safeParse(delivery?.eventId);
    if (!event.success || !(delivery.rawBody instanceof Uint8Array) || !delivery.rawBody.length
      || delivery.rawBody.length > 1_048_576 || typeof delivery.signature !== 'string' || !delivery.signature
      || delivery.signature.length > 4096 || transport.environment !== route.environment) return 'DENIED' as const;
    const snapshot = structuredClone(delivery);
    const fingerprint = digest(snapshot.rawBody);
    try {
      const parsed = hint.safeParse(await transport.authenticate(snapshot));
      if (!parsed.success || parsed.data.accountId !== route.accountId) return 'DENIED' as const;
      const { occurredAt, providerRef } = parsed.data;
      const age = now() - Date.parse(occurredAt);
      if (!Number.isFinite(age) || age < -300_000 || age > 604_800_000) return 'DENIED' as const;
      return await repository.atomic(state => {
        const businessKey = locate(state, providerRef);
        if (!businessKey) return 'DENIED' as const;
        const byId = key(merchant, 'event', event.data);
        const byBody = key(merchant, 'digest', fingerprint);
        const prior = state.deliveries.get(byId);
        if (prior && prior !== fingerprint) return 'DENIED' as const;
        if (prior || state.deliveries.has(byBody)) return 'DUPLICATE' as const;
        state.deliveries.set(byId, fingerprint);
        state.deliveries.set(byBody, fingerprint);
        state.inbox.set(byBody, { eventId: event.data, businessKey, occurredAt });
        return 'QUEUED' as const;
      });
    } catch {
      return 'RETRY' as const;
    }
  }

  return { operation, send, policy, scope, merchant, receiveCallback, route };
}
