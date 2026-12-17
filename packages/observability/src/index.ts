import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { authority, id, instant, version, type Authority, type Scope } from '@rmz/contracts/core';
import { checkEvent, checkRequest, checkScope, flat, requireValid, type App, type LogEvent, type Stream } from './metadata.ts';
import { policyFor, type Hold, type RetentionRule } from './retention.ts';

export type { App, LogEvent, Stream } from './metadata.ts';
export type { Disposal, Hold, RetentionRule } from './retention.ts';

const audiences = {
  application: ['ENGINEERING', 'OPERATIONS'],
  security: ['SECURITY_OPERATIONS'],
  audit: ['AUDITOR', 'SECURITY_REVIEWER'],
  business: ['OPERATIONS', 'FINANCE'],
} as const;
type Audience = (typeof audiences)[Stream][number];
type AccessGrant = {
  audience: Audience;
  reason: 'SUPPORT' | 'REVIEW' | 'INCIDENT' | 'DUTY';
  approvedBy: string;
  expiresAt: string;
};
interface Options {
  key: Uint8Array;
  region: 'asia-south1' | 'asia-south2';
  serviceVersion: string;
  now?: () => number;
  /** Resolve current scope, duty, approval, verification level and grant on the writer. */
  resolveRead?: (viewer: Authority, stream: Stream, app: App) => Promise<AccessGrant | undefined>;
  /** The security writer must persist this independently, including denied reads. */
  commitReadAudit?: (record: SignedRecord) => Promise<boolean>;
}

type Metadata = Readonly<{
  stream: Stream;
  app: App;
  eventId: string;
  requestId: string;
  time: string;
  schemaVersion: string;
  region: Options['region'];
  tenantRef: string;
  campusRef: string;
  partition: string;
} & Record<string, string | number>>;
export type LogEntry = Metadata & Readonly<{ sequence: number; previous: string; digest: string }>;
export type Checkpoint = Readonly<{ partition: string; sequence: number; digest: string; signature: string }>;
export type SignedRecord = Readonly<{ entry: LogEntry; head: Checkpoint }>;
export type ErasureIndex = Readonly<{ subjects: readonly string[]; digest: string }>;

