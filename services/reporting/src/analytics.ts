import type { Input, Output } from '@rmz/contracts';
import { id } from '@rmz/contracts/core';
import { ServiceError, type Context } from '@rmz/service-runtime';
import { digest, key, originOf, sameOrigin, type Origin, type Resource } from './scope.ts';

type Interaction = Input<'recordClientInteraction'>;
export type CatalogueEntry = Pick<Interaction, 'client' | 'release' | 'catalogueId'>;
export type ReceiptWindow = { start: number; end: number; catalogue?: CatalogueEntry };

export function catalogueKey({ client, release, catalogueId }: CatalogueEntry) {
  if (![client, release, catalogueId].every(value => id.safeParse(value).success)) {
    throw new ServiceError('INVALID_INPUT');
  }
  return digest([client, release, catalogueId]);
}
type Accepted = Output<'getClientInteraction'>;
export type Sink = 'native-bigquery' | 'rmz-consumer';
export interface AnalyticsOptions {
  // Check the registered client, release, catalogue, effective consent, role, outcome and item scope.
  permitsInteraction?: (origin: Origin, event: Interaction) => Promise<boolean>;
}
export interface Delivery {
  scope: Resource;
  eventId: string;
  payloadDigest: string;
  receivedAt: string;
}
export interface Publication {
  scope: Resource;
  event: Interaction;
  payloadDigest: string;
}
export interface Entry {
  owner: Origin;
  event: Interaction;
  digest: string;
  receipt: Accepted;
}

export function analytics(options: AnalyticsOptions, now: () => number, entries = new Map<string, Entry>()) {

  async function verify(owner: Origin, event: Interaction) {
    if (!options.permitsInteraction) throw new ServiceError('UNAVAILABLE');
    let allowed;
    try {
      allowed = await options.permitsInteraction({ ...owner }, { ...event });
    } catch {
      throw new ServiceError('UNAVAILABLE');
    }
    if (allowed !== true) throw new ServiceError('FORBIDDEN');
  }

  async function recordClientInteraction(event: Interaction, { authority }: Context) {
    const owner = originOf(authority);
    if (Date.parse(event.occurredAt) > now()) throw new ServiceError('INVALID_INPUT');
    await verify(owner, event);
    const id = key(owner, event.eventId);
    const prior = entries.get(id);
    const hash = digest(event);
    if (prior) {
      if (!sameOrigin(prior.owner, owner)) throw new ServiceError('NOT_FOUND');
      if (prior.digest !== hash) throw new ServiceError('CONFLICT');
      return prior.receipt;
    }
    const receipt: Accepted = {
      eventId: event.eventId, status: 'ACCEPTED', acceptedAt: new Date(now()).toISOString(), version: 1,
    };
    // One insert represents the private receipt and the pending publication together.
    entries.set(id, { owner, event, digest: hash, receipt });
    return receipt;
  }

  async function getClientInteraction({ eventId }: Input<'getClientInteraction'>, { authority }: Context) {
    const entry = entries.get(key(authority, eventId));
    if (!entry || !sameOrigin(entry.owner, authority)) throw new ServiceError('NOT_FOUND');
    await verify(entry.owner, entry.event);
    return entry.receipt;
  }

  // The scoped publisher can reread after a lost ack. An authorised replay routes this
  // same record to the missing destination only. Never copy operator or grant fields.
  async function readPublication(scope: Resource, eventId: string): Promise<Publication> {
    const entry = entries.get(key(scope, eventId));
    if (!entry) throw new ServiceError('NOT_FOUND');
    await verify(entry.owner, entry.event);
    const { tenant, campus, resource } = entry.owner;
    return { scope: { tenant, campus, resource }, event: { ...entry.event }, payloadDigest: entry.digest };
  }

  function reconcileInteractions(
    scope: Resource, sink: Sink, window: ReceiptWindow, receipts: readonly Delivery[],
  ) {
    if (!Number.isFinite(window.start) || !Number.isFinite(window.end) || window.start >= window.end) {
      throw new ServiceError('INVALID_INPUT');
    }
    const expected = new Map<string, Expected>();
    const selected = window.catalogue && catalogueKey(window.catalogue);
    for (const entry of entries.values()) {
      const { owner, event } = entry;
      if (selected && selected !== catalogueKey(event)) continue;
      const occurred = Date.parse(event.occurredAt);
      if (owner.tenant === scope.tenant && owner.campus === scope.campus && owner.resource === scope.resource &&
          occurred >= window.start && occurred < window.end) expected.set(event.eventId, { occurred, digest: entry.digest });
    }
    return compareReceipts(scope, sink, receipts, expected);
  }

  return { recordClientInteraction, getClientInteraction, readPublication, reconcileInteractions };
}

export interface Expected { occurred: number; digest: string }

export function compareReceipts(
  scope: Resource, sink: Sink, receipts: readonly Delivery[], expected: ReadonlyMap<string, Expected>,
) {
  const observed = new Map<string, number>();
  const unexpected = new Set<string>();
  const conflicts = new Set<string>();
  let duplicates = 0;
  for (const { scope: target, eventId, payloadDigest, receivedAt } of receipts) {
    if (scope.tenant !== target.tenant || scope.campus !== target.campus || scope.resource !== target.resource) {
      throw new ServiceError('FORBIDDEN');
    }
    const entry = expected.get(eventId);
    if (!entry) {
      unexpected.add(eventId);
      continue;
    }
    const lag = Date.parse(receivedAt) - entry.occurred;
    if (entry.digest !== payloadDigest || !Number.isFinite(lag) || lag < 0) {
      conflicts.add(eventId);
      continue;
    }
    const first = observed.get(eventId);
    if (first !== undefined) duplicates++;
    observed.set(eventId, Math.min(first ?? lag, lag));
  }
  for (const id of conflicts) observed.delete(id);
  const missing = [...expected.keys()].filter(id => !observed.has(id) && !conflicts.has(id));
  const lags = [...observed.values()].sort((a, b) => a - b);
  return {
    sink, expected: expected.size, matched: observed.size, missing, duplicates,
    unexpected: [...unexpected], conflicts: [...conflicts],
    p95Ms: lags.length ? lags[Math.ceil(lags.length * 0.95) - 1] : null,
  };
}
