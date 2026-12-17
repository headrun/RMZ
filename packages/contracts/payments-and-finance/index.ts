import { z } from 'zod';
import { id, instant, revision, paise } from '@rmz/contracts/core';
import type { Domain } from '@rmz/contracts/core';

const source = {
  sourceType: z.enum(['PARKING', 'EV', 'FOOD', 'BOOKING', 'EVENT']),
  sourceId: id,
};
const funding = z.strictObject({ obligationId: id, ...source });
const method = z.enum(['UPI', 'CARD', 'MEAL_CARD', 'FASTAG', 'HOST_BILLING']);
const flow = z.enum(['HOSTED', 'REDIRECT', 'AUTOMATIC']);
const attempt = z.strictObject({
  attemptId: id, method, amountPaise: paise.positive(),
  status: z.enum(['RESERVED', 'PENDING', 'DECLINED', 'FAILED', 'CAPTURED', 'BILLED']),
});
const intent = funding.extend({
  version: revision, grossPaise: paise, discountPaise: paise, benefitPaise: paise, cashDuePaise: paise,
  status: z.enum(['OPEN', 'PENDING', 'CONFIRMED', 'COMMITTED', 'REVERSING', 'PARTIALLY_REVERSED',
    'REVERSED', 'EXPIRED', 'REJECTED', 'REVIEW']),
  latestAttempt: attempt.optional(), receiptId: id.optional(), capturedAt: instant.optional(),
});
const refund = z.strictObject({
  refundId: id, obligationId: id, adjustmentId: id, version: revision, refundedAt: instant.optional(),
  reason: z.enum(['EXPIRED', 'CANCELLED', 'REJECTED', 'ADJUSTMENT']).optional(),
  cashPaise: paise, benefitPaise: paise, pointsRestored: revision, pointsReversed: revision,
  status: z.enum(['RESERVED', 'PENDING', 'REVERSED', 'REVIEW']),
});
const voucher = z.strictObject({
  beneficiaryId: id, useFor: z.enum(['FOOD', 'PARKING', 'BOOKING']), resourceId: id,
  scheduleId: id, validFrom: instant, expiresAt: instant, maxUses: z.int().positive(),
  benefit: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('DISCOUNT'), basisPoints: z.int().min(1).max(9999) }),
    z.strictObject({ kind: z.literal('FREE_USE') }),
  ]),
});
const terms = z.strictObject({
  partnerKind: z.enum(['OUTLET', 'ORGANISER']), partnerShareBps: z.int().min(0).max(10000),
  dueBasis: z.enum(['FULFILMENT', 'POST_EVENT']), delayDays: z.int().nonnegative(),
  effectiveAt: instant, rulesId: id,
});
const approvedTerms = terms.extend({ partnerId: id, termsId: id, version: revision });
const payout = z.strictObject({
  payoutId: id, obligationId: id, termsId: id, version: revision, dueAt: instant, payablePaise: paise,
  heldPaise: paise, instructedPaise: paise, settledPaise: paise, settledAt: instant.optional(),
});
const dispute = z.strictObject({
  disputeId: id, payoutId: id, version: revision, contestedPaise: paise.positive(),
  status: z.enum(['HELD', 'RELEASED', 'ADJUSTED']),
});
const page = { cursor: id.optional(), limit: z.int().min(1).max(100).optional() };
const businessDay = z.iso.date();
const daily = z.strictObject({
  businessDay, version: revision, collectedPaise: paise, benefitPaise: paise, refundedPaise: paise,
  payoutPaise: paise, retainedPaise: paise, feesPaise: paise, taxesPaise: paise, heldPaise: paise,
  carriedPaise: paise, unexplainedCount: revision, status: z.enum(['OPEN', 'BLOCKED', 'CLOSED']),
});
const followUp = {
  evidenceId: id, ownerId: id, nextAction: z.enum(['CHECK_PROVIDER', 'REQUEST_PAYMENT', 'FINANCE_REVIEW']),
  nextActionAt: instant,
};
const exception = z.strictObject({
  caseId: id, obligationId: id, version: revision, amountPaise: paise, openedAt: instant,
  category: z.enum(['UNPAID', 'PENDING', 'DISPUTE', 'UNEXPLAINED']),
  status: z.enum(['OPEN', 'DOCUMENTED', 'RESOLVED']), settlementDate: businessDay.optional(),
  followUp: z.strictObject(followUp).optional(),
});

