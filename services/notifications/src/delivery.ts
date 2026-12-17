import { randomUUID } from 'node:crypto';
import { id, instant, type Authority } from '@rmz/contracts/core';
import type { Input, Output } from '@rmz/contracts';
import type { Records } from '@rmz/db-core';
import { ServiceError } from '@rmz/service-runtime';
import { key, type Boundary, type createBindings } from './bindings.ts';
import type { ReceptionProof } from './postgres.ts';

type Status = Output<'getNotificationStatus'>;
type Receipt = Output<'getNotificationReceipt'>;
type Hint = Output<'resolveNotificationHint'>;
type Bindings = ReturnType<typeof createBindings>;
type Destination = ReturnType<Bindings['recipient']>;
export type Route = { expiresAt: string; accountId: string } & (
  | { channel: Exclude<NonNullable<Status['channel']>, 'PUSH'> }
  | ({ channel: 'PUSH'; bindingId: string } & Pick<Hint, 'target' | 'targetId'>)
);
type Intent = Boundary & {
  id: string;
  source: string;
  businessKey: string;
  recipientId: string;
  purpose: string;
  arrival?: ReceptionProof;
};
export type NotificationIntent = Intent & Route;
type Unrouted = Intent & {
  arrival: ReceptionProof; expiresAt: string; channel?: undefined; accountId?: undefined;
};
export type HostRoute = (proof: Readonly<ReceptionProof>) => Route | undefined;
export class SuppressedDelivery extends ServiceError {
  constructor() { super('FORBIDDEN'); }
}
export type MessageRef = Boundary & { id: string };
export type AttemptRef = Boundary & {
  accountRef: string;
  intentId: string;
  attemptId: string;
  providerKey: string;
};
export type Eligibility = (intent: NotificationIntent, bindingOwner?: Authority) => boolean;

interface Attempt {
  attemptId: string;
  notificationId: string;
  hintId?: string;
  outcome: 'DISPATCHING' | Receipt['outcome'];
}
interface Message {
  intent: NotificationIntent | Unrouted;
  status: Status;
  providerKey: string;
  attemptIds: string[];
  retryAt?: number;
  disputed: boolean;
}

function statusOf(message: Message) {
  return { ...message.status };
}

function adapter(actor: Authority, intent: Message['intent']) {
  if (actor.role !== 'notification-adapter' || actor.principal !== intent.accountId ||
      actor.resource !== intent.resource) throw new ServiceError('FORBIDDEN');
}

function messageRows(records: Records) {
  return records.map<string, Message>('notificationMessages');
}

// Called only within the authenticated inbox transaction. The SQL receipt preserves
// the original business identity and key. All further lifecycle changes use this row.
export function importArrival(records: Records, proof: ReceptionProof, status: Status,
  businessKey: string, providerKey: string, expiresAt: string) {
  const messages = messageRows(records);
  const identity = key(proof, proof.arrivalId);
  if (messages.has(identity)) throw new ServiceError('CONFLICT');
  messages.set(identity, {
    intent: {
      tenant: proof.tenant, campus: proof.campus, resource: proof.resource, id: proof.arrivalId,
      source: 'visitors-and-parcels', recipientId: proof.hostId, purpose: 'HOST_ARRIVAL',
      businessKey, expiresAt, arrival: structuredClone(proof),
    },
    status, providerKey, attemptIds: [], disputed: false,
  });
}

export function arrivalStatus(records: Records, proof: ReceptionProof, businessKey: string, providerKey: string) {
  const row = messageRows(records).get(key(proof, proof.arrivalId));
  if (!row || row.intent.resource !== proof.resource || row.intent.recipientId !== proof.hostId ||
      row.intent.purpose !== 'HOST_ARRIVAL' || row.intent.businessKey !== businessKey ||
      row.intent.arrival?.grantId !== proof.grantId || row.intent.arrival.grantVersion !== proof.grantVersion ||
      row.intent.arrival.version !== proof.version ||
      row.providerKey !== providerKey) throw new ServiceError('CONFLICT');
  return statusOf(row);
}

