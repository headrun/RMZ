import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { envelope, type Authority, type Input, type Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/payments-and-finance';
import type { DurableContext } from '@rmz/service-runtime';
import { createService, type Options, type Source } from '../src/index.ts';
import { loadState } from '../src/records.ts';

const area = { tenant: 't', campus: 'c' };
const actor = (role: string, resource = area.campus): Authority => ({
  ...area, principal: role, role, resource, grantVersion: 1, sessionId: 'session', grantId: 'grant',
  permissions: Object.values(domain.operations).map(op => op.permission),
});

// Break reference identity between encrypted records, as a new transaction does. The
// PostgreSQL suite checks the actual SQL, grants and committed ciphertext separately.
function harness() {
  const records = new Map<string, unknown>();
  const publications: { key: string; type: string }[] = [];
  const sql: string[] = [];
  let affected = 1;
  const item: Source = {
    ...area, payerId: 'employee', payerRole: 'employee', sourceType: 'FOOD', sourceId: 'order', accountId: 'merchant',
    grossPaise: 10000, methods: ['UPI'], resourceId: 'outlet', partnerId: 'outlet', awardPoints: 10,
  };
  const options: Options = {
    source: () => item, clock: () => Date.parse('2025-01-01T01:00:00Z'),
    approveTerms: () => true, approveVoucher: () => 'REIMBURSED', onSchedule: () => true,
    checkoutHandle: () => 'handle', verifyEvidence: () => true, refundDue: () => 100,
  };
  function open(a: Authority) {
    const draft = structuredClone(records);
    function collection(name: string, initial: unknown) {
      if (!draft.has(name)) draft.set(name, initial);
      return draft.get(name);
    }
    let flush: () => Promise<void> = async () => {};
    const db = {
      actor: a, service: domain.name,
      client: { query: async (statement: string) => { sql.push(statement); return { rowCount: affected }; } },
      map: (name: string) => collection(name, new Map()),
      set: (name: string) => collection(name, new Set()),
      list: (name: string) => collection(name, []),
      beforeCommit: (fn: () => Promise<void>) => { flush = fn; },
      publish: (event: unknown, key: string) => {
        const data = envelope.parse(event);
        publications.push({ key, type: data.type });
      },
    } as unknown as DurableContext;
    const service = createService(options, db);
    return { db, service, async commit() {
      await flush();
      for (const [name, row] of draft) records.set(name, structuredClone(row));
    } };
  }
  async function call<K extends keyof typeof domain.operations>(a: Authority, operation: K, input: Input<K>) {
    const tx = open(a);
    const result = await tx.service.dispatch({
      ...area, domain: domain.name, operation, authority: a, correlationId: 'trace', operationId: randomUUID(), input,
    });
    await tx.commit();
    return result as Output<K>;
  }
  return { publications, sql, call, open, fail: () => { affected = 0; } };
}

test('independent records restore the attempt alias, preserve payout terms and project each new posting once', async () => {
  const h = harness();
  const buyer = actor('employee', 'outlet');
  const worker = actor('payments-worker');
  const finance = actor('finance');
  const terms = await h.call(finance, 'setPartnerTerms', {
    id: 'outlet', approvalId: 'approved', expectedVersion: 0, partnerKind: 'OUTLET', partnerShareBps: 8000,
    dueBasis: 'FULFILMENT', delayDays: 0, effectiveAt: '2024-01-01T00:00:00Z', rulesId: 'r',
  });
  const v = await h.call(actor('tenant-admin'), 'issueVoucher', {
    issuanceId: 'issue', beneficiaryId: 'employee', scheduleId: 'weekday', useFor: 'FOOD', resourceId: 'outlet',
    maxUses: 1, validFrom: '2024-12-01T00:00:00Z', expiresAt: '2025-02-01T00:00:00Z',
    benefit: { kind: 'DISCOUNT', basisPoints: 2000 },
  });
  const original = await h.call(buyer, 'createPaymentIntent', { sourceType: 'FOOD', sourceId: 'order', voucherId: v.voucherId });
  const id = original.obligationId;
  const { attempt } = await h.call(buyer, 'startPaymentAttempt', { id, expectedVersion: original.version, method: 'UPI' });
  const tx = h.open(worker);
  const loaded = loadState(tx.db);
  const b = loaded.bills.get(id)!;
  expect(b.intent.latestAttempt).toBe(b.attempts[0]);
  expect(b.terms).toBe(loaded.terms.get(terms.termsId));
  const confirmed = tx.service.verifyAttempt(area, { obligationId: id, attemptId: attempt.attemptId, currency: 'INR',
    providerRef: 'capture', status: 'CAPTURED', amountPaise: 8000, accountId: 'merchant' });
  await tx.commit();
  expect(h.publications).toEqual([{ key: attempt.attemptId, type: 'payment.captured' }, { key: id, type: 'funding.confirmed' }]);
  const accepted = await h.call(actor('food-ordering', 'order'), 'recordFundingDecision', {
    id, expectedVersion: confirmed.version, decisionId: 'accepted', decision: 'POS_ACCEPTED',
  });
  const p = (await h.call(actor('outlet', 'outlet'), 'getPartnerPayouts', { id: 'outlet' })).items[0];
  const dispute = await h.call(finance, 'openPayoutDispute', {
    id: p.payoutId, expectedVersion: p.version, contestedPaise: 1000, evidenceId: 'claim',
  });
  const payout = h.open(worker);
  const [first] = payout.service.runPayouts(area);
  expect(first.amountPaise).toBe(7000);
  await payout.commit();
  const bank = h.open(worker);
  bank.service.settleTransfer(area, first.instructionId, first.amountPaise, 'bank', 'settlement');
  await bank.commit();
  await h.call(finance, 'resolvePayoutDispute', {
    id: dispute.disputeId, expectedVersion: dispute.version, resolution: 'ADJUST', evidenceId: 'decision',
  });
  const partial = await h.call(finance, 'createRefund', {
    obligationId: id, adjustmentId: 'partial', expectedVersion: accepted.version,
  });
  const reversal = h.open(worker);
  reversal.service.confirmRefund(area, partial.refundId, partial.cashPaise, 'refund-reference');
  await reversal.commit();
  const before = h.sql.length;
  const trace = await h.call(finance, 'getFinanceTrace', { id });
  expect(h.sql).toHaveLength(before);
  expect(h.publications.at(-1)).toEqual({ key: partial.refundId, type: 'funding.reversed' });
  expect(h.sql.filter(q => q.startsWith('INSERT INTO finance_entries'))).toHaveLength(trace.entries.length);
  expect(h.sql.some(q => q.startsWith('UPDATE finance_entries'))).toBe(false);
});

test('failure to insert an obligation aborts the snapshot and publishes no funding event', async () => {
  const h = harness();
  await h.call(actor('finance'), 'setPartnerTerms', {
    id: 'outlet', approvalId: 'approved', expectedVersion: 0, partnerKind: 'OUTLET', partnerShareBps: 8000,
    dueBasis: 'FULFILMENT', delayDays: 0, effectiveAt: '2024-01-01T00:00:00Z', rulesId: 'r',
  });
  h.fail();
  await expect(h.call(actor('employee', 'outlet'), 'createPaymentIntent', {
    sourceType: 'FOOD', sourceId: 'order',
  })).rejects.toThrow('UNAVAILABLE');
  expect(loadState(h.open(actor('finance')).db).bills.size).toBe(0);
  expect(h.publications).toEqual([]);
});