const order = { sourceType: 'FOOD', sourceId: 'order-8' };
const sale = {
  ...order, obligationId: 'ob-8', grossPaise: 20000, discountPaise: 4000,
  benefitPaise: 0, cashDuePaise: 16000,
};
const card = { attemptId: 'attempt-8', method: 'MEAL_CARD', amountPaise: 16000 };
const correction = {
  refundId: 'refund-8', obligationId: 'ob-8', adjustmentId: 'cancel-8', cashPaise: 16000,
  benefitPaise: 0, pointsRestored: 0, pointsReversed: 16,
};
const benefitVouchers = z.array(voucher.omit({ beneficiaryId: true })
        .extend({ voucherId: id, remainingUses: revision, version: revision })).max(100);
const lunch = {
  useFor: 'FOOD', resourceId: 'outlet-8', scheduleId: 'lunch-ist',
  validFrom: '2026-12-01T00:00:00Z', expiresAt: '2027-01-01T00:00:00Z', maxUses: 4,
  benefit: { kind: 'DISCOUNT', basisPoints: 2000 },
};
const issue = { ...lunch, beneficiaryId: 'person-8' };
const agreement = {
  partnerKind: 'ORGANISER', partnerShareBps: 8800, dueBasis: 'POST_EVENT',
  delayDays: 1, effectiveAt: '2026-12-01T00:00:00Z', rulesId: 'rules-12',
};
const hold = { payoutId: 'payout-8', disputeId: 'dispute-8', contestedPaise: 50000 };
const day = { businessDay: '2026-12-15' };
const report = {
  ...day, collectedPaise: 4000000, benefitPaise: 0, refundedPaise: 0, payoutPaise: 3470000,
  retainedPaise: 480000, feesPaise: 0, taxesPaise: 0, heldPaise: 50000,
  carriedPaise: 50000, unexplainedCount: 0,
};
const pending = {
  caseId: 'case-8', obligationId: 'ob-event-8', amountPaise: 50000, category: 'DISPUTE',
  openedAt: '2026-12-15T06:00:00Z',
};
const review = {
  evidenceId: 'dispute-8', ownerId: 'reviewer-2', nextAction: 'FINANCE_REVIEW',
  nextActionAt: '2026-12-16T06:00:00Z',
};

