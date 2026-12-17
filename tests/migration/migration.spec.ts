import { describe, expect, it } from 'vitest';
import { rehearsal } from './cutover.ts';
import { invitationPlan, onboardingFixture, planImport, type Change, type Cohort, type Row } from './import.ts';
import { criteria, emergencyAudience, evaluate, type Observation } from './stability.ts';

const scope: Cohort = { tenant: 'tenant-a', campus: 'campus-a', cohort: 'pilot-a' };
const otherScopes = [{ ...scope, tenant: 'tenant-b' }, { ...scope, campus: 'campus-b' }, { ...scope, cohort: 'other' }];
const inventory: Row[] = [
  { kind: 'tenant', id: scope.tenant }, { kind: 'outlet', id: 'cafe' },
  { kind: 'user', id: 'leaver', sessions: ['session-1', 'session-2'], invitations: ['guest-1', 'guest-2'],
    wallet: 'wallet-1', bay: 'bay-1', voucher: 'voucher-1' },
  { kind: 'user', id: 'remaining', sessions: ['session-3'], invitations: [] },
  { kind: 'credential', id: 'opaque-account-ref', user: 'leaver' },
  { kind: 'permission', id: 'access-1', user: 'leaver', active: true },
  { kind: 'history', id: 'history-1', user: 'leaver', event: 'old-booking-created' },
  { kind: 'payment', id: 'paid-1', user: 'leaver', amount: 12450 },
  { kind: 'booking', id: 'old-1', unit: 'court-am', user: 'leaver', state: 'CONFIRMED',
    payment: 'paid-1', voucher: 'voucher-1' },
  { kind: 'permission', id: 'access-2', user: 'remaining', active: true },
];
const feed = inventory.map((row, index): Change => ({ row, scope, sequence: index + 1 }));
const source = planImport(scope, feed).report;
const campus = () => rehearsal(scope, feed, ['court-am', 'court-pm', 'court-evening']);
const admission = { source, legacyDenialVerified: true, approvalRef: 'synthetic-pilot-review',
  dedicated: ['court-pm'], blockedInLegacy: ['court-pm'] };

describe('legacy import and W-08 onboarding', () => {
  it('maps a stable existing credential without re-enrolment and accepts an overlapping final delta once', () => {
    const initial = planImport(scope, feed.slice(0, 7));
    const final = planImport(scope, [...feed.slice(0, 7), ...feed.slice(5)]);
    expect(final.report).toEqual(source);
    expect(source).toMatchObject({
      watermark: 10, activeGrants: 2, verifiedPaise: 12450,
      counts: { tenant: 1, user: 2, permission: 2, outlet: 1, credential: 1, history: 1, payment: 1, booking: 1 },
    });
    expect(final.resolveCredential(scope, 'opaque-account-ref')).toEqual(initial.resolveCredential(scope, 'opaque-account-ref'));
    expect(() => final.resolveCredential(scope, 'missing')).toThrow('UNMAPPED_CREDENTIAL');
    const delta: Change = { scope, sequence: 11,
      row: { kind: 'permission', id: 'access-1', user: 'leaver', active: false } };
    const revoked = planImport(scope, [...feed, delta]);
    expect(revoked.report).toMatchObject({ activeGrants: 1, verifiedPaise: 12450, counts: source.counts });
    expect(revoked.report.checksum).not.toBe(source.checksum);
    const sim = rehearsal(scope, [...feed, delta], ['court-am']);
    expect(sim.access(scope, 'LEGACY', 'leaver').allowed).toBe(false);
    expect(sim.access(scope, 'PLATFORM', 'remaining').allowed).toBe(true);
  });

  it('blocks missing, changed or inconsistent inputs, including duplicate payments and protected units', () => {
    expect(() => planImport(scope, [feed[0], feed[2]])).toThrow('MISSED_DELTA');
    expect(() => planImport(scope, [...feed, { ...feed[1], sequence: 1 }])).toThrow('CHANGED_REPLAY');
    const append = (row: Row) => planImport(scope, [...feed, { scope, sequence: 11, row }]);
    expect(() => append({ kind: 'payment', user: 'leaver', id: 'paid-1', amount: 10 })).toThrow('CONFLICTING_RECORD');
    expect(() => append({ kind: 'credential', user: 'foreign', id: 'orphan' })).toThrow('UNMAPPED_PERSON');
    expect(() => append({ kind: 'booking', user: 'remaining', id: 'other', state: 'CONFIRMED', unit: 'court-am' }))
      .toThrow('DOUBLE_BOOKING');
    expect(() => append({ kind: 'booking', user: 'remaining', id: 'other', state: 'CONFIRMED',
      unit: 'court-pm', payment: 'paid-1' })).toThrow('UNMATCHED_PAYMENT');
    const changed = planImport(scope, feed.map(item => item.row.kind === 'history'
      ? { ...item, row: { ...item.row, event: 'different' } } : item));
    expect(changed.report.counts).toEqual(source.counts);
    expect(() => campus().admit(scope, { ...admission, source: changed.report })).toThrow('IMPORT_MISMATCH');
  });

  it('plans 3,988 unique invitations from 4,000 rows after 12 issues, then rehearses correction and code-only slots', () => {
    const batch = onboardingFixture();
    if (batch.source.kind !== 'BULK') throw new Error('Expected bulk fixture');
    expect(batch.source.rows).toHaveLength(4000);
    const preview = invitationPlan(scope, batch);
    expect(preview.issues).toEqual(Array.from({ length: 12 }, (_, i) => 333 * (i + 1)));
    expect(preview.invitations.size).toBe(3988);
    expect(invitationPlan(scope, batch).invitations).toEqual(preview.invitations);
    for (const index of preview.issues) batch.source.rows[index - 1].workEmail = 'corrected-' + index + '@example.invalid';
    expect(invitationPlan(scope, batch).invitations.size).toBe(4000);
    batch.source.rows[1] = batch.source.rows[0];
    expect(invitationPlan(scope, batch).issues).toEqual([2]);
    expect(invitationPlan(scope, { batchRef: 'codes', source: { kind: 'CODES', count: 4000 } }))
      .toEqual({ issues: [], invitations: new Set(), codeSlots: 4000 });
  });
});