function matches(a: string, b: string) {
  return typeof a === 'string' && /^[a-f0-9]{64}$/.test(a) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function canonical(input: object) {
  flat(input);
  return Object.entries(input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

/**
 * Server only. The caller locks the current partition head and commits the returned
 * entry, head and outbox with the change. Persist denials after rolling back the change.
 * Keep the trusted latest head and erasure digest independently of the data being checked.
 */
export function createObservability(options: Options) {
  const { key, region, serviceVersion, now = Date.now, resolveRead, commitReadAudit } = options;
  requireValid(key instanceof Uint8Array && key.length >= 32 && key.length <= 64);
  requireValid(region === 'asia-south1' || region === 'asia-south2');
  requireValid(typeof serviceVersion === 'string' && /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(serviceVersion));
  const secret = Buffer.from(key);
  function sign(label: string, ...values: unknown[]) {
    return createHmac('sha256', secret).update(JSON.stringify(['rmz.logs.v1', label, ...values])).digest('hex');
  }

  function partition({ tenant, campus, resource }: Scope, stream: Stream) {
    return sign('partition', tenant, campus, resource, stream);
  }

  function project(actor: Scope, event: LogEvent): Metadata {
    checkScope(actor);
    checkEvent(event);
    const { tenant, campus, principal, role } = actor;
    const { app, stream } = event;
    const base = {
      app, stream, schemaVersion: version, region, time: new Date(now()).toISOString(),
      eventId: sign('event', tenant, campus, stream, event.eventId),
      requestId: sign('request', tenant, campus, event.requestId),
      tenantRef: sign('tenant', tenant), campusRef: sign('campus', tenant, campus),
      partition: partition(actor, stream),
    };
    if (event.stream === 'application') {
      const { category, latencyMs, retries } = event;
      return { ...base, serviceVersion, category, latencyMs, retries };
    }
    const { action } = event;
    if (event.stream === 'business') {
      return {
        ...base, action, resourceRef: sign('resource', tenant, campus, event.resourceId),
        before: event.before, after: event.after,
      };
    }
    const decision = {
      ...base, action, actorRef: sign('actor', tenant, campus, principal),
      role, outcome: event.outcome, reason: event.reason,
    };
    if (event.stream === 'security') return decision;
    return {
      ...decision, resourceRef: sign('resource', tenant, campus, event.resourceId),
      before: event.before, after: event.after,
    };
  }

  function checkHead(head: Checkpoint, expected: string) {
    flat(head, ['partition', 'sequence', 'digest', 'signature']);
    const { partition, sequence, digest, signature } = head;
    requireValid(partition === expected && Number.isSafeInteger(sequence) && sequence > 0
      && matches(signature, sign('head', partition, sequence, digest)));
  }

  function checkEntry(entry: LogEntry) {
    flat(entry);
    const { digest, ...body } = entry;
    requireValid(matches(digest, sign('entry', canonical(body))));
  }

  function append(actor: Scope, event: LogEvent, prior?: Checkpoint): SignedRecord {
    const data = project(actor, event);
    if (prior !== undefined) checkHead(prior, data.partition);
    const sequence = (prior?.sequence ?? 0) + 1;
    const previous = prior?.digest ?? sign('origin', data.partition);
    const body = { ...data, sequence, previous };
    const digest = sign('entry', canonical(body));
    const signature = sign('head', data.partition, sequence, digest);
    return Object.freeze({
      entry: Object.freeze({ ...body, digest }),
      head: Object.freeze({ partition: data.partition, sequence, digest, signature }),
    });
  }

  /** A separately retained anchor lets a verifier check a suffix after approved prefix expiry. */
  function verify(actor: Scope, stream: Stream, entries: readonly LogEntry[], trustedHead: Checkpoint, anchor?: Checkpoint) {
    try {
      checkScope(actor);
      const expected = partition(actor, stream);
      checkHead(trustedHead, expected);
      if (anchor !== undefined) checkHead(anchor, expected);
      let sequence = anchor?.sequence ?? 0;
      let previous = anchor?.digest ?? sign('origin', expected);
      const ids = new Set<string>();
      for (const entry of entries) {
        checkEntry(entry);
        if (entry.stream !== stream || entry.partition !== expected || entry.sequence !== ++sequence
          || entry.previous !== previous || ids.has(entry.eventId)) return false;
        previous = entry.digest;
        ids.add(entry.eventId);
      }
      return trustedHead.sequence === sequence && trustedHead.digest === previous;
    } catch {
      return false;
    }
  }

  /**
   * Use before revealing a verified record. A grant must be live and independently
   * approved. Failure to commit the audit (including a stale head) withholds access.
   */
  async function authorizeRead(
    viewer: Authority, app: App, requestId: string, entry: LogEntry, priorAuditHead?: Checkpoint,
  ): Promise<boolean> {
    try {
      checkEntry(entry);
      checkRequest(app, requestId);
      const parsed = authority.safeParse(viewer);
      if (!parsed.success || !commitReadAudit) return false;
      const { tenant, campus, principal, resource, role, permissions } = parsed.data;
      const actor = { tenant, campus, principal, resource, role };
      checkScope(actor);
      const { stream, eventId, digest } = entry;
      const scoped = role !== 'bootstrap' && partition(actor, stream) === entry.partition
        && permissions.includes('observability.read.' + stream);
      const grant = scoped && resolveRead
        ? await resolveRead(structuredClone(parsed.data), stream, app).catch(() => undefined)
        : undefined;
      const expires = grant && instant.safeParse(grant.expiresAt).success ? Date.parse(grant.expiresAt) : 0;
      const approved = !!grant && audiences[stream].some(a => a === grant.audience)
        && id.safeParse(grant.approvedBy).success && grant.approvedBy !== principal
        && ['SUPPORT', 'REVIEW', 'INCIDENT', 'DUTY'].includes(grant.reason) && expires > now();
      const audit = append(actor, {
        stream: 'audit', eventId: randomUUID(), app, requestId, resourceId: eventId,
        action: grant?.reason === 'SUPPORT' ? 'SUPPORT_ACCESS' : 'SENSITIVE_READ',
        before: 'NONE', after: 'NONE', outcome: approved ? 'ALLOWED' : 'DENIED',
        reason: approved ? grant.reason : scoped ? 'POLICY' : 'SCOPE_MISMATCH',
      }, priorAuditHead);
      const saved = await commitReadAudit(audit);
      checkEntry(entry);
      return approved && saved === true && expires > now() && digest === entry.digest;
    } catch {
      return false;
    }
  }

  function retention(entry: LogEntry, rule: RetentionRule | undefined, hold: Hold) {
    checkEntry(entry);
    const scoped = rule && id.safeParse(rule.tenant).success && id.safeParse(rule.campus).success
      && sign('tenant', rule.tenant) === entry.tenantRef && sign('campus', rule.tenant, rule.campus) === entry.campusRef;
    return policyFor(entry.stream, entry.time, now(), scoped ? rule : undefined, hold);
  }

  /** Build only from the privacy owner's completed erasures. This index crosses roles and resources. */
  function erasureIndex(actor: Scope, removed: readonly string[]): ErasureIndex {
    checkScope(actor);
    const subjects = [...new Set(removed.map(subject => {
      requireValid(id.safeParse(subject).success);
      return sign('erasure', actor.tenant, actor.campus, subject);
    }))].sort();
    return Object.freeze({
      subjects: Object.freeze(subjects),
      digest: sign('register', actor.tenant, actor.campus, subjects),
    });
  }

  function mayRestore(actor: Scope, subject: string, index: ErasureIndex, trustedDigest: string) {
    try {
      checkScope(actor);
      requireValid(id.safeParse(subject).success);
      const subjects = [...index.subjects];
      requireValid(subjects.every(s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)));
      const expected = sign('register', actor.tenant, actor.campus, subjects);
      return matches(trustedDigest, expected) && matches(index.digest, expected)
        && !subjects.includes(sign('erasure', actor.tenant, actor.campus, subject));
    } catch {
      return false;
    }
  }

  return { append, verify, authorizeRead, retention, erasureIndex, mayRestore };
}
