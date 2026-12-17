import { isDeepStrictEqual } from 'node:util';
import { id, paise } from '@rmz/contracts/core';
import { check, digest, planImport, sameScope, type Change, type Cohort, type ImportPlan, type Row } from './import.ts';

type Writer = 'LEGACY' | 'PLATFORM';
type Lease = { scope: Cohort; writer: Writer; epoch: number };
type Booking = Extract<Row, { kind: 'booking' }>;
type Person = Extract<Row, { kind: 'user' }>;
type Obligation = 'CANCEL' | 'REFUND' | 'VOUCHER';
type Case = { action: Obligation; booking: string; owner: 'LEGACY'; channel: 'API' | 'OPERATOR';
  acknowledged?: string; verified?: string };
type Admission = {
  source: ImportPlan['report'];
  legacyDenialVerified: boolean;
  approvalRef: string;
  retestRef?: string;
  // Each unit denotes a specific physical capacity and time interval.
  dedicated: string[];
  blockedInLegacy: string[];
};
type Failure = 'CRITICAL_JOURNEY' | 'REVOCATION' | 'FINANCE' | 'OWNERSHIP';

function unique(values: readonly string[]) {
  check(new Set(values).size === values.length && values.every(value => id.safeParse(value).success), 'INVALID_UNITS');
  return new Set(values);
}

