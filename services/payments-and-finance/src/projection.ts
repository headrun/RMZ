import { ServiceError, type DurableContext } from '@rmz/service-runtime';
import { find, requireState, type Bill, type State } from './model.ts';

// Identifiers are internal constants. Values, including all scope fields, are parameters.
type Columns = Record<string, string | number | undefined>;
function writer(db: DurableContext) {
  const { actor: { tenant, campus }, client } = db;
  async function one(sql: string, args: unknown[]) {
    const result = await client.query(sql, [tenant, campus, ...args]).catch((error: unknown) => {
      // A uniqueness collision in another scope must never reveal its owner or be retried as a new effect.
      if (error && typeof error === 'object' && 'code' in error && error.code === '23505') {
        throw new ServiceError('CONFLICT');
      }
      throw error;
    });
    requireState(result.rowCount === 1, 'UNAVAILABLE');
  }
  const parameters = (fields: Columns, offset: number) => Object.keys(fields).map((_, i) => '$' + (i + offset));
  return {
    insert(table: string, fields: Columns) {
      return one(`INSERT INTO ${table} (tenant_id,campus_id,${Object.keys(fields).join(',')})
        VALUES ($1,$2,${parameters(fields, 3).join(',')})`, Object.values(fields));
    },
    update(table: string, column: string, id: string, fields: Columns) {
      const params = parameters(fields, 4);
      const assignments = Object.keys(fields).map((k, i) => k + '=' + params[i]);
      return one(`UPDATE ${table} SET version=version+1,${assignments.join(',')}
        WHERE tenant_id=$1 AND campus_id=$2 AND ${column}=$3`, [id, ...Object.values(fields)]);
    },
    one,
  };
}
type Writer = ReturnType<typeof writer>;

async function billRows(write: Writer, old: Bill | undefined, b: Bill, after: State) {
  const i = b.intent;
  const id = i.obligationId;
  const { source, terms } = b;
  if (!old) {
    await write.insert('payment_obligations', {
      obligation_id: id, source_type: i.sourceType, source_id: i.sourceId, payer_id: source.payerId,
      resource_id: source.resourceId, price_snapshot_id: id, terms_id: terms?.termsId,
      partner_kind: terms?.partnerKind, partner_id: terms?.partnerId,
      gross_paise: i.grossPaise, discount_paise: i.discountPaise, benefit_paise: i.benefitPaise,
      cash_due_paise: i.cashDuePaise, status: 'OPEN',
    });
  }
  for (const attempt of b.attempts) {
    const last = old?.attempts.find(a => a.attemptId === attempt.attemptId);
    if (last?.status === attempt.status) continue;
    const verified = after.verifiedAttempts.get(attempt.attemptId);
    const extra = attempt.attemptId !== i.latestAttempt?.attemptId;
    if (extra && attempt.status === 'BILLED') {
      // A previously declined host receivable was immediately corrected. Preserve
      // its original decline and the linked offsetting pair without occupying the collection slot.
      await write.insert('payment_host_corrections', {
        attempt_id: attempt.attemptId, account_id: source.accountId, provider_ref: find(verified).providerRef,
      });
      continue;
    }
    const status = {
      status: extra && attempt.status === 'CAPTURED' ? 'EXTRA_CAPTURE' : attempt.status,
      provider_ref: verified?.providerRef,
      capture_id: attempt.status === 'CAPTURED' ? find(verified).providerRef : undefined,
    };
    if (last) await write.update('payment_attempts', 'attempt_id', attempt.attemptId, status);
    else await write.insert('payment_attempts', {
      attempt_id: attempt.attemptId, obligation_id: id, method: attempt.method,
      amount_paise: attempt.amountPaise, account_id: source.accountId, ...status,
    });
  }

  if (i.receiptId && !old?.intent.receiptId) {
    await write.insert('funding_confirmations', {
      obligation_id: id, receipt_id: i.receiptId, attempt_id: i.latestAttempt?.attemptId,
      cash_due_paise: i.cashDuePaise, version: i.version,
    });
  }
  if ((old?.intent.status ?? 'OPEN') !== i.status) {
    await write.update('payment_obligations', 'obligation_id', id, { status: i.status });
  }
  for (const [decisionId, decision] of b.decisions) {
    if (!old?.decisions.has(decisionId)) await write.insert('funding_decisions', {
      obligation_id: id, decision_id: decisionId, version: i.version, decision,
    });
  }
  for (const line of b.ledger.slice(old?.ledger.length ?? 0)) {
    await write.insert('finance_entries', {
      obligation_id: id, journal_id: line.journalId, leg_no: line.legNo,
      debit_account: line.debitAccount, credit_account: line.creditAccount, amount_paise: line.amountPaise,
      reference_id: line.referenceId, reverses_journal_id: line.reverses?.journalId,
      reverses_leg_no: line.reverses?.legNo, posted_at: line.postedAt,
    });
  }
  if (b.voucherId || b.points) {
    const status = (bill: Bill) => bill.reserved ? (bill.committed ? 'CONSUMED' : 'RESERVED') :
      (bill.committed ? 'RESTORED' : 'RELEASED');
    if (!old) await write.insert('benefit_redemptions', {
      obligation_id: id, redemption_id: id, beneficiary_id: source.payerId, voucher_id: b.voucherId,
      points: b.points, rules_id: terms?.rulesId ?? id, status: status(b),
    });
    else if (status(old) !== status(b)) {
      await write.update('benefit_redemptions', 'obligation_id', id, { status: status(b) });
    }
  }
  const firstCommit = !old?.committed && b.committed;
  const reinstated = old?.reserved && !b.reserved && b.committed;
  if (firstCommit || reinstated) {
    for (const [kind, points] of [[firstCommit ? 'EARN' : 'REVERSE', b.earned],
      [firstCommit ? 'SPEND' : 'RESTORE', b.points]] as const) {
      if (points) await write.insert('reward_entries', {
        beneficiary_id: source.payerId, effect_id: id, kind, points, rules_id: terms?.rulesId ?? id,
      });
    }
  }
  const p = b.payout;
  if (p && !old?.payout) await write.insert('finance_payouts', {
    payout_id: p.payoutId, obligation_id: id, partner_kind: find(terms).partnerKind,
    partner_id: source.partnerId, terms_id: p.termsId, due_at: p.dueAt, payable_paise: p.payablePaise,
  });
}

