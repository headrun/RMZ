import { createHash, randomUUID } from 'node:crypto';
import {
  domains, envelope, id, revision, version,
  type Authority, type Domain, type OperationName, operations,
} from '@rmz/contracts';

type Registered = (typeof domains)[number];
export type ServiceName = Registered['name'];
type EmittedBy<D extends Registered> = {
  [K in keyof D['emits']]: D['emits'][K] extends { parse(value: unknown): infer T }
    ? { type: K; data: T } : never
}[keyof D['emits']];
type Pair = { [D in Registered as D['name']]: EmittedBy<D> }[ServiceName];
export type Event = Omit<ReturnType<typeof envelope.parse>, 'data' | 'type'> & Pair;
export type Publication = Pair & { subject: string; entityVersion: number; businessKey: string };
export type CommandName = {
  [K in OperationName]: (typeof operations)[K]['method'] extends 'POST' ? K : never;
}[OperationName];
export interface Receipt { resultId: string; state: string; version: number }

export class EventStoreError extends Error {
  constructor(readonly code: 'INVALID_INPUT' | 'FORBIDDEN' | 'IDEMPOTENCY_CONFLICT' |
    'EVENT_CONFLICT' | 'INBOX_RECONCILIATION' | 'STALE_LEASE' | 'VERSION_CONFLICT' | 'SEQUENCE_GAP') {
    super(code);
  }
}
export function requireAccess(allowed: unknown): asserts allowed {
  if (allowed !== true) throw new EventStoreError('FORBIDDEN');
}
export function ensure(valid: unknown): asserts valid {
  if (!valid) throw new EventStoreError('INVALID_INPUT');
}

const registry: readonly Domain[] = domains;
export function service(name: ServiceName): Domain {
  const result = registry.find(domain => domain.name === name);
  ensure(result);
  return result;
}

export function canonical(data: unknown) {
  return JSON.stringify(data, (_key, item: unknown) =>
    !item || typeof item !== 'object' || Array.isArray(item) ? item :
      Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
}

export function payloadDigest(event: Event) {
  return createHash('sha256').update(canonical(event)).digest('hex');
}

// Never serialise a complete API response, token or submitted form into the command journal.
export function receipt(value: Receipt): Receipt {
  ensure(value && id.safeParse(value.resultId).success && revision.safeParse(value.version).success
    && typeof value.state === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value.state));
  return { resultId: value.resultId, state: value.state, version: value.version };
}

export function parseEvent(producer: ServiceName, scope: Authority, raw: unknown): Event {
  const parsed = envelope.safeParse(raw);
  ensure(parsed.success);
  const event = parsed.data;
  requireAccess(event.tenantid === scope.tenant && event.campusid === scope.campus
    && event.source === '/services/' + producer);
  const { emits } = service(producer);
  ensure(Object.hasOwn(emits, event.type));
  const checked = emits[event.type].safeParse(event.data);
  ensure(checked.success);
  // The generated registry owns the relationship between the event name and data.
  return { ...event, data: checked.data } as Event;
}

export function prepare(
  producer: ServiceName, scope: Authority, item: Publication, correlationId: string, cause: string,
) {
  ensure(id.safeParse(item.businessKey).success);
  return parseEvent(producer, scope, {
    specversion: '1.0', id: randomUUID(), source: '/services/' + producer, type: item.type,
    subject: item.subject, time: new Date().toISOString(), datacontenttype: 'application/json',
    tenantid: scope.tenant, campusid: scope.campus, entityversion: item.entityVersion,
    correlationid: correlationId, causationid: cause, schemaversion: version, data: item.data,
  });
}