// In-memory model of one selected cohort. Cross-system receipts are injected
// evidence in this rehearsal. No provider calls, authentication or real writes.
export function rehearsal(target: Cohort, feed: readonly Change[], units: readonly string[]) {
  const { report, rows } = planImport(target, feed);
  const scope = report.scope;
  const scoped = (request: Cohort) => sameScope(scope, request);
  const capacity = unique(units);
  const original = rows.filter((row): row is Person => row.kind === 'user');
  const active = new Set(rows.flatMap(row => row.kind === 'permission' && row.active ? [row.user] : []));
  const roster = () => new Map(original.map(row => [row.id, structuredClone(row)]));
  const people = { PLATFORM: roster(), LEGACY: roster() };
  const bookings = new Map<string, Booking>();
  const payments = new Map<string, number>();
  for (const row of rows) {
    if (row.kind === 'payment') payments.set(row.id, row.amount);
    if (row.kind === 'booking') {
      check(capacity.has(row.unit), 'UNKNOWN_UNIT');
      bookings.set(row.id, row);
    }
  }
  const holds = new Map<string, string>();
  const pending = new Map<string, number>();
  const denied = new Set<string>();
  const erased = new Set<string>();
  const cases = new Map<string, Case>();
  const history = rows.filter(row => row.kind === 'history');
  let dedicated = new Set<string>();
  let route: Writer | 'PAUSED' = 'LEGACY';
  let epoch = 0;
  let failure: Failure | undefined;
  const approvals = new Set<string>();

  function booking(ref: string) {
    const row = bookings.get(ref);
    check(row, 'MISSING_BOOKING');
    return row;
  }
  function occupied(unit: string) {
    return holds.has(unit) || [...bookings.values()].some(b => b.unit === unit && b.state === 'CONFIRMED');
  }
  function writer(unit: string) {
    check(capacity.has(unit), 'UNKNOWN_UNIT');
    return dedicated.has(unit) ? 'PLATFORM' : 'LEGACY';
  }
  function fence(lease: Lease) {
    scoped(lease.scope);
    check(route !== 'PAUSED' && lease.epoch === epoch, 'FENCED');
  }
  function reconcile(request: Cohort) {
    scoped(request);
    const verifiedPaise = [...payments.values()].reduce((sum, amount) => sum + amount, 0);
    check(Number.isSafeInteger(verifiedPaise), 'OVERFLOW');
    return {
      scope: structuredClone(scope), epoch, route, failure, watermark: report.watermark, source: report.checksum,
      verifiedPaise, paymentCount: payments.size, ledger: digest([...payments]), pendingPayments: pending.size,
      inventory: [...capacity].sort().map(unit => ({ unit, writer: writer(unit), occupied: occupied(unit) })),
      obligations: structuredClone([...cases.values()]), denied: [...denied].sort(), erased: [...erased].sort(),
      history: digest(history), bookingStates: digest([...bookings]),
    };
  }

  return {
    reconcile,
    admit(request: Cohort, evidence: Admission) {
      scoped(request);
      check(route === 'LEGACY' && evidence.legacyDenialVerified === true, 'ADMISSION_BLOCKED');
      check(id.safeParse(evidence.approvalRef).success && !approvals.has(evidence.approvalRef) &&
        (!failure || id.safeParse(evidence.retestRef).success),
        'APPROVAL_REQUIRED');
      check(isDeepStrictEqual(evidence.source, report), 'IMPORT_MISMATCH');
      const intended = unique(evidence.dedicated);
      const blocked = unique(evidence.blockedInLegacy);
      check(intended.size > 0 && isDeepStrictEqual(intended, blocked), 'WRITER_CONFLICT');
      for (const unit of intended) check(capacity.has(unit) && !occupied(unit), 'PROTECTED_INVENTORY');
      approvals.add(evidence.approvalRef);
      dedicated = intended;
      route = 'PLATFORM';
      epoch++;
      failure = undefined;
    },
    lease(request: Cohort, unit?: string): Lease {
      scoped(request);
      check(route !== 'PAUSED', 'FENCED');
      return { scope: structuredClone(scope), writer: unit ? writer(unit) : route, epoch };
    },
    hold(lease: Lease, unit: string, user: string) {
      fence(lease);
      check(lease.writer === writer(unit), 'WRONG_WRITER');
      check(active.has(user) && people[lease.writer].has(user) && !denied.has(user), 'REVOKED');
      check(!occupied(unit), 'OCCUPIED');
      holds.set(unit, user);
    },
    release(request: Cohort, owner: Writer, unit: string, user: string) {
      scoped(request);
      check(writer(unit) === owner && holds.get(unit) === user, 'WRONG_OWNER');
      holds.delete(unit);
    },
    // A late verified receipt is valid only for a known, already submitted payment.
    submit(lease: Lease, payment: string, amount: number) {
      fence(lease);
      check(lease.writer === route && id.safeParse(payment).success && paise.safeParse(amount).success, 'WRONG_WRITER');
      const known = payments.get(payment) ?? pending.get(payment);
      if (known !== undefined) check(known === amount, 'PAYMENT_CONFLICT');
      else pending.set(payment, amount);
    },
    receive(request: Cohort, payment: string, amount: number) {
      scoped(request);
      check((payments.get(payment) ?? pending.get(payment)) === amount && paise.safeParse(amount).success, 'UNMATCHED_RECEIPT');
      payments.set(payment, amount);
      pending.delete(payment);
    },
    showBooking(request: Cohort, ref: string) {
      scoped(request);
      return { ...booking(ref), owner: 'LEGACY' as const, readOnly: true };
    },
    fulfil(lease: Lease, ref: string) {
      fence(lease);
      const row = booking(ref);
      check(lease.writer === 'LEGACY', 'WRONG_WRITER');
      check(row.state === 'CONFIRMED' && active.has(row.user) && !denied.has(row.user), 'NOT_FULFILLABLE');
      row.state = 'FULFILLED';
    },
    access(request: Cohort, system: Writer, user: string) {
      scoped(request);
      const person = people[system].get(user);
      const allowed = Boolean(person && active.has(user) && !denied.has(user));
      return { system, allowed, account: allowed ? structuredClone(person) : undefined };
    },
    depart(request: Cohort, user: string, channel: Case['channel']) {
      scoped(request);
      if (denied.has(user)) return;
      check(people.LEGACY.has(user) && people.PLATFORM.has(user), 'MISSING_USER');
      denied.add(user); // Both ingress paths consult this synchronously, independently of delayed events.
      people.LEGACY.delete(user);
      people.PLATFORM.delete(user);
      for (const [unit, owner] of holds) if (owner === user) holds.delete(unit);
      for (const row of bookings.values()) {
        if (row.user !== user || row.state !== 'CONFIRMED') continue;
        const actions: Obligation[] = ['CANCEL'];
        if (row.payment) actions.push('REFUND');
        if (row.voucher) actions.push('VOUCHER');
        for (const action of actions) {
          cases.set(JSON.stringify([row.id, action]), { action, booking: row.id, owner: 'LEGACY', channel });
        }
      }
    },
    erase(request: Cohort, user: string) {
      scoped(request);
      check(denied.has(user), 'REVOKE_FIRST');
      erased.add(user);
    },
    confirmCase(request: Cohort, owner: Writer, ref: string, action: Obligation,
      step: 'acknowledged' | 'verified', evidenceRef: string) {
      scoped(request);
      const item = cases.get(JSON.stringify([ref, action]));
      check(item && item.owner === owner && id.safeParse(evidenceRef).success, 'WRONG_OWNER');
      check(step === 'acknowledged' || item.acknowledged, 'ACK_REQUIRED');
      check(!item[step] || item[step] === evidenceRef, 'RECEIPT_CONFLICT');
      item[step] = evidenceRef;
      if ([...cases.values()].every(c => c.booking !== ref || c.verified)) booking(ref).state = 'CANCELLED';
    },
    pause(request: Cohort, cause: Failure) {
      scoped(request);
      check(route === 'PLATFORM', 'NOT_PILOT');
      route = 'PAUSED';
      failure = cause;
      epoch++;
      return reconcile(scope);
    },
    rollback(request: Cohort, comparison: ReturnType<typeof reconcile>) {
      scoped(request);
      check(route === 'PAUSED', 'NOT_FENCED');
      check(!pending.size && !holds.size, 'PENDING_WORK');
      check(isDeepStrictEqual(reconcile(scope), comparison), 'STALE_CHECKPOINT');
      // Model restoring the old roster. Apply denials and tombstones first.
      const restored = roster();
      for (const user of denied) restored.delete(user);
      for (const user of erased) restored.delete(user);
      people.LEGACY = restored;
      dedicated.clear();
      epoch++;
      route = 'LEGACY';
      return reconcile(scope);
    },
  };
}
