import type { Input } from '@rmz/contracts';
import { domain } from '@rmz/contracts/payments-and-finance';
import {
  amount, dayOf, expectVersion, find, key, requireState, share, uid, validId, verifyPartner,
  type Bill, type Exception, type Options, type Payout, type Report, type Scope, type State, type Terms,
} from './model.ts';
import type { Context } from '@rmz/service-runtime';

export class Ledger {
  readonly at: string;
  readonly today: string;
  constructor(readonly s: State, readonly scope: Scope, readonly options: Options, readonly now: number) {
    this.at = new Date(now).toISOString();
    this.today = dayOf(now);
  }

  day(businessDay: string): Report {
    return this.s.days.get(businessDay) ?? {
      businessDay, version: 1, collectedPaise: 0, benefitPaise: 0, refundedPaise: 0,
      payoutPaise: 0, retainedPaise: 0, feesPaise: 0, taxesPaise: 0,
      heldPaise: 0, carriedPaise: 0, unexplainedCount: 0, status: 'OPEN',
    };
  }

  touch(): Report {
    const day = this.day(this.today);
    requireState(day.status !== 'CLOSED');
    day.version++;
    this.s.days.set(this.today, day);
    return day;
  }

  emit(b: Bill, type: keyof typeof domain.emits, data: unknown) {
    this.s.events.push({ type, version: b.intent.version, data: domain.emits[type].parse(data) });
  }

  post(b: Bill, referenceId: string, debitAccount: string, creditAccount: string, value: number,
    original?: Bill['ledger'][number]) {
    if (amount(value) === 0) return;
    b.ledger.push({
      journalId: uid(), legNo: 1, debitAccount, creditAccount, amountPaise: value, referenceId, postedAt: this.at,
      ...(original && { reverses: { journalId: original.journalId, legNo: original.legNo } }),
    });
  }

  raise(caseKey: string, b: Bill, category: Exception['category'], value: number) {
    const existing = this.s.cases.get(caseKey);
    if (existing) return existing;
    const row: Exception = { caseId: uid(), obligationId: b.intent.obligationId, version: 1,
      amountPaise: amount(value), category, status: 'OPEN', openedAt: this.at };
    this.s.cases.set(caseKey, row);
    this.touch();
    return row;
  }

  resolve(caseKey: string) {
    const row = this.s.cases.get(caseKey);
    if (!row || row.status === 'RESOLVED') return;
    row.status = 'RESOLVED';
    row.settlementDate = this.today;
    row.version++;
    this.touch();
  }

  cases(day: string) {
    return [...this.s.cases.values()].filter(item =>
      dayOf(Date.parse(item.openedAt)) <= day && (!item.settlementDate || item.settlementDate >= day));
  }

  report(day: string) {
    const report = this.day(day);
    if (report.status === 'CLOSED') return report;
    const pending = this.cases(day).filter(c => c.status !== 'RESOLVED');
    report.unexplainedCount = pending.filter(c => c.category === 'UNEXPLAINED').length;
    report.carriedPaise = amount(pending.reduce((n, c) => n + (c.status === 'DOCUMENTED' ? c.amountPaise : 0), 0));
    report.heldPaise = amount(pending.reduce((n, c) => n + (c.category === 'DISPUTE' ? c.amountPaise : 0), 0));
    report.status = pending.some(c => c.status === 'OPEN') ? 'BLOCKED' : 'OPEN';
    return report;
  }

  close(input: Input<'closeReconciliationDay'>) {
    const report = this.report(input.businessDay);
    if (report.status === 'CLOSED') return report;
    expectVersion(report, input.expectedVersion);
    requireState(input.businessDay < this.today && report.status === 'OPEN');
    requireState(this.options.verifyDay?.(this.scope, structuredClone(report)), 'UNAVAILABLE');
    report.status = 'CLOSED';
    report.version++;
    this.s.days.set(input.businessDay, report);
    return report;
  }

  evidence(evidenceId: string, subjectId: string) {
    requireState(this.options.verifyEvidence?.(this.scope, evidenceId, subjectId), 'FORBIDDEN');
  }

