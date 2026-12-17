import { isDeepStrictEqual } from 'node:util';
import type { Authority, Input, Output } from '@rmz/contracts';
import { instant } from '@rmz/contracts/core';
import { available, Ledger } from './ledger.ts';
import {
  amount, expectVersion, find, key, payer, ref, requireState, share, sourceOwner, uid, validId,
  type Attempt, type Bill, type Refund, type Source, type SourceRef, type Verification,
} from './model.ts';

export class Funding extends Ledger {
  source(reference: SourceRef) {
    requireState(this.options.source, 'UNAVAILABLE');
    const { sourceType, sourceId } = reference;
    const row = find(this.options.source(this.scope, { sourceType, sourceId }));
    requireState(row.tenant === this.scope.tenant && row.campus === this.scope.campus &&
      ref(row) === ref(reference), 'FORBIDDEN');
    requireState(!row.employmentId || !this.s.endedEmployments.has(key(row.payerId, row.employmentId)), 'FORBIDDEN');
    return structuredClone(row);
  }

  access(a: Authority, s: Source) {
    requireState(payer(a, s) || sourceOwner(a, s), 'FORBIDDEN');
  }

  read(a: Authority, id: string) {
    const b = find(this.s.bills.get(id));
    this.access(a, b.source);
    const current = this.source(b.source);
    this.access(a, current);
    requireState(current.obligationId === b.source.obligationId);
    // Mobility owns the final price. A replay cannot reprice a charge or
    // turn a prepaid hold into a postpaid session by dropping its deadline.
    if (current.sourceType === 'EV') {
      requireState(current.grossPaise === b.source.grossPaise && current.accountId === b.source.accountId &&
        (current.outstandingOnly || current.expiresAt === b.source.expiresAt) &&
        isDeepStrictEqual(current.evMeter, b.source.evMeter));
    }
    return b;
  }

  // Expiring a hold does not erase the original payer's receipt. This is
  // strictly for history, never for opening a bill or choosing a new rail.
  history(a: Authority, id: string) {
    if (!this.options.employeeCheckout || a.role !== 'employee') return this.read(a, id);
    const b = this.s.bills.get(id);
    requireState(b, 'FORBIDDEN');
    const s = b.source;
    requireState(this.options.employeeCheckout.active(a) && payer(a, s) &&
      (!s.employmentId || !this.s.endedEmployments.has(key(s.payerId, s.employmentId))), 'FORBIDDEN');
    return b;
  }

  eventEvidence(registrationId: string) {
    const id = find(this.s.refs.get(ref({ sourceType: 'EVENT', sourceId: registrationId })));
    const b = find(this.s.bills.get(id));
    const { intent, payout } = b;
    const t = find(b.terms);
    requireState(t.partnerKind === 'ORGANISER' && (intent.receiptId ||
      ['REVERSING', 'REVERSED'].includes(intent.status)));
    const receipt: NonNullable<Output<'getOrganiserEventSales'>['items'][number]['receipt']> = {
      obligationId: id, discountPaise: intent.discountPaise, benefitPaise: intent.benefitPaise,
      cashPaise: intent.cashDuePaise, terms: {
        termsId: t.termsId, version: t.version, effectiveAt: t.effectiveAt,
        partnerShareBps: t.partnerShareBps, dueBasis: t.dueBasis, delayDays: t.delayDays,
      },
      refundedCashPaise: this.appliedRefunds(b).reduce((n, r) => n + (r.status === 'REVERSED' ? r.cashPaise : 0), 0),
      partnerPayablePaise: payout?.payablePaise ?? 0, dueAt: payout?.dueAt ?? null,
      settledAt: payout?.settledAt ?? null, payoutId: payout?.payoutId ?? null,
    };
    const saleAt = intent.cashDuePaise === 0 ? b.openedAt : find(b.ledger.find(l =>
      l.debitAccount === 'gateway' && this.s.captures.get(key(b.source.accountId, l.referenceId)) ===
      intent.latestAttempt?.attemptId)).postedAt;
    return { intent, receipt, saleAt };
  }

