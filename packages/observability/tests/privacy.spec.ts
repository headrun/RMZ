import { randomBytes } from 'node:crypto';
import type { Authority, Scope } from '@rmz/contracts/core';
import { describe, expect, it } from 'vitest';
import {
  createObservability, type ErasureIndex, type LogEntry, type LogEvent, type RetentionRule,
  type SignedRecord, type Stream,
} from '../src/index.ts';

const time = Date.parse('2027-02-01T00:00:00Z');
const day = 86_400_000;
const settings = {
  key: randomBytes(32), serviceVersion: '1.0.0', region: 'asia-south1', now: () => time,
} as const;
const actor: Scope = {
  principal: 'synthetic-private-actor', role: 'tenant-admin', resource: 'synthetic-team',
  tenant: 'synthetic-private-tenant', campus: 'synthetic-private-campus',
};
const common = { app: 'tenant-portal', eventId: 'private-event', requestId: 'private-request' } as const;
const transition = { resourceId: 'private-employee', before: 'ACTIVE', after: 'REVOKED' } as const;
const application = {
  ...common, stream: 'application', category: 'CRASH', retries: 2, latencyMs: 41,
} as const;
const security = {
  ...common, stream: 'security', action: 'ACCESS_DENIED', outcome: 'DENIED', reason: 'SCOPE_MISMATCH',
} as const;
const audit = {
  ...common, ...transition, stream: 'audit', action: 'OFFBOARD', outcome: 'ALLOWED', reason: 'USER_REQUEST',
} as const;
const business = {
  ...common, ...transition, stream: 'business', action: 'PASS',
} as const;
const events = [application, security, audit, business];
const reviewer: Authority = {
  ...actor, principal: 'synthetic-reviewer', role: 'site-admin', grantId: 'private-grant',
  grantVersion: 5, sessionId: 'private-session', permissions: events.map(e => 'observability.read.' + e.stream),
};
const approval = {
  audience: 'AUDITOR', reason: 'SUPPORT', approvedBy: 'privacy-owner', expiresAt: new Date(time + day).toISOString(),
} as const;