  document(input: Input<'documentFinanceException'>) {
    const { id, expectedVersion, ...followUp } = input;
    const row = find([...this.s.cases.values()].find(c => c.caseId === id));
    expectVersion(row, expectedVersion);
    requireState(row.category !== 'UNEXPLAINED' && row.status !== 'RESOLVED' && Date.parse(followUp.nextActionAt) > this.now);
    this.evidence(followUp.evidenceId, id);
    row.status = 'DOCUMENTED';
    row.followUp = followUp;
    row.version++;
    this.touch();
    return row;
  }

  terms(partnerId: string, termsId?: string) {
    return [...this.s.terms.values()].filter(t => t.partnerId === partnerId &&
      (termsId ? t.termsId === termsId : Date.parse(t.effectiveAt) <= this.now))
      .sort((a, b) => Date.parse(b.effectiveAt) - Date.parse(a.effectiveAt))[0];
  }

  setTerms(input: Input<'setPartnerTerms'>) {
    const { id, expectedVersion, approvalId, ...fields } = input;
    requireState(this.options.approveTerms?.(this.scope, input), 'FORBIDDEN');
    const previous = this.s.approvals.get(approvalId);
    if (previous) {
      const prior = find(this.s.terms.get(previous));
      requireState(prior.partnerId === id && prior.version === expectedVersion + 1 &&
        Object.entries(fields).every(([field, value]) => prior[field as keyof Terms] === value));
      return prior;
    }
    const history = [...this.s.terms.values()].filter(t => t.partnerId === id);
    requireState(history.length === expectedVersion, 'VERSION_CONFLICT');
    requireState(fields.dueBasis !== 'POST_EVENT' || fields.partnerKind === 'ORGANISER', 'INVALID_INPUT');
    requireState(history.every(t => t.partnerKind === fields.partnerKind && Date.parse(t.effectiveAt) < Date.parse(fields.effectiveAt)));
    const terms: Terms = { ...fields, partnerId: id, termsId: uid(), version: history.length + 1 };
    this.s.terms.set(terms.termsId, terms);
    this.s.approvals.set(approvalId, terms.termsId);
    return terms;
  }

  split(b: Bill) {
    const { feesPaise = 0, taxesPaise = 0, eventEndsAt } = b.source;
    const base = amount(b.intent.grossPaise - b.intent.discountPaise - feesPaise - taxesPaise);
    const partner = share(base, b.terms?.partnerShareBps ?? 0);
    const day = this.touch();
    day.retainedPaise = amount(day.retainedPaise + base - partner);
    day.feesPaise = amount(day.feesPaise + feesPaise);
    day.taxesPaise = amount(day.taxesPaise + taxesPaise);
    const receipt = find(b.intent.receiptId);
    this.post(b, receipt, 'clearing', 'fees', feesPaise);
    this.post(b, receipt, 'clearing', 'taxes', taxesPaise);
    this.post(b, receipt, 'clearing', 'retained', base - partner);
    if (!b.terms || !partner) return;
    this.post(b, receipt, 'clearing', 'partner-payable', partner);
    const basis = b.terms.dueBasis === 'POST_EVENT' ? Date.parse(find(eventEndsAt)) : this.now;
    const due = Math.max(this.now, basis + b.terms.delayDays * 86400000);
    requireState(Number.isFinite(new Date(due).valueOf()), 'INVALID_INPUT');
    b.payout = { payoutId: uid(), obligationId: b.intent.obligationId, termsId: b.terms.termsId,
      dueAt: new Date(due).toISOString(), version: 1, payablePaise: partner, heldPaise: 0,
      instructedPaise: 0, settledPaise: 0 };
  }

  payout(id: string) {
    const b = find([...this.s.bills.values()].find(b => b.payout?.payoutId === id));
    return { bill: b, payout: find(b.payout) };
  }