  issue(input: Input<'issueVoucher'>) {
    const { issuanceId, ...fields } = input;
    const kind = this.options.approveVoucher?.(this.scope, input);
    requireState(kind, 'FORBIDDEN');
    requireState(Date.parse(input.validFrom) < Date.parse(input.expiresAt) && Date.parse(input.expiresAt) > this.now, 'EXPIRED');
    const duplicate = this.s.issued.get(issuanceId);
    if (duplicate) {
      const prior = find(this.s.vouchers.get(duplicate)).value;
      const { version: _v, voucherId: _id, ...original } = prior;
      requireState(JSON.stringify(original) === JSON.stringify(fields));
      return prior;
    }
    const value = { ...fields, voucherId: uid(), version: 1 };
    this.s.vouchers.set(value.voucherId, { value, remaining: input.maxUses, reimbursed: kind === 'REIMBURSED' });
    this.s.issued.set(issuanceId, value.voucherId);
    return value;
  }

  eligible(v: Output<'issueVoucher'>, s: Pick<Source, 'payerRole' | 'payerId' | 'resourceId' | 'sourceType'>) {
    return s.payerRole === 'employee' && v.beneficiaryId === s.payerId && v.resourceId === s.resourceId &&
      s.sourceType === v.useFor && Date.parse(v.validFrom) <= this.now && this.now < Date.parse(v.expiresAt) &&
      this.options.onSchedule?.(this.scope, v.scheduleId, this.at) === true;
  }

  vouchers(a: Authority, source?: Source) {
    return [...this.s.vouchers.values()].filter(v => v.remaining && this.eligible(v.value, source ?? {
      payerRole: 'employee', payerId: a.principal, resourceId: a.resource, sourceType: v.value.useFor,
    })).map(({ value: { beneficiaryId: _person, ...v }, remaining }) => ({ ...v, remainingUses: remaining }));
  }

  balance(person: string) { return this.s.points.get(person) ?? 0; }

  reserve(b: Bill) {
    if (b.reserved) return;
    if (b.voucherId) {
      const v = find(this.s.vouchers.get(b.voucherId));
      requireState(this.eligible(v.value, b.source) && v.remaining > 0);
      v.remaining--;
      v.value.version++;
    }
    const person = b.source.payerId;
    if (b.points > 0) {
      requireState(b.points <= this.balance(person));
      this.s.points.set(person, this.balance(person) - b.points);
    }
    b.reserved = true;
  }

  release(b: Bill) {
    if (!b.reserved) return;
    b.reserved = false;
    if (b.voucherId) {
      const v = find(this.s.vouchers.get(b.voucherId));
      if (this.now < Date.parse(v.value.expiresAt)) {
        v.remaining++;
        v.value.version++;
      } else {
        this.raise(key('expired', b.intent.obligationId), b, 'UNEXPLAINED',
          b.intent.discountPaise + b.intent.benefitPaise - b.points * (b.source.paisePerPoint ?? 0));
      }
    }
    const id = b.source.payerId;
    this.s.points.set(id, this.balance(id) + b.points - b.earned);
  }

  open(input: Input<'createPaymentIntent'>, a: Authority) {
    const source = this.source(input);
    this.access(a, source);
    if (source.obligationId !== undefined) {
      requireState(source.sourceType === 'PARKING' || source.sourceType === 'EV', 'FORBIDDEN');
      validId(source.obligationId);
    }
    const prior = this.s.refs.get(ref(input));
    const points = input.pointsToSpend ?? 0;
    if (prior) {
      const b = this.read(a, prior);
      requireState((!source.obligationId || source.obligationId === prior) &&
        b.voucherId === input.voucherId && points === b.points);
      return b.intent;
    }
    requireState(!source.outstandingOnly && this.live(source), 'EXPIRED');
    const { sourceId, sourceType, partnerId } = source;
    if (source.evMeter) {
      const m = source.evMeter;
      requireState(sourceType === 'EV' && source.obligationId && !source.expiresAt && source.payerRole === 'employee',
        'FORBIDDEN');
      validId(m.providerSessionId);
      validId(m.meterId);
      validId(m.tariffId);
      requireState(instant.safeParse(m.asOf).success && Date.parse(m.asOf) <= this.now &&
        Number.isSafeInteger(m.startWh) && m.startWh >= 0 && Number.isSafeInteger(m.latestWh) &&
        m.latestWh >= m.startWh && Number.isSafeInteger(m.ratePaisePerKwh) && m.ratePaisePerKwh > 0, 'INVALID_INPUT');
    }
    const grossPaise = amount(source.grossPaise);
    const terms = partnerId ? find(this.terms(partnerId)) : undefined;
    if (terms) requireState((sourceType === 'FOOD' && terms.partnerKind === 'OUTLET') ||
      (sourceType === 'EVENT' && terms.partnerKind === 'ORGANISER'));
    if (points) requireState(sourceType === 'FOOD' && source.payerRole === 'employee' &&
      source.paisePerPoint && amount(source.paisePerPoint) > 0, 'FORBIDDEN');
    const coupon = input.voucherId ? find(this.s.vouchers.get(input.voucherId)) : undefined;
    const offer = coupon?.value.benefit;
    const saving = !offer ? 0 : offer.kind === 'FREE_USE' ? grossPaise : share(grossPaise, offer.basisPoints);
    const discountPaise = coupon?.reimbursed ? 0 : saving;
    const benefitPaise = amount(points * (source.paisePerPoint ?? 0) + saving - discountPaise);
    const cashDuePaise = amount(grossPaise - discountPaise - benefitPaise);
    requireState(amount(source.feesPaise ?? 0) + amount(source.taxesPaise ?? 0) <= grossPaise - discountPaise);
    const obligationId = source.obligationId ?? uid();
    requireState(!this.s.bills.has(obligationId));
    const b: Bill = {
      source, terms, points, openedAt: this.at, voucherId: input.voucherId, earned: 0, reserved: false, committed: false,
      intent: { obligationId, sourceId, sourceType, grossPaise, discountPaise, benefitPaise,
        cashDuePaise, version: 1, status: 'OPEN' },
      attempts: [], ledger: [], decisions: new Map(), released: false, paymentRequested: false, delivered: false,
    };
    this.reserve(b);
    this.s.bills.set(b.intent.obligationId, b);
    this.s.refs.set(ref(input), b.intent.obligationId);
    if (cashDuePaise === 0) this.confirm(b);
    return b.intent;
  }