export function createDelivery(now: () => number, bindings: Bindings, eligible?: Eligibility,
  records?: Records, resolveHostAlert?: HostRoute) {
  const messages = records ? messageRows(records) : new Map<string, Message>();
  const outcomes = new Map<string, Message>();
  const hints = new Map<string, Message>();
  const receipts = records?.map<string, Receipt>('notificationReceipts') ?? new Map<string, Receipt>();
  const attempts = records?.map<string, Attempt>('notificationAttempts') ?? new Map<string, Attempt>();

  function attemptFor(message: Message, attemptId: string) {
    const row = attempts.get(key(message.intent, attemptId));
    if (row?.attemptId !== attemptId || row.notificationId !== message.intent.id) {
      throw new Error('Broken notification attempt');
    }
    return row;
  }

  const linked = new Set<string>();
  for (const [identity, message] of messages) {
    const { intent } = message;
    const business = key(intent, intent.source, intent.purpose, intent.recipientId, intent.businessKey);
    if (identity !== key(intent, intent.id) || message.status.id !== intent.id || outcomes.has(business) ||
        (records && (intent.tenant !== records.actor.tenant || intent.campus !== records.actor.campus))) {
      throw new Error('Invalid notification identity');
    }
    outcomes.set(business, message);
    for (const attemptId of message.attemptIds) {
      const { hintId } = attemptFor(message, attemptId);
      if (linked.has(attemptId) || (hintId && hints.has(key(intent, hintId)))) {
        throw new Error('Conflicting notification attempt');
      }
      linked.add(attemptId);
      if (hintId) hints.set(key(intent, hintId), message);
    }
  }
  if (linked.size !== attempts.size) throw new Error('Unlinked notification attempt');
  if (records) {
    for (const [identity, receipt] of receipts) {
      const message = messages.get(key(records.actor, receipt.notificationId));
      if (identity !== key(records.actor, receipt.id) || !message?.attemptIds.includes(receipt.attemptId)) {
        throw new Error('Broken notification receipt');
      }
    }
  }

  function find(scope: Boundary, messageId: string) {
    const message = messages.get(key(scope, messageId));
    if (!message) throw new ServiceError('NOT_FOUND');
    if (message.intent.resource !== scope.resource) throw new ServiceError('FORBIDDEN');
    return message;
  }

  function enqueue(intent: NotificationIntent) {
    const { source, recipientId, purpose, businessKey, expiresAt } = intent;
    if (![intent.id, intent.tenant, intent.campus, intent.resource, source, recipientId,
      purpose, intent.accountId, businessKey].every(value => id.safeParse(value).success) ||
      !instant.safeParse(expiresAt).success) throw new ServiceError('INVALID_INPUT');
    const business = key(intent, source, purpose, recipientId, businessKey);
    const identity = key(intent, intent.id);
    const byId = messages.get(identity);
    const existing = outcomes.get(business);
    if (byId && byId !== existing) throw new ServiceError('CONFLICT');
    if (existing) {
      if (existing.intent.resource !== intent.resource) throw new ServiceError('FORBIDDEN');
      return statusOf(existing);
    }
    if (Date.parse(expiresAt) <= now()) throw new ServiceError('EXPIRED');
    const message: Message = {
      intent: structuredClone(intent),
      status: { id: intent.id, state: 'QUEUED', version: 1, recordedAt: new Date(now()).toISOString() },
      providerKey: randomUUID(), attemptIds: [], disputed: false,
    };
    messages.set(identity, message);
    outcomes.set(business, message);
    return statusOf(message);
  }

  function status(actor: Authority, messageId: string) {
    const message = find(actor, messageId);
    if (actor.role !== 'notification-source' || message.intent.source !== actor.principal) {
      throw new ServiceError('FORBIDDEN');
    }
    return statusOf(message);
  }

  function authorised(intent: NotificationIntent, destination?: Destination) {
    if (!eligible) throw new ServiceError('UNAVAILABLE');
    if (intent.arrival && destination && (destination.owner.role !== 'employee' ||
        destination.owner.grantId !== intent.arrival.grantId ||
        destination.owner.grantVersion !== intent.arrival.grantVersion)) return false;
    return Date.parse(intent.expiresAt) > now() && (intent.channel !== 'PUSH' || !!destination) &&
      eligible(structuredClone(intent), destination?.owner) === true;
  }

  function suppress(status: Status): never {
    status.state = 'SUPPRESSED';
    status.version++;
    throw new SuppressedDelivery();
  }

  // One synchronous claim fences all callers on this instance before any provider I/O.
  function claimAttempt(ref: MessageRef) {
    const message = find(ref, ref.id);
    const { status, attemptIds, providerKey } = message;
    if (status.state !== 'QUEUED' && status.state !== 'RETRY_WAIT') throw new ServiceError('CONFLICT');
    if (message.retryAt && message.retryAt > now()) throw new ServiceError('RATE_LIMITED');
    if (Date.parse(message.intent.expiresAt) <= now()) suppress(status);
    if (!message.intent.channel) {
      const pending = message.intent;
      const route = resolveHostAlert?.(structuredClone(pending.arrival));
      if (!route || !id.safeParse(route.accountId).success || !instant.safeParse(route.expiresAt).success ||
          (route.channel === 'PUSH' && (route.target !== 'VISIT' || route.targetId !== pending.arrival.visitId))) {
        throw new ServiceError('UNAVAILABLE');
      }
      const expiresAt = Date.parse(route.expiresAt) < Date.parse(pending.expiresAt) ? route.expiresAt : pending.expiresAt;
      message.intent = { ...pending, ...route, expiresAt };
    }
    const intent = message.intent;
    const destination = intent.channel === 'PUSH'
      ? bindings.recipient(intent, intent.bindingId, intent.recipientId) : undefined;
    if (!authorised(intent, destination)) suppress(status);
    const attempt: Attempt = { attemptId: randomUUID(), notificationId: intent.id, outcome: 'DISPATCHING' };
    if (destination) {
      attempt.hintId = randomUUID();
      hints.set(key(intent, attempt.hintId), message);
    }
    attemptIds.push(attempt.attemptId);
    attempts.set(key(intent, attempt.attemptId), attempt);
    status.channel = intent.channel;
    status.state = 'DISPATCHING';
    status.version++;
    return {
      tenant: intent.tenant, campus: intent.campus, resource: intent.resource,
      accountRef: intent.accountId, intentId: intent.id, attemptId: attempt.attemptId, providerKey,
      channel: intent.channel, version: status.version, recipientRef: intent.recipientId,
      expiresAt: intent.expiresAt,
      ...(destination && attempt.hintId ? { binding: destination.binding, data: { hintId: attempt.hintId } } : {}),
    };
  }

  function lookupAttempt(ref: MessageRef) {
    const message = find(ref, ref.id);
    const { intent, status, providerKey, attemptIds, disputed } = message;
    const latestId = attemptIds.at(-1);
    if (!latestId || !intent.channel) throw new ServiceError('NOT_FOUND');
    const latest = attemptFor(message, latestId);
    return {
      tenant: intent.tenant, campus: intent.campus, resource: intent.resource, accountRef: intent.accountId,
      intentId: intent.id, attemptId: latest.attemptId, providerKey, version: status.version, disputed,
    };
  }

  // Called by the trusted connector after recording verified UNREGISTERED evidence.
  function retireUnregistered(ref: AttemptRef) {
    const message = find(ref, ref.intentId);
    const { intent, attemptIds, providerKey } = message;
    if (intent.channel !== 'PUSH' || ref.accountRef !== intent.accountId || ref.providerKey !== providerKey ||
        !attemptIds.includes(ref.attemptId) || attemptFor(message, ref.attemptId).outcome !== 'PERMANENT_FAILURE') {
      throw new ServiceError('FORBIDDEN');
    }
    return bindings.retireRegistration(intent, intent.bindingId, intent.recipientId);
  }

  function hint(actor: Authority, input: Input<'resolveNotificationHint'>): Hint {
    bindings.get(actor, input.bindingId, true);
    const message = hints.get(key(actor, input.id));
    if (!message) throw new ServiceError('NOT_FOUND');
    const { intent, status, attemptIds, disputed } = message;
    const latest = attemptIds.at(-1);
    if (intent.channel !== 'PUSH' || intent.bindingId !== input.bindingId ||
        intent.resource !== actor.resource || intent.recipientId !== actor.principal ||
        !latest || attemptFor(message, latest).hintId !== input.id || disputed ||
        !['DISPATCHING', 'UNKNOWN', 'ACCEPTED', 'DELIVERED'].includes(status.state) ||
        !authorised(intent, bindings.recipient(intent, input.bindingId, actor.principal))) {
      throw new ServiceError('FORBIDDEN');
    }
    return { id: status.id, version: status.version, target: intent.target, targetId: intent.targetId };
  }

  function applyEvidence(message: Message, attempt: Attempt, outcome: Receipt['outcome']) {
    const { status, attemptIds, intent, providerKey } = message;
    const prior = attempt.outcome;
    if (prior === outcome) return;
    // A delayed failure must never reopen a delivery. Conflicting positive evidence
    // after proof of non-delivery blocks pending retries for manual reconciliation.
    if (prior === 'DELIVERED' || prior.endsWith('_FAILURE')) {
      if (prior === 'DELIVERED' ? outcome.endsWith('_FAILURE') :
          outcome === 'DELIVERED' || outcome === 'ACCEPTED') {
        message.disputed = true;
        if (status.state !== 'DELIVERED') status.state = 'UNKNOWN';
        status.version++;
      }
      return;
    }
    if (prior === 'ACCEPTED' && (outcome === 'UNKNOWN' || outcome === 'RETRYABLE_FAILURE')) return;
    attempt.outcome = outcome;
    if (message.disputed) return;
    status.version++;
    if (outcome === 'RETRYABLE_FAILURE') {
      // One bounded retry. Stable jitter avoids a synchronised retry burst.
      const due = now() + 1000 + Number.parseInt(providerKey.slice(0, 2), 16);
      if (attemptIds.length < 2 && due < Date.parse(intent.expiresAt)) {
        message.retryAt = due;
        status.state = 'RETRY_WAIT';
      } else status.state = 'FAILED';
    } else status.state = outcome === 'PERMANENT_FAILURE' ? 'FAILED' : outcome;
  }

  function record(actor: Authority, input: Input<'recordNotificationReceipt'>): Receipt {
    const message = find(actor, input.id);
    adapter(actor, message.intent);
    const { attemptId, observedAt, outcome, receiptId } = input;
    const receiptKey = key(actor, receiptId);
    const previous = receipts.get(receiptKey);
    if (previous) {
      if (previous.notificationId !== input.id || previous.attemptId !== attemptId ||
          previous.observedAt !== observedAt || previous.outcome !== outcome) {
        throw new ServiceError('CONFLICT');
      }
      return { ...previous };
    }
    if (!message.attemptIds.includes(attemptId)) throw new ServiceError('NOT_FOUND');
    const attempt = attemptFor(message, attemptId);
    if (message.status.version !== input.expectedVersion) throw new ServiceError('VERSION_CONFLICT');
    const receipt = { id: receiptId, version: 1, notificationId: input.id, attemptId, observedAt, outcome };
    applyEvidence(message, attempt, outcome);
    receipts.set(receiptKey, receipt);
    return { ...receipt };
  }

  function receipt(actor: Authority, receiptId: string) {
    const row = receipts.get(key(actor, receiptId));
    if (!row) throw new ServiceError('NOT_FOUND');
    adapter(actor, find(actor, row.notificationId).intent);
    return { ...row };
  }

  return { enqueue, status, claimAttempt, lookupAttempt, retireUnregistered, hint, record, receipt };
}