  openDispute(input: Input<'openPayoutDispute'>, ctx: Context) {
    const { id, expectedVersion, contestedPaise, evidenceId } = input;
    const { bill, payout } = this.payout(id);
    const t = find(bill.terms);
    verifyPartner(ctx, t.partnerId, t.partnerKind);
    this.evidence(evidenceId, id);
    const claim = key(id, evidenceId);
    const prior = this.s.claims.get(claim);
    if (prior) {
      const dispute = find(this.s.disputes.get(prior));
      requireState(dispute.contestedPaise === contestedPaise);
      return dispute;
    }
    expectVersion(payout, expectedVersion);
    requireState(contestedPaise <= available(payout));
    const dispute = { disputeId: uid(), payoutId: id, version: 1, status: 'HELD' as const, contestedPaise };
    payout.heldPaise += contestedPaise;
    payout.version++;
    this.s.disputes.set(dispute.disputeId, dispute);
    this.s.claims.set(claim, dispute.disputeId);
    this.raise(dispute.disputeId, bill, 'DISPUTE', contestedPaise);
    return dispute;
  }

  resolveDispute(input: Input<'resolvePayoutDispute'>) {
    const dispute = find(this.s.disputes.get(input.id));
    this.evidence(input.evidenceId, input.id);
    expectVersion(dispute, input.expectedVersion);
    requireState(dispute.status === 'HELD');
    const { payout, bill } = this.payout(dispute.payoutId);
    payout.heldPaise -= dispute.contestedPaise;
    payout.version++;
    dispute.version++;
    dispute.status = input.resolution === 'RELEASE' ? 'RELEASED' : 'ADJUSTED';
    if (dispute.status === 'ADJUSTED') {
      payout.payablePaise -= dispute.contestedPaise;
      this.post(bill, input.id, 'partner-payable', 'dispute-adjustment', dispute.contestedPaise);
    }
    this.s.resolutions.set(input.id, input.evidenceId);
    this.resolve(input.id);
    return dispute;
  }

  dueTransfers(payoutId?: string) {
    const fresh = [];
    for (const b of this.s.bills.values()) {
      const p = b.payout;
      if (!p || (payoutId !== undefined && p.payoutId !== payoutId) || Date.parse(p.dueAt) > this.now || !available(p) ||
        !['COMMITTED', 'PARTIALLY_REVERSED'].includes(b.intent.status) ||
        (b.source.requiresDelivery && !b.delivered)) continue;
      const transfer = { payoutId: p.payoutId, instructionId: uid(), amountPaise: available(p), accountId: b.source.accountId };
      p.instructedPaise += transfer.amountPaise;
      p.version++;
      this.s.transfers.set(transfer.instructionId, transfer);
      this.raise(transfer.instructionId, b, 'PENDING', transfer.amountPaise);
      fresh.push(transfer);
    }
    return fresh;
  }

  settleTransfer(instructionId: string, amountPaise: number, bankRef: string, settlementId: string, providerRef = bankRef) {
    const transfer = find(this.s.transfers.get(instructionId));
    const { payout, bill } = this.payout(transfer.payoutId);
    requireState(transfer.amountPaise === amountPaise);
    if (transfer.bankRef) {
      requireState(transfer.bankRef === bankRef && transfer.settlementId === settlementId && transfer.providerRef === providerRef);
      return payout;
    }
    requireState(![...this.s.transfers.values()].some(t => t.accountId === transfer.accountId && t.providerRef === providerRef));
    transfer.settledAt = this.at;
    transfer.providerRef = validId(providerRef);
    transfer.bankRef = validId(bankRef);
    transfer.settlementId = validId(settlementId);
    payout.settledPaise += amountPaise;
    if (payout.settledPaise === payout.payablePaise) payout.settledAt = this.at;
    payout.version++;
    this.post(bill, instructionId, 'partner-payable', 'bank', amountPaise);
    const day = this.touch();
    day.payoutPaise = amount(day.payoutPaise + amountPaise);
    this.resolve(instructionId);
    return payout;
  }
}

export const available = (p: Payout) => p.payablePaise - p.heldPaise - p.instructedPaise;