  live(s: Source) {
    return !s.expiresAt || Date.parse(s.expiresAt) > this.now;
  }

  methods(b: Bill, a: Authority): Output<'getPaymentMethods'>['methods'] {
    const s = this.source(b.source);
    if (b.intent.status !== 'OPEN' || !this.live(s) || (s.outstandingOnly &&
      !(b.released && b.paymentRequested && s.sourceType === 'PARKING'))) return [];
    requireState(s.grossPaise === b.source.grossPaise && s.accountId === b.source.accountId);
    return [...new Set(s.methods)].filter(method => {
      if (method === 'MEAL_CARD') return s.sourceType === 'FOOD' && s.mealEligible && a.role === 'employee';
      if (method === 'FASTAG' || method === 'HOST_BILLING') return s.sourceType === 'PARKING' && sourceOwner(a, s);
      return payer(a, s);
    }).map(method => ({ method, flow: method === 'UPI' ? 'REDIRECT' :
      method === 'CARD' || method === 'MEAL_CARD' ? 'HOSTED' : 'AUTOMATIC' }));
  }

  start(input: Input<'startPaymentAttempt'>, a: Authority) {
    const b = this.read(a, input.id);
    expectVersion(b.intent, input.expectedVersion);
    requireState(b.intent.status === 'OPEN');
    const choice = this.methods(b, a).find(item => item.method === input.method);
    requireState(choice, 'FORBIDDEN');
    this.reserve(b);
    const attempt: Attempt = { attemptId: uid(), method: input.method, amountPaise: b.intent.cashDuePaise, status: 'PENDING' };
    const handle = choice.flow !== 'AUTOMATIC' ?
      this.options.checkoutHandle?.(this.scope, input.id, structuredClone(attempt)) : undefined;
    requireState(choice.flow === 'AUTOMATIC' || handle, 'UNAVAILABLE');
    b.attempts.push(attempt);
    b.intent.latestAttempt = attempt;
    b.intent.version++;
    b.intent.status = 'PENDING';
    for (const [caseId, row] of this.s.cases) {
      if (row.obligationId === input.id && row.category === 'UNPAID') this.resolve(caseId);
    }
    this.raise(attempt.attemptId, b, 'PENDING', attempt.amountPaise);
    return { obligationId: input.id, version: b.intent.version, attempt, flow: choice.flow,
      ...(handle && { checkoutHandle: validId(handle) }) };
  }

  confirmedRef(b: Bill) {
    const { obligationId, sourceType, sourceId } = b.intent;
    return { obligationId, sourceType, sourceId };
  }

  confirm(b: Bill) {
    const i = b.intent;
    requireState(!i.receiptId && b.reserved);
    i.status = 'CONFIRMED';
    i.receiptId = uid();
    const day = this.touch();
    day.benefitPaise = amount(day.benefitPaise + i.benefitPaise);
    this.post(b, i.receiptId, 'benefits', 'clearing', i.benefitPaise);
    this.emit(b, 'funding.confirmed', this.confirmedRef(b));
  }