describe('W-10, W-18 and W-22 cutover, departure and reversal', () => {
  it.each(otherScopes)('rejects import, access, write and case actions outside the selected scope %j', (other) => {
    const sim = campus();
    expect(() => planImport(scope, [{ ...feed[0], scope: other }])).toThrow('OUT_OF_SCOPE');
    expect(() => planImport(scope, feed).resolveCredential(other, 'opaque-account-ref')).toThrow('OUT_OF_SCOPE');
    expect(() => sim.admit(other, admission)).toThrow('OUT_OF_SCOPE');
    expect(() => sim.showBooking(other, 'old-1')).toThrow('OUT_OF_SCOPE');
    expect(() => sim.hold({ ...sim.lease(scope), scope: other }, 'court-pm', 'leaver')).toThrow('OUT_OF_SCOPE');
    expect(() => sim.depart(other, 'leaver', 'API')).toThrow('OUT_OF_SCOPE');
    expect(() => sim.confirmCase(other, 'LEGACY', 'old-1', 'REFUND', 'verified', 'ref')).toThrow('OUT_OF_SCOPE');
    expect(sim.access(scope, 'LEGACY', 'leaver').allowed).toBe(true);
  });

  it('fences the old route, protects existing claims and allows only original-owner fulfilment once', () => {
    const sim = campus();
    const stale = sim.lease(scope);
    expect(() => sim.admit(scope, { ...admission, legacyDenialVerified: false })).toThrow('ADMISSION_BLOCKED');
    expect(() => sim.admit(scope, { ...admission, blockedInLegacy: [] })).toThrow('WRITER_CONFLICT');
    expect(() => sim.admit(scope, { ...admission, dedicated: ['court-am'], blockedInLegacy: ['court-am'] }))
      .toThrow('PROTECTED_INVENTORY');
    sim.admit(scope, admission);
    const platform = sim.lease(scope);
    const legacy = sim.lease(scope, 'court-am');
    expect(() => sim.hold(stale, 'court-pm', 'leaver')).toThrow('FENCED');
    expect(() => sim.hold(legacy, 'court-pm', 'leaver')).toThrow('WRONG_WRITER');
    expect(() => sim.hold(platform, 'court-evening', 'leaver')).toThrow('WRONG_WRITER');
    expect(() => sim.hold(legacy, 'court-am', 'remaining')).toThrow('OCCUPIED');
    const original = sim.showBooking(scope, 'old-1');
    expect(original).toMatchObject({ owner: 'LEGACY', readOnly: true, state: 'CONFIRMED' });
    original.state = 'CANCELLED';
    expect(() => sim.fulfil(platform, 'old-1')).toThrow('WRONG_WRITER');
    sim.fulfil(legacy, 'old-1');
    expect(sim.showBooking(scope, 'old-1').state).toBe('FULFILLED');
    expect(() => sim.fulfil(legacy, 'old-1')).toThrow('NOT_FULFILLABLE');
  });

  it('replays departure with no legacy booking API, protects capacity until all three obligations close', () => {
    const sim = campus();
    sim.admit(scope, admission);
    const platform = sim.lease(scope);
    const old = sim.lease(scope, 'court-am');
    sim.hold(platform, 'court-pm', 'leaver');
    expect(sim.access(scope, 'PLATFORM', 'leaver').account).toMatchObject(inventory[2]);
    sim.depart(scope, 'leaver', 'OPERATOR');
    sim.depart(scope, 'leaver', 'OPERATOR');
    for (const system of ['LEGACY', 'PLATFORM'] as const) {
      expect(sim.access(scope, system, 'leaver')).toEqual({ system, allowed: false, account: undefined });
      expect(sim.access(scope, system, 'remaining').allowed).toBe(true);
    }
    const { obligations } = sim.reconcile(scope);
    expect(obligations.map(c => c.action)).toEqual(['CANCEL', 'REFUND', 'VOUCHER']);
    expect(obligations.every(c => c.owner === 'LEGACY' && c.channel === 'OPERATOR')).toBe(true);
    expect(() => sim.hold(platform, 'court-pm', 'leaver')).toThrow('REVOKED');
    sim.hold(platform, 'court-pm', 'remaining');
    expect(() => sim.fulfil(old, 'old-1')).toThrow('NOT_FULFILLABLE');
    expect(() => sim.confirmCase(scope, 'PLATFORM', 'old-1', 'REFUND', 'verified', 'bad')).toThrow('WRONG_OWNER');
    expect(() => sim.confirmCase(scope, 'LEGACY', 'old-1', 'REFUND', 'verified', 'premature')).toThrow('ACK_REQUIRED');
    for (const { action } of obligations) {
      sim.confirmCase(scope, 'LEGACY', 'old-1', action, 'acknowledged', 'ack-' + action);
      expect(() => sim.hold(old, 'court-am', 'remaining')).toThrow('OCCUPIED');
      for (let retry = 0; retry < 2; retry++) sim.confirmCase(scope, 'LEGACY', 'old-1', action, 'verified', 'verified-' + action);
    }
    expect(sim.showBooking(scope, 'old-1').state).toBe('CANCELLED');
    expect(() => sim.confirmCase(scope, 'LEGACY', 'old-1', 'REFUND', 'verified', 'other')).toThrow('RECEIPT_CONFLICT');
    sim.hold(old, 'court-am', 'remaining');
    expect(sim.reconcile(scope).paymentCount).toBe(1);
  });

  it.each(['FINANCE', 'REVOCATION', 'CRITICAL_JOURNEY', 'OWNERSHIP'] as const)(
    'fences on %s, reconciles a delayed payment, reapplies erasure, preserves open cases and requires a retest', (cause) => {
      const sim = campus();
      sim.admit(scope, admission);
      const lease = sim.lease(scope);
      sim.submit(lease, 'paid-2', 7550);
      sim.hold(lease, 'court-pm', 'remaining');
      const checkpoint = sim.pause(scope, cause);
      expect(() => sim.submit(lease, 'third', 2)).toThrow('FENCED');
      expect(() => sim.rollback(scope, checkpoint)).toThrow('PENDING_WORK');
      sim.release(scope, 'PLATFORM', 'court-pm', 'remaining');
      expect(() => sim.receive(scope, 'paid-2', 100)).toThrow('UNMATCHED_RECEIPT');
      sim.receive(scope, 'paid-2', 7550);
      sim.receive(scope, 'paid-2', 7550);
      sim.depart(scope, 'leaver', 'API');
      sim.erase(scope, 'leaver');
      expect(() => sim.rollback(scope, checkpoint)).toThrow('STALE_CHECKPOINT');
      const reviewed = sim.reconcile(scope);
      expect(() => sim.rollback(scope, { ...reviewed, verifiedPaise: 12450 })).toThrow('STALE_CHECKPOINT');
      expect(() => sim.rollback(scope, { ...reviewed, inventory: [] })).toThrow('STALE_CHECKPOINT');
      const restored = sim.rollback(scope, reviewed);
      expect(restored).toMatchObject({
        route: 'LEGACY', failure: cause, verifiedPaise: 20000, paymentCount: 2, denied: ['leaver'], erased: ['leaver'],
        history: checkpoint.history, ledger: reviewed.ledger, pendingPayments: 0,
      });
      expect(restored.inventory.every(unit => unit.writer === 'LEGACY')).toBe(true);
      expect(restored.obligations).toHaveLength(3);
      expect(sim.access(scope, 'LEGACY', 'leaver').allowed).toBe(false);
      expect(sim.access(scope, 'LEGACY', 'remaining').allowed).toBe(true);
      expect(() => sim.hold(sim.lease(scope), 'court-am', 'remaining')).toThrow('OCCUPIED');
      expect(() => sim.hold(lease, 'court-pm', 'remaining')).toThrow('FENCED');
      expect(() => sim.admit(scope, admission)).toThrow('APPROVAL_REQUIRED');
      expect(() => sim.admit(scope, { ...admission, retestRef: 'valid-retest' })).toThrow('APPROVAL_REQUIRED');
      expect(() => sim.admit(scope, { ...admission, approvalRef: 'fresh-signoff' })).toThrow('APPROVAL_REQUIRED');
      sim.admit(scope, { ...admission, retestRef: 'verified-retest', approvalRef: 'fresh-signoff' });
      expect(() => sim.hold(lease, 'court-pm', 'remaining')).toThrow('FENCED');
    });
});