async function payouts(write: Writer, before: State, after: State) {
  const adjusted = new Map<string, number>();
  for (const [claim, disputeId] of after.claims) {
    const d = find(after.disputes.get(disputeId));
    const old = before.disputes.get(disputeId);
    if (!old) {
      const [, evidenceId] = JSON.parse(claim) as [string, string];
      await write.insert('payout_disputes', {
        dispute_id: d.disputeId, payout_id: d.payoutId, evidence_id: evidenceId,
        contested_paise: d.contestedPaise, status: 'HELD',
      });
    }
    if (d.status !== 'HELD' && d.status !== old?.status) {
      await write.update('payout_disputes', 'dispute_id', disputeId, {
        status: d.status, resolution_id: find(after.resolutions.get(disputeId)),
      });
      if (d.status === 'ADJUSTED') adjusted.set(d.payoutId, (adjusted.get(d.payoutId) ?? 0) + d.contestedPaise);
    }
  }
  for (const [id, t] of after.transfers) {
    const old = before.transfers.get(id);
    if (!old) await write.insert('payout_transfers', {
      transfer_id: id, instruction_id: id, payout_id: t.payoutId, amount_paise: t.amountPaise,
      status: 'RESERVED', account_id: t.accountId,
    });
    if (t.bankRef && !old?.bankRef) await write.update('payout_transfers', 'transfer_id', id, {
      status: 'SETTLED', bank_ref: t.bankRef, settlement_id: t.settlementId,
      provider_ref: t.providerRef, settled_at: t.settledAt,
    });
  }
  for (const [id, b] of after.bills) {
    const p = b.payout;
    if (!p) continue;
    const prior = before.bills.get(id)?.payout;
    if (prior?.version === p.version) continue;
    const reduction = (prior?.payablePaise ?? p.payablePaise) - p.payablePaise - (adjusted.get(p.payoutId) ?? 0);
    if (reduction || (prior?.settledPaise ?? 0) !== p.settledPaise) {
      await write.one(`UPDATE finance_payouts SET adjusted_paise=adjusted_paise+$4,
        settled_paise=$5,settled_at=$6,version=version+1
        WHERE tenant_id=$1 AND campus_id=$2 AND payout_id=$3`, [p.payoutId, reduction, p.settledPaise, p.settledAt]);
    }
    // AFTER triggers reserve claims and transfers. Refuse to commit on any drift.
    await write.one(`SELECT 1 FROM finance_payouts WHERE tenant_id=$1 AND campus_id=$2 AND payout_id=$3
      AND payable_paise-adjusted_paise=$4 AND held_paise=$5 AND instructed_paise=$6 AND settled_paise=$7`,
    [p.payoutId, p.payablePaise, p.heldPaise, p.instructedPaise, p.settledPaise]);
  }
}