  verify(result: Verification) {
    const b = find(this.s.bills.get(result.obligationId));
    const i = b.intent;
    const attempt = find(b.attempts.find(item => item.attemptId === result.attemptId));
    requireState(result.accountId === b.source.accountId && result.amountPaise === attempt.amountPaise &&
      result.currency === 'INR', 'FORBIDDEN');
    requireState(['PENDING','DECLINED','FAILED','CAPTURED','BILLED'].includes(result.status), 'INVALID_INPUT');
    const success = result.status === 'CAPTURED' || result.status === 'BILLED';
    const captureKey = key(result.accountId, validId(result.providerRef));
    if (success && this.s.captures.has(captureKey)) {
      requireState(this.s.captures.get(captureKey) === attempt.attemptId);
      return i;
    }
    if (result.status === 'PENDING') return i;
    if (!success && attempt.status !== 'PENDING') return i;
    if (success) {
      requireState((attempt.method === 'HOST_BILLING') === (result.status === 'BILLED'));
      requireState(attempt.status !== 'CAPTURED' && attempt.status !== 'BILLED');
      this.s.captures.set(captureKey, attempt.attemptId);
    }
    this.s.verifiedAttempts.set(attempt.attemptId, structuredClone(result));
    this.resolve(attempt.attemptId);
    const late = b.intent.latestAttempt?.attemptId !== attempt.attemptId || attempt.status !== 'PENDING';
    attempt.status = result.status;
    i.version++;
    if (!success) {
      this.release(b);
      if (i.status === 'PENDING') i.status = 'OPEN';
      if (b.released) this.recoverParking(b);
      return i;
    }
    this.post(b, result.providerRef, result.status === 'BILLED' ? 'host-receivable' : 'gateway', 'clearing', attempt.amountPaise);
    if (result.status === 'CAPTURED') {
      const day = this.touch();
      day.collectedPaise = amount(day.collectedPaise + attempt.amountPaise);
      this.emit(b, 'payment.captured', { obligationId: i.obligationId, attemptId: attempt.attemptId,
        amountPaise: attempt.amountPaise, captureId: result.providerRef });
    }
    if (late && i.latestAttempt?.attemptId !== attempt.attemptId) {
      // An older rail settled after a definitive decline and a new attempt. Reconcile
      // the extra receipt independently. It must never unwind the winning obligation.
      if (result.status === 'BILLED') {
        this.post(b, attempt.attemptId, 'clearing', 'host-receivable', attempt.amountPaise, b.ledger.at(-1));
      } else {
        const refundId = uid();
        this.s.extraReversals.set(refundId, result.providerRef);
        this.s.refunds.set(refundId, {
          obligationId: i.obligationId, refundId, adjustmentId: attempt.attemptId, version: 1,
          status: 'RESERVED', reason: 'ADJUSTMENT', cashPaise: attempt.amountPaise,
          benefitPaise: 0, pointsRestored: 0, pointsReversed: 0,
        });
        this.raise(refundId, b, 'PENDING', attempt.amountPaise);
      }
      return i;
    }
    // This is the verified movement time in our ledger. A late duplicate
    // on an older rail cannot replace the winning capture's timestamp.
    if (result.status === 'CAPTURED') i.capturedAt = this.at;
    const voucher = b.voucherId ? find(this.s.vouchers.get(b.voucherId)).value : undefined;
    if (late || i.status !== 'PENDING' || !this.live(b.source) || (voucher && !this.eligible(voucher, b.source))) {
      this.reverse(b, attempt.attemptId);
    } else {
      this.confirm(b);
    }
    return i;
  }