describe('Four minimised streams', () => {
  it('keeps only approved fields and correlates one request without exposing any original identifiers', () => {
    const logs = createObservability(settings);
    const records = events.map(event => logs.append(actor, event));
    expect(new Set(records.map(r => r.entry.partition)).size).toBe(4);
    expect(new Set(records.map(r => r.entry.eventId)).size).toBe(4);
    expect(new Set(records.map(r => r.entry.requestId)).size).toBe(1);
    expect(records[0].entry).toMatchObject({
      region: 'asia-south1', time: new Date(time).toISOString(), category: 'CRASH', latencyMs: 41,
      retries: 2, serviceVersion: '1.0.0',
    });
    expect(records[1].entry).toMatchObject({ action: 'ACCESS_DENIED', outcome: 'DENIED', reason: 'SCOPE_MISMATCH' });
    expect(records[2].entry).toMatchObject({
      action: 'OFFBOARD', before: 'ACTIVE', after: 'REVOKED', outcome: 'ALLOWED',
      role: 'tenant-admin', actorRef: expect.any(String), resourceRef: expect.any(String),
    });
    expect(records[3].entry).toMatchObject({ action: 'PASS', before: 'ACTIVE', after: 'REVOKED' });
    for (const n of [0, 3]) expect(records[n].entry).not.toHaveProperty('actorRef');
    for (const n of [0, 1]) expect(records[n].entry).not.toHaveProperty('resourceRef');
    for (const raw of [actor.principal, actor.resource, actor.campus, actor.tenant,
      common.eventId, common.requestId, transition.resourceId]) expect(JSON.stringify(records)).not.toContain(raw);
    const other = logs.append({ ...actor, campus: 'south' }, audit);
    for (const k of ['actorRef', 'resourceRef', 'eventId', 'requestId']) {
      expect(records[2].entry[k]).not.toBe(other.entry[k]);
    }
    expect(logs.append(actor, audit)).toEqual(records[2]);
    expect(Object.isFrozen(records[2].entry)).toBe(true);
  });

  it('rejects extra fields, contact details, credentials, traces, raw errors and free text without reflecting them', () => {
    const logs = createObservability(settings);
    for (const event of events) {
      for (const injected of [
        { email: 'synthetic@example.invalid' }, { query: 'code=synthetic' }, { body: { pass: 'synthetic' } },
        { authorization: 'Bearer private-value' }, { trace: '/v1/passes/secret' }, { otp: '000000' },
        { location: [0, 0] }, { app: 'synthetic@example.invalid' }, { requestId: 'a?token=private' },
        { eventId: 'x'.repeat(129) }, { freeText: 'sensitive' }, { [Symbol('secret')]: 'sensitive' },
      ]) {
        expect(() => logs.append(actor, { ...event, ...injected } as LogEvent)).toThrow(/^INVALID_LOG_METADATA$/);
      }
    }
    for (const invalid of [
      { ...application, category: 'stack trace' }, { ...application, retries: -1 },
      { ...application, latencyMs: 86_400_001 }, { ...application, retries: 2.3 },
      { ...application, category: 'constructor' }, { ...audit, before: 'sensitive value' },
      { ...audit, reason: 'see customer details' }, { ...security, action: 'EXPORT' },
      { ...business, action: 'SIGN_IN' }, { ...security, stream: 'extra' },
      { ...security, eventId: undefined }, new Error('sensitive'),
    ]) expect(() => logs.append(actor, invalid as LogEvent)).toThrow(/^INVALID_LOG_METADATA$/);
    const hostile = Object.defineProperty({ ...audit }, 'app', { get() { throw new Error('private-value'); } });
    expect(() => logs.append(actor, hostile)).toThrow(/^INVALID_LOG_METADATA$/);
    expect(() => logs.append(actor, new Proxy(audit, {}))).toThrow(/^INVALID_LOG_METADATA$/);
    expect(() => logs.append({ ...actor, role: 'secret' }, audit)).toThrow(/^INVALID_LOG_METADATA$/);
    expect(() => logs.append(reviewer, audit)).toThrow(/^INVALID_LOG_METADATA$/);
    expect(() => createObservability({ ...settings, key: randomBytes(16) })).toThrow();
    expect(() => createObservability({ ...settings, region: 'outside' as 'asia-south1' })).toThrow();
    expect(() => createObservability({ ...settings, serviceVersion: '1.0.0-private' })).toThrow();
  });

  it('supports all user roles without allowing opaque IDs to bypass minimisation', () => {
    const logs = createObservability(settings);
    for (const role of ['employee', 'visitor', 'tenant-admin', 'site-admin', 'guard', 'supervisor',
      'lobby-manager', 'reception', 'parking', 'valet', 'runner', 'facilities', 'content', 'finance', 'outlet', 'organiser']) {
      const record = logs.append({ ...actor, role, principal: '0000000000' }, { ...security, eventId: 'synthetic-secret' });
      expect(record.entry.role).toBe(role);
      expect(JSON.stringify(record)).not.toContain('synthetic-secret');
      expect(record.entry.actorRef).toMatch(/^[a-f0-9]{64}$/);
    }
  });
});