export const domain = {
  name: 'payments-and-finance',
  operations: {
    createPaymentIntent: {
      method: 'POST', path: '/api/v1/payment-intents', permission: 'payments-and-finance.createPaymentIntent',
      input: z.strictObject({ ...source, voucherId: id.optional(), pointsToSpend: z.int().positive().optional() }),
      output: intent,
      example: { input: { ...order, voucherId: 'voucher-8' }, output: { ...sale, version: 1, status: 'OPEN' } },
    },
    getPaymentIntent: {
      method: 'GET', path: '/api/v1/payment-intents/{id}', permission: 'payments-and-finance.getPaymentIntent',
      input: z.strictObject({ id }), output: intent,
      example: {
        input: { id: 'ob-8' },
        output: { ...sale, version: 3, status: 'CONFIRMED', receiptId: 'receipt-8',
          latestAttempt: { ...card, status: 'CAPTURED' } },
      },
    },
    getPaymentMethods: {
      method: 'GET', path: '/api/v1/payment-intents/{id}/methods', permission: 'payments-and-finance.getPaymentMethods',
      input: z.strictObject({ id }), output: z.strictObject({
        version: revision, methods: z.array(z.strictObject({ method, flow })).max(5),
      }),
      example: { input: { id: 'ob-8' }, output: { version: 1, methods: [
        { method: 'UPI', flow: 'REDIRECT' }, { method: 'CARD', flow: 'HOSTED' },
        { method: 'MEAL_CARD', flow: 'HOSTED' },
      ] } },
    },
    startPaymentAttempt: {
      method: 'POST', path: '/api/v1/payment-intents/{id}/attempts', permission: 'payments-and-finance.startPaymentAttempt',
      input: z.strictObject({ id, expectedVersion: revision, method }),
      output: z.strictObject({ obligationId: id, version: revision, attempt, flow, checkoutHandle: id.optional() }),
      example: {
        input: { id: 'ob-8', expectedVersion: 1, method: 'MEAL_CARD' },
        output: { obligationId: 'ob-8', version: 2, attempt: { ...card, status: 'PENDING' },
          flow: 'HOSTED', checkoutHandle: 'checkout-8' },
      },
    },
    recordFundingDecision: {
      method: 'POST', path: '/api/v1/payment-intents/{id}/decisions', permission: 'payments-and-finance.recordFundingDecision',
      input: z.strictObject({ id, expectedVersion: revision, decisionId: id,
        decision: z.enum(['POS_ACCEPTED', 'POS_REJECTED', 'COMMITTED', 'EXPIRED', 'REJECTED', 'CANCELLED']) }),
      output: intent,
      example: {
        input: { id: 'ob-8', expectedVersion: 3, decisionId: 'pos-8', decision: 'POS_ACCEPTED' },
        output: { ...sale, version: 4, status: 'COMMITTED', receiptId: 'receipt-8',
          latestAttempt: { ...card, status: 'CAPTURED' } },
      },
    },
    createRefund: {
      method: 'POST', path: '/api/v1/refunds', permission: 'payments-and-finance.createRefund',
      input: z.strictObject({ obligationId: id, expectedVersion: revision, adjustmentId: id }),
      output: refund,
      example: { input: { obligationId: 'ob-8', expectedVersion: 4, adjustmentId: 'cancel-8' },
        output: { ...correction, version: 1, status: 'RESERVED', pointsReversed: 0 } },
    },
    getRefund: {
      method: 'GET', path: '/api/v1/refunds/{id}', permission: 'payments-and-finance.getRefund',
      input: z.strictObject({ id }), output: refund,
      example: { input: { id: 'refund-8' }, output: { ...correction, version: 2, status: 'REVERSED' } },
    },
    listMyPaymentActivity: {
      method: 'GET', path: '/api/v1/payment-activity', permission: 'payments-and-finance.listMyPaymentActivity',
      input: z.strictObject({ obligationId: id.optional(), ...page }),
      output: z.strictObject({ nextCursor: id.optional(), items: z.array(z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('PAYMENT'), payment: intent, rewards: z.strictObject({
          earned: revision, spent: revision, restored: revision, reversed: revision, postedAt: instant,
        }).optional() }),
        z.strictObject({ kind: z.literal('REFUND'), refund }),
      ])).max(100), rewards: z.strictObject({ availablePoints: revision, paisePerPoint: paise,
        vouchers: benefitVouchers }).optional() }),
      example: { input: { limit: 1 }, output: { nextCursor: 'cursor-8', items: [
        { kind: 'REFUND', refund: { ...correction, version: 2, status: 'REVERSED' } },
      ] } },
    },
    issueVoucher: {
      method: 'POST', path: '/api/v1/vouchers', permission: 'payments-and-finance.issueVoucher',
      input: voucher.extend({ issuanceId: id }), output: voucher.extend({ voucherId: id, version: revision }),
      example: { input: { ...issue, issuanceId: 'issue-8' }, output: { ...issue, voucherId: 'voucher-8', version: 1 } },
    },
    getPaymentBenefits: {
      method: 'GET', path: '/api/v1/payment-benefits', permission: 'payments-and-finance.getPaymentBenefits',
      input: z.strictObject({ ...source, ...page }),
      output: z.strictObject({ availablePoints: revision, vouchers: benefitVouchers, nextCursor: id.optional() }),
      example: { input: order, output: { availablePoints: 120, vouchers: [
        { ...lunch, voucherId: 'voucher-8', remainingUses: 4, version: 1 },
      ] } },
    },
    setPartnerTerms: {
      method: 'POST', path: '/api/v1/finance/partners/{id}/terms', permission: 'payments-and-finance.setPartnerTerms',
      input: terms.extend({ id, expectedVersion: revision, approvalId: id }),
      output: approvedTerms,
      example: { input: { ...agreement, id: 'organiser-8', expectedVersion: 1, approvalId: 'approval-8' },
        output: { ...agreement, partnerId: 'organiser-8', termsId: 'terms-8', version: 2 } },
    },
    getPartnerTerms: {
      method: 'GET', path: '/api/v1/finance/partners/{id}/terms', permission: 'payments-and-finance.getPartnerTerms',
      input: z.strictObject({ id, termsId: id.optional() }), output: approvedTerms,
      example: { input: { id: 'organiser-8', termsId: 'terms-8' },
        output: { ...agreement, partnerId: 'organiser-8', termsId: 'terms-8', version: 2 } },
    },
    getPartnerPayouts: {
      method: 'GET', path: '/api/v1/finance/partners/{id}/payouts', permission: 'payments-and-finance.getPartnerPayouts',
      input: z.strictObject({ id, ...page }),
      output: z.strictObject({ items: z.array(payout).max(100), nextCursor: id.optional() }),
      example: { input: { id: 'organiser-8' }, output: { items: [
        { payoutId: 'payout-8', obligationId: 'ob-event-8', termsId: 'terms-8', version: 3, dueAt: '2026-12-15T08:00:00Z',
          payablePaise: 3520000, heldPaise: 50000, instructedPaise: 3470000, settledPaise: 3470000 },
      ] } },
    },
    openPayoutDispute: {
      method: 'POST', path: '/api/v1/payouts/{id}/disputes', permission: 'payments-and-finance.openPayoutDispute',
      input: z.strictObject({ id, expectedVersion: revision, contestedPaise: paise.positive(), evidenceId: id }),
      output: dispute,
      example: { input: { id: 'payout-8', expectedVersion: 1, contestedPaise: 50000, evidenceId: 'claim-8' },
        output: { ...hold, version: 1, status: 'HELD' } },
    },
    resolvePayoutDispute: {
      method: 'POST', path: '/api/v1/payout-disputes/{id}/resolve', permission: 'payments-and-finance.resolvePayoutDispute',
      input: z.strictObject({ id, expectedVersion: revision, resolution: z.enum(['RELEASE', 'ADJUST']), evidenceId: id }),
      output: dispute,
      example: { input: { id: 'dispute-8', expectedVersion: 1, resolution: 'RELEASE', evidenceId: 'decision-8' },
        output: { ...hold, version: 2, status: 'RELEASED' } },
    },
    getFinanceTrace: {
      method: 'GET', path: '/api/v1/finance/obligations/{id}/entries', permission: 'payments-and-finance.getFinanceTrace',
      input: z.strictObject({ id, ...page }),
      output: z.strictObject({ obligation: intent, nextCursor: id.optional(),
        entries: z.array(z.strictObject({
          journalId: id, legNo: z.int().positive(), debitAccount: id, creditAccount: id,
          amountPaise: paise.positive(), referenceId: id, postedAt: instant,
          reverses: z.strictObject({ journalId: id, legNo: z.int().positive() }).optional(),
        })).max(100) }),
      example: { input: { id: 'ob-8' }, output: {
        obligation: { ...sale, status: 'CONFIRMED', version: 3, receiptId: 'receipt-8',
          latestAttempt: { ...card, status: 'CAPTURED' } },
        entries: [{ journalId: 'journal-8', legNo: 1, debitAccount: 'gateway-receivable',
          creditAccount: 'funding-clearing', amountPaise: 16000, referenceId: 'capture-8',
          postedAt: '2026-12-15T07:00:00Z' }],
      } },
    },
    getDailyReconciliation: {
      method: 'GET', path: '/api/v1/reconciliation/daily', permission: 'payments-and-finance.getDailyReconciliation',
      input: z.strictObject({ businessDay }), output: daily,
      example: { input: day, output: { ...report, version: 7, status: 'OPEN' } },
    },
    getReconciliationExceptions: {
      method: 'GET', path: '/api/v1/reconciliation/exceptions', permission: 'payments-and-finance.getReconciliationExceptions',
      input: z.strictObject({ businessDay, ...page }),
      output: z.strictObject({ items: z.array(exception).max(100), nextCursor: id.optional() }),
      example: { input: day, output: { items: [{ ...pending, version: 1, status: 'OPEN' }] } },
    },
    documentFinanceException: {
      method: 'POST', path: '/api/v1/reconciliation/exceptions/{id}/document', permission: 'payments-and-finance.documentFinanceException',
      input: z.strictObject({ id, expectedVersion: revision, ...followUp }), output: exception,
      example: { input: { id: 'case-8', expectedVersion: 1, ...review },
        output: { ...pending, version: 2, status: 'DOCUMENTED', followUp: review } },
    },
    closeReconciliationDay: {
      method: 'POST', path: '/api/v1/reconciliation/close', permission: 'payments-and-finance.closeReconciliationDay',
      input: z.strictObject({ businessDay, expectedVersion: revision }), output: daily,
      example: { input: { ...day, expectedVersion: 7 }, output: { ...report, version: 8, status: 'CLOSED' } },
    },
    getFinanceOperation: {
      method: 'GET', path: '/api/v1/finance/operations/{id}', permission: 'payments-and-finance.getFinanceOperation',
      input: z.strictObject({ id }),
      output: z.strictObject({ status: z.enum(['PENDING', 'COMMITTED', 'REVIEW']), resultId: id.optional() }),
      example: { input: { id: 'operation-8' }, output: { status: 'COMMITTED', resultId: 'ob-8' } },
    },
  },
  emits: {
    'payment.captured': z.strictObject({ obligationId: id, attemptId: id, captureId: id, amountPaise: paise.positive() }),
    'funding.confirmed': funding,
    'funding.reversed': funding.extend({ reversalId: id, extent: z.enum(['PARTIAL', 'FULL']) }),
  },
  consumes: ['payment.captured', 'parking.exit-authorised', 'delivery.completed', 'booking.confirmed',
    'identity.employee.offboarded'],
} as const satisfies Domain;