export async function project(db: DurableContext, before: State, after: State) {
  const write = writer(db);
  for (const [approvalId, id] of after.approvals) {
    if (before.approvals.has(approvalId)) continue;
    const t = find(after.terms.get(id));
    await write.insert('finance_terms', {
      partner_id: t.partnerId, partner_kind: t.partnerKind, terms_id: id, version: t.version,
      effective_at: t.effectiveAt, approval_id: approvalId, rules_id: t.rulesId,
      partner_share_bps: t.partnerShareBps, due_basis: t.dueBasis, delay_days: t.delayDays,
    });
  }
  for (const [issuanceId, id] of after.issued) {
    const v = find(after.vouchers.get(id));
    const row = v.value;
    const prior = before.vouchers.get(id);
    if (!prior) await write.insert('finance_vouchers', {
      voucher_id: id, issuance_id: issuanceId, beneficiary_id: row.beneficiaryId, resource_id: row.resourceId,
      use_for: row.useFor, schedule_id: row.scheduleId, rules_id: issuanceId,
      valid_from: row.validFrom, expires_at: row.expiresAt,
      basis_points: row.benefit.kind === 'DISCOUNT' ? row.benefit.basisPoints : 10000,
      max_uses: row.maxUses, allocated_uses: row.maxUses - v.remaining,
    });
    else if (v.remaining !== prior.remaining) await write.update('finance_vouchers', 'voucher_id', id, {
      allocated_uses: row.maxUses - v.remaining,
    });
  }
  for (const [id, b] of after.bills) await billRows(write, before.bills.get(id), b, after);
  for (const [id, r] of after.refunds) {
    const prior = before.refunds.get(id);
    const fields = {
      status: r.status, points_restored: r.pointsRestored, points_reversed: r.pointsReversed,
      provider_ref: after.refundReferences.get(id),
    };
    if (!prior) {
      const b = find(after.bills.get(r.obligationId));
      const attemptId = after.extraReversals.has(id) ? r.adjustmentId : b.intent.latestAttempt?.attemptId;
      await write.insert('payment_refunds', {
        obligation_id: r.obligationId, refund_id: id, adjustment_id: r.adjustmentId, account_id: b.source.accountId,
        attempt_id: r.cashPaise ? attemptId : undefined, cash_paise: r.cashPaise, benefit_paise: r.benefitPaise,
        ...fields,
      });
    } else if (r.status !== prior.status || before.refundReferences.get(id) !== fields.provider_ref) {
      await write.update('payment_refunds', 'refund_id', id, fields);
    }
  }
  await payouts(write, before, after);
  for (const [k, row] of after.cases) {
    const prior = before.cases.get(k);
    if (prior?.version === row.version) continue;
    const fields = {
      status: row.status, settlement_date: row.settlementDate,
      evidence_id: after.resolutions.get(row.caseId) ?? row.followUp?.evidenceId ?? (row.status === 'RESOLVED' ? k : undefined),
      owner_id: row.followUp?.ownerId, next_action: row.followUp?.nextAction, next_action_at: row.followUp?.nextActionAt,
    };
    if (prior) await write.update('finance_cases', 'case_id', row.caseId, fields);
    else await write.insert('finance_cases', {
      case_id: row.caseId, obligation_id: row.obligationId, category: row.category,
      amount_paise: row.amountPaise, opened_at: row.openedAt, ...fields,
    });
  }
  for (const [date, report] of after.days) {
    if (report.status !== 'CLOSED' || before.days.get(date)?.status === 'CLOSED') continue;
    await write.one('INSERT INTO finance_days VALUES ($1,$2,$3,$4,statement_timestamp(),$5)', [date, report.version, date]);
  }
}