describe('Integrity, read authority and independent denials', () => {
  it('detects gaps, truncation, replay, tampering and a foreign anchor even after an approved prefix expiry', () => {
    const logs = createObservability(settings);
    const a = logs.append(actor, audit);
    const b = logs.append(actor, { ...audit, eventId: 'audit-2' }, a.head);
    const c = logs.append(actor, { ...audit, eventId: 'audit-3' }, b.head);
    const rows = [a.entry, b.entry, c.entry];
    expect(logs.verify(actor, 'audit', structuredClone(rows), c.head)).toBe(true);
    expect(logs.verify(actor, 'audit', [c.entry], c.head, b.head)).toBe(true);
    expect(logs.verify(actor, 'audit', [c.entry], c.head, a.head)).toBe(false);
    for (const changed of [
      [a.entry, c.entry], [a.entry, b.entry], [a.entry, b.entry, b.entry],
      [b.entry, a.entry, c.entry], [a.entry, { ...b.entry, after: 'ACTIVE' }, c.entry],
      [a.entry, b.entry, { ...c.entry, unchecked: 'hidden' }],
    ]) expect(logs.verify(actor, 'audit', changed, c.head)).toBe(false);
    const repeated = logs.append(actor, audit, c.head);
    expect(logs.verify(actor, 'audit', [...rows, repeated.entry], repeated.head)).toBe(false);
    expect(logs.verify(actor, 'security', rows, c.head)).toBe(false);
    expect(logs.verify({ ...actor, resource: 'other' }, 'audit', rows, c.head)).toBe(false);
    expect(logs.verify(actor, 'audit', rows, { ...c.head, sequence: 2 })).toBe(false);
    expect(() => logs.append(actor, security, b.head)).toThrow();
    expect(() => logs.append({ ...actor, campus: 'other' }, audit, c.head)).toThrow();
    expect(createObservability({ ...settings, key: randomBytes(32) }).verify(actor, 'audit', rows, c.head)).toBe(false);
  });

  it('allows only each stream’s approved audience and requires an independent audit commit', async () => {
    const saved: SignedRecord[] = [];
    const intended = { application: 'ENGINEERING', security: 'SECURITY_OPERATIONS', audit: 'AUDITOR', business: 'FINANCE' } as const;
    let expired = false;
    const logs = createObservability({
      ...settings, resolveRead: async (_, stream) => ({
        ...approval, audience: intended[stream], expiresAt: expired ? new Date(time).toISOString() : approval.expiresAt,
      }),
      commitReadAudit: async record => { saved.push(record); return true; },
    });
    const read = (who: Authority, entry: LogEntry) =>
      logs.authorizeRead(who, 'rmz-portal', common.requestId, entry, saved.at(-1)?.head);
    for (const event of events) expect(await read(reviewer, logs.append(actor, event).entry)).toBe(true);
    const { entry } = logs.append(actor, audit);
    expired = true;
    expect(await read(reviewer, entry)).toBe(false);
    expect(await read({ ...reviewer, permissions: [] }, entry)).toBe(false);
    expect(saved.map(r => r.entry.outcome)).toEqual(['ALLOWED', 'ALLOWED', 'ALLOWED', 'ALLOWED', 'DENIED', 'DENIED']);
    expect(saved[4].entry.action).toBe('SUPPORT_ACCESS');
    expect(logs.verify(actor, 'audit', saved.map(r => r.entry), saved.at(-1)!.head)).toBe(true);
    expect(JSON.stringify(saved)).not.toContain(reviewer.sessionId);
    const denied: SignedRecord[] = [];
    const wrongAudience = createObservability({
      ...settings, resolveRead: async () => ({ ...approval, audience: 'ENGINEERING' }),
      commitReadAudit: async record => { denied.push(record); return true; },
    });
    for (const who of [reviewer, { ...reviewer, tenant: 'other' }, { ...reviewer, campus: 'other' },
      { ...reviewer, resource: 'other' }]) {
      expect(await wrongAudience.authorizeRead(who, 'rmz-portal', common.requestId, entry)).toBe(false);
    }
    expect(denied.map(r => r.entry.reason)).toEqual(['POLICY', 'SCOPE_MISMATCH', 'SCOPE_MISMATCH', 'SCOPE_MISMATCH']);
    const unavailable = createObservability({
      ...settings, resolveRead: async () => approval, commitReadAudit: async () => { throw new Error('sink outage'); },
    });
    expect(await unavailable.authorizeRead(reviewer, 'rmz-portal', common.requestId, entry)).toBe(false);
    expect(await createObservability(settings).authorizeRead(reviewer, 'rmz-portal', common.requestId, entry)).toBe(false);
  });

  it('rechecks expiry and integrity after audit persistence and refuses failed lookups and self-approval', async () => {
    let clock = time;
    const logs = createObservability({
      ...settings, now: () => clock, resolveRead: async () => approval,
      commitReadAudit: async () => { clock += day; return true; },
    });
    const { entry } = logs.append(actor, audit);
    expect(await logs.authorizeRead(reviewer, 'rmz-portal', common.requestId, entry)).toBe(false);
    for (const resolveRead of [
      async () => { throw new Error('writer unavailable'); }, async () => ({ ...approval, approvedBy: reviewer.principal }),
    ]) {
      const denied = createObservability({ ...settings, resolveRead, commitReadAudit: async () => true });
      expect(await denied.authorizeRead(reviewer, 'rmz-portal', common.requestId, entry)).toBe(false);
    }
  });
});