  decision(input: Input<'recordFundingDecision'>, a: Authority) {
    const b = find(this.s.bills.get(input.id));
    requireState(sourceOwner(a, b.source), 'FORBIDDEN');
    const i = b.intent;
    const known = b.decisions.get(input.decisionId);
    if (known) {
      requireState(known === input.decision);
      return i;
    }
    const d = input.decision;
    if (b.committed && i.status === 'COMMITTED' && i.sourceType === 'BOOKING' && d === 'COMMITTED') return i;
    expectVersion(i, input.expectedVersion);
    if (d === 'POS_ACCEPTED' || d === 'POS_REJECTED') requireState(i.sourceType === 'FOOD');
    if (d === 'COMMITTED') requireState(i.sourceType !== 'FOOD');
    b.decisions.set(input.decisionId, d);
    if (d === 'POS_ACCEPTED' || d === 'COMMITTED') {
      return this.commit(b, input.decisionId);
    } else {
      // EV prepayment can precede confirmation of the charger hold. Only
      // Mobility can attest that the unconfirmed hold actually expired, and
      // the original server deadline must have elapsed too.
      const expiredPrepayment = d === 'EXPIRED' && i.sourceType === 'EV' && !this.live(b.source);
      requireState(['OPEN','PENDING','CONFIRMED'].includes(i.status) ||
        (i.status === 'COMMITTED' && (d === 'CANCELLED' || expiredPrepayment)));
      if (i.receiptId) this.reverse(b, input.decisionId);
      else {
        this.release(b);
        i.status = d === 'EXPIRED' ? 'EXPIRED' : 'REJECTED';
        i.version++;
      }
    }
    return i;
  }

  commit(b: Bill, decisionId = uid()) {
    const i = b.intent;
    requireState(i.status === 'CONFIRMED' && !b.committed);
    if (!this.live(b.source)) {
      this.reverse(b, decisionId);
      return i;
    }
    b.committed = true;
    if (i.sourceType === 'FOOD') this.resolve(key('pending-pos', i.obligationId));
    i.status = 'COMMITTED';
    i.version++;
    b.earned = b.source.payerRole === 'employee' ? amount(b.source.awardPoints ?? 0) : 0;
    const person = b.source.payerId;
    this.s.points.set(person, this.balance(person) + b.earned);
    this.split(b);
    return i;
  }

  reverse(b: Bill, adjustmentId: string, requested?: number) {
    const i = b.intent;
    const refunds = this.appliedRefunds(b);
    const existing = refunds.find(r => r.adjustmentId === adjustmentId);
    if (existing) return existing;
    requireState(i.status !== 'REVERSING' && i.status !== 'REVERSED');
    const captured = i.latestAttempt?.status === 'CAPTURED' ? i.cashDuePaise : 0;
    const remaining = amount(captured - refunds.reduce((n, r) => n + r.cashPaise, 0));
    const cashPaise = amount(requested ?? remaining);
    requireState(cashPaise <= remaining && (cashPaise > 0 || remaining === 0));
    const full = remaining === cashPaise;
    // Keep the source decision, even if a provider confirms after the hold
    // has closed. Never infer an expiry for a manual adjustment made later.
    const decision = b.decisions.get(adjustmentId) ?? (i.status === 'REJECTED' ? [...b.decisions.values()].at(-1) : undefined);
    const reason = requested !== undefined ? 'ADJUSTMENT' : decision === 'CANCELLED' ? 'CANCELLED' :
      decision === 'REJECTED' || decision === 'POS_REJECTED' ? 'REJECTED' :
        decision === 'EXPIRED' || i.status === 'EXPIRED' || !this.live(b.source) ? 'EXPIRED' : 'ADJUSTMENT';
    const row: Refund = {
      obligationId: i.obligationId, refundId: uid(), adjustmentId, version: 1, status: 'RESERVED', cashPaise,
      reason, benefitPaise: full && i.receiptId ? i.benefitPaise : 0, pointsReversed: 0, pointsRestored: 0,
    };
    this.s.refunds.set(row.refundId, row);
    if (i.sourceType === 'FOOD') this.resolve(key('pending-pos', i.obligationId));
    i.status = 'REVERSING';
    i.version++;
    if (cashPaise === 0) return this.finishRefund(row.refundId, 0);
    this.raise(row.refundId, b, 'PENDING', cashPaise);
    return row;
  }

  appliedRefunds(b: Bill) {
    return [...this.s.refunds.values()].filter(r =>
      r.obligationId === b.intent.obligationId && !this.s.extraReversals.has(r.refundId));
  }