describe('parallel-campus coverage and expansion evidence', () => {
  const calendar = { first: '2027-01-04', through: '2027-01-11', holidays: ['2027-01-08'] };
  const dates = ['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-11'];
  function observations(input = dates): Observation[] {
    return input.map(date => ({
      date, scope, carriedPaise: 0,
      checks: Object.fromEntries(criteria.map(check => [check, true])) as Observation['checks'],
    }));
  }

  it('counts five business days across a holiday and weekend, retaining a documented balance and requiring sign-off', () => {
    const days = observations();
    days[2].carriedPaise = 1200;
    days[2].balanceCase = 'finance-exception';
    const result = evaluate(scope, calendar, days);
    expect(result).toMatchObject({ streak: 5, ready: true, canExpand: false });
    const approval = { scope, evidence: result.evidence, rmzRef: 'synthetic-approval' };
    expect(evaluate(scope, calendar, days, approval).canExpand).toBe(true);
    expect(() => evaluate(scope, calendar, days, { ...approval, scope: otherScopes[0] })).toThrow('OUT_OF_SCOPE');
    days[2].carriedPaise++;
    expect(evaluate(scope, calendar, days, approval).canExpand).toBe(false);
    delete days[2].balanceCase;
    expect(evaluate(scope, calendar, days)).toMatchObject({ streak: 0, awaitingCorrection: dates[2] });
  });

  it('requires every §11.2 check and rejects missing, duplicated, foreign or non-business-day evidence', () => {
    for (const criterion of criteria) {
      const days = observations();
      days[0].checks[criterion] = false;
      expect(evaluate(scope, calendar, days)).toMatchObject({ streak: 0, awaitingCorrection: dates[0], ready: false });
    }
    const days = observations();
    expect(evaluate(scope, calendar, days.filter(row => row.date !== dates[2])))
      .toMatchObject({ streak: 2, missing: [dates[2]], ready: false });
    for (const date of [dates[0], '2027-01-08', '2027-01-09', '2027-01-12']) {
      expect(() => evaluate(scope, calendar, [...days, { ...days[0], date }])).toThrow('INVALID_OBSERVATION');
    }
    days[0].scope = otherScopes[1];
    expect(() => evaluate(scope, calendar, days)).toThrow('OUT_OF_SCOPE');
  });

  it('restarts at the verified correction after a material failure, without counting earlier days', () => {
    const days = observations([...dates, '2027-01-12', '2027-01-13', '2027-01-14']);
    const extended = { ...calendar, through: '2027-01-14' };
    days[2].checks.dailyClose = false;
    days[3].verifiedCorrection = { failureDate: dates[0], evidenceRef: 'wrong-review' };
    expect(evaluate(scope, extended, days).streak).toBe(0);
    days[3].verifiedCorrection = { failureDate: dates[2], evidenceRef: 'corrected-and-retested' };
    expect(evaluate(scope, extended, days)).toMatchObject({ streak: 5, ready: true, canExpand: false });
  });

  it('includes active guests and legacy and pilot employees exactly once on the selected campus', () => {
    const base = { tenant: scope.tenant, campus: scope.campus, active: true };
    const actual = emergencyAudience(scope.campus, [
      { ...base, subject: 'both', source: 'PLATFORM' }, { ...base, subject: 'both', source: 'LEGACY' },
      { ...base, subject: 'old', source: 'LEGACY' }, { ...base, subject: 'new', source: 'PLATFORM' },
      { ...base, subject: 'guest', source: 'VISITOR' }, { ...base, subject: 'old', tenant: 'tenant-b', source: 'LEGACY' },
      { ...base, subject: 'left', active: false, source: 'VISITOR' },
      { ...base, subject: 'foreign', campus: 'campus-b', source: 'LEGACY' },
    ]);
    expect(actual).toEqual(new Set([['tenant-a', 'both'], ['tenant-a', 'old'], ['tenant-a', 'new'],
      ['tenant-a', 'guest'], ['tenant-b', 'old']].map(pair => JSON.stringify(pair))));
  });
});