describe('Retention, erasure and restore', () => {
  const rule = (stream: Stream, days: number): RetentionRule => ({
    tenant: actor.tenant, campus: actor.campus,
    stream, days, approvalId: 'test-approval', legalBasisId: 'test-basis',
    effectiveAt: '2027-01-01T00:00:00Z', deletionOwner: stream === 'business' ? 'FINANCE' : 'SECURITY',
    personalDataReview: 'OUT_OF_SCOPE',
  });

  it('requires reviewed stream-specific rules and blocks early, uncertain, held and disputed disposal', () => {
    let clock = time;
    const logs = createObservability({ ...settings, now: () => clock });
    for (const event of events) {
      clock = time;
      const { entry } = logs.append(actor, event);
      const days = event.stream === 'audit' ? 365 : event.stream === 'business' ? 710 : 180;
      const policy = rule(event.stream, days);
      clock = time + days * day - 1;
      expect(logs.retention(entry, policy, 'CLEAR')).toMatchObject({ decision: 'RETAIN' });
      clock += 1;
      expect(logs.retention(entry, policy, 'CLEAR')).toMatchObject({
        decision: 'ELIGIBLE', eligibleAt: new Date(clock).toISOString(), owner: policy.deletionOwner,
      });
      expect(logs.retention(entry, undefined, 'CLEAR').decision).toBe('REVIEW');
      expect(logs.retention(entry, { ...policy, tenant: 'other' }, 'CLEAR').decision).toBe('REVIEW');
      expect(logs.retention(entry, { ...policy, campus: 'other' }, 'CLEAR').decision).toBe('REVIEW');
      expect(logs.retention(entry, policy, 'UNKNOWN').decision).toBe('REVIEW');
      expect(logs.retention(entry, policy, 'LEGAL_HOLD').decision).toBe('RESTRICT');
      expect(logs.retention(entry, policy, 'OPEN_CASE').decision).toBe('RESTRICT');
      expect(logs.retention(entry, { ...policy, personalDataReview: 'PENDING' }, 'CLEAR').decision).toBe('REVIEW');
      const covered = { ...policy, personalDataReview: 'COVERED' } as const;
      expect(logs.retention(entry, covered, 'CLEAR').decision).toBe('REVIEW');
      expect(logs.retention(entry, { ...covered, personalDataMinimumDays: days + 1 }, 'CLEAR').decision).toBe('REVIEW');
      expect(logs.retention(entry, { ...covered, personalDataMinimumDays: days }, 'CLEAR').decision).toBe('ELIGIBLE');
      expect(logs.retention(entry, { ...policy, days: Number.MAX_SAFE_INTEGER }, 'CLEAR').decision).toBe('REVIEW');
      expect(logs.retention(entry, rule(event.stream, 0), 'CLEAR').decision).toBe('REVIEW');
      if (event.stream !== 'business') {
        expect(logs.retention(entry, rule(event.stream, days - 1), 'CLEAR').decision).toBe('REVIEW');
      } else {
        expect(logs.retention(entry, { ...policy, deletionOwner: 'PRIVACY' }, 'CLEAR').decision).toBe('REVIEW');
      }
      expect(() => logs.retention({ ...entry, time: '2020-01-01T00:00:00Z' }, policy, 'CLEAR')).toThrow();
    }
  });

  it('preserves minimised evidence across invitation, checkout, withdrawal and erasure in an isolated restore', () => {
    const logs = createObservability(settings);
    const visitor = { ...actor, role: 'visitor', principal: 'synthetic-visitor' };
    const invitation = logs.append(visitor, {
      ...business, app: 'visitor', action: 'INVITATION', before: 'NONE', after: 'INVITED',
    });
    const checkout = logs.append(visitor, {
      ...business, app: 'visitor', eventId: 'checkout', action: 'CHECKOUT', before: 'CHECKED_IN', after: 'CHECKED_OUT',
    }, invitation.head);
    const withdrawn = logs.append(visitor, {
      ...audit, app: 'visitor', action: 'CONSENT_CHANGE', resourceId: visitor.principal,
      reason: 'CONSENT', before: 'ACCEPTED', after: 'WITHDRAWN',
    });
    const erased = logs.append(actor, {
      ...audit, eventId: 'erased', action: 'ERASE', resourceId: visitor.principal, after: 'ERASED',
    }, withdrawn.head);
    expect(logs.verify(actor, 'business', [invitation.entry, checkout.entry], checkout.head)).toBe(true);
    expect(logs.verify(actor, 'audit', [withdrawn.entry, erased.entry], erased.head)).toBe(true);
    const stale = logs.erasureIndex(actor, []);
    const current = logs.erasureIndex(actor, [visitor.principal, visitor.principal]);
    expect(current.subjects).toHaveLength(1);
    expect(JSON.stringify(current)).not.toContain(visitor.principal);
    const restored = createObservability({ ...settings, region: 'asia-south2' });
    const changedRole = { ...visitor, resource: 'new-duty', role: 'employee' };
    expect(restored.mayRestore(changedRole, visitor.principal, current, current.digest)).toBe(false);
    expect(restored.mayRestore(actor, 'unrelated-person', current, current.digest)).toBe(true);
    expect(restored.mayRestore(actor, visitor.principal, stale, current.digest)).toBe(false);
    expect(restored.mayRestore({ ...actor, tenant: 'other' }, 'other', current, current.digest)).toBe(false);
    expect(restored.mayRestore(actor, visitor.principal, { ...current, subjects: [] }, current.digest)).toBe(false);
    const forged = { ...current, subjects: [{ toJSON: () => current.subjects[0] }] } as unknown as ErasureIndex;
    expect(restored.mayRestore(actor, visitor.principal, forged, current.digest)).toBe(false);
  });
});