  finishRefund(refundId: string, cashPaise: number) {
    const r = find(this.s.refunds.get(refundId));
    requireState(cashPaise === r.cashPaise);
    if (r.status === 'REVERSED') return r;
    const b = find(this.s.bills.get(r.obligationId));
    const i = b.intent;
    const total = this.appliedRefunds(b).reduce((n, f) => n + f.cashPaise, 0);
    const full = total === i.cashDuePaise || i.latestAttempt?.status === 'BILLED';
    const day = this.touch();
    day.refundedPaise = amount(day.refundedPaise + cashPaise);
    r.refundedAt = this.at;
    const extra = this.s.extraReversals.get(refundId);
    if (extra) {
      const duplicate = find(b.ledger.find(l => l.referenceId === extra && l.debitAccount === 'gateway'));
      this.post(b, refundId, 'clearing', 'gateway', cashPaise, duplicate);
      this.resolve(refundId);
      r.status = 'REVERSED';
      r.version++;
      return r;
    }
    const collected = b.ledger.find(l => l.debitAccount === 'gateway' &&
      this.s.captures.get(key(b.source.accountId, l.referenceId)) === i.latestAttempt?.attemptId);
    this.post(b, refundId, 'refund-liability', 'gateway', cashPaise, collected);
    this.post(b, refundId, 'refund-liability', 'benefits', r.benefitPaise, b.ledger.find(l => l.debitAccount === 'benefits'));
    if (full && i.latestAttempt?.status === 'BILLED') {
      this.post(b, refundId, 'refund-liability', 'host-receivable', i.cashDuePaise, b.ledger.find(l => l.debitAccount === 'host-receivable'));
    }
    if (full && b.reserved) {
      r.pointsRestored = b.points;
      r.pointsReversed = b.earned;
      this.release(b);
    }
    const value = cashPaise + r.benefitPaise + (i.latestAttempt?.status === 'BILLED' ? i.cashDuePaise : 0);
    const p = b.payout;
    let partnerDue = 0;
    if (p && b.terms) {
      // Reprice the cumulative remainder to prevent penny drift over successive adjustments.
      const original = amount(i.grossPaise - i.discountPaise - (b.source.feesPaise ?? 0) - (b.source.taxesPaise ?? 0));
      const remaining = full ? 0 : share(Math.max(0, original - total), b.terms.partnerShareBps);
      const previous = b.ledger.filter(e => e.creditAccount === 'refund-liability' &&
        ['partner-payable','partner-recovery'].includes(e.debitAccount)).reduce((n, e) => n + e.amountPaise, 0);
      partnerDue = Math.max(0, share(original, b.terms.partnerShareBps) - previous - remaining);
      const reduce = Math.min(available(p), partnerDue);
      p.payablePaise -= reduce;
      p.version++;
      this.post(b, refundId, 'partner-payable', 'refund-liability', reduce);
      this.post(b, refundId, 'partner-recovery', 'refund-liability', partnerDue - reduce);
      if (partnerDue > reduce) this.raise(key('recovery', refundId), b, 'UNEXPLAINED', partnerDue - reduce);
    }
    let residual = value - partnerDue;
    if (b.committed) {
      // Reverse retained consideration first. A full reversal also clears the remaining
      // fee and tax legs. Keep the original day and provider movement unchanged.
      for (const account of ['retained', 'fees', 'taxes']) {
        const original = b.ledger.find(l => l.debitAccount === 'clearing' && l.creditAccount === account);
        if (!original) continue;
        const reversed = b.ledger.filter(l => l.reverses?.journalId === original.journalId)
          .reduce((n, l) => n + l.amountPaise, 0);
        const part = Math.min(residual, original.amountPaise - reversed);
        this.post(b, refundId, account, 'refund-liability', part, original);
        residual -= part;
      }
      requireState(residual === 0);
    } else {
      this.post(b, refundId, 'clearing', 'refund-liability', residual);
    }
    i.status = full ? 'REVERSED' : 'PARTIALLY_REVERSED';
    i.version++;
    r.status = 'REVERSED';
    r.version++;
    this.resolve(refundId);
    this.emit(b, 'funding.reversed', { ...this.confirmedRef(b), reversalId: refundId, extent: full ? 'FULL' : 'PARTIAL' });
    return r;
  }

  recoverParking(b: Bill) {
    if (b.intent.receiptId) return;
    if (b.paymentRequested && b.intent.status === 'OPEN') {
      this.raise(key('unpaid', b.intent.obligationId, b.intent.latestAttempt?.attemptId), b, 'UNPAID', b.intent.cashDuePaise);
      return;
    }
    if (b.intent.latestAttempt?.status === 'PENDING') {
      if (!b.released) this.s.recovery.push({ obligationId: b.intent.obligationId, action: 'LOOKUP' });
    } else if (b.intent.status === 'OPEN') {
      b.paymentRequested = true;
      this.s.recovery.push({ obligationId: b.intent.obligationId, action: 'REQUEST_PAYMENT' });
      this.raise(key('unpaid', b.intent.obligationId, b.intent.latestAttempt?.attemptId), b, 'UNPAID', b.intent.cashDuePaise);
    }
  }
}
