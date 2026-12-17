import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Authority, Output } from '@rmz/contracts';
import { createPaymentSimulator } from '../../packages/connectors/commerce/src/index.ts';
import type { Verification } from '../../services/payments-and-finance/src/index.ts';
import { valueOf } from './commerce-fixtures.ts';
import { site } from './guest-claim-owners.ts';

export const parkingAccount = 'synthetic-visitor-parking';

// Simulate only the external rail. S08 owns the attempt, amount and reconciliation.
// Re-read the pending attempt before authorising every provider request.
export async function checkout(
  now: () => number, sourceId: string, started: Output<'startPaymentAttempt'>,
  pending: () => Promise<{ accountId: string; obligationId: string; attempt: typeof started.attempt }[]>,
  food?: { accountId: string; source: { sourceType: 'FOOD'; sourceId: string; outletId: string; mealEligible: boolean } },
) {
  const accountId = food?.accountId ?? parkingAccount;
  const route = { tenantId: site.tenant, campusId: site.campus, vendor: 'razorpay', accountId,
    environment: 'SIMULATION', interfaceVersion: 'v1' } as const;
  const operator: Authority = {
    ...site, resource: accountId, principal: 'synthetic-connector', role: 'payments-and-finance',
    grantId: randomUUID(), sessionId: randomUUID(), grantVersion: 1, permissions: [
      'payments-and-finance.startCheckout', 'payments-and-finance.lookupPayment', 'payments-and-finance.verifyReturn',
    ],
  };
  const { obligationId, attempt } = started;
  assert.equal(attempt.method, 'UPI');
  assert.equal(attempt.status, 'PENDING');
  const key = { route, obligationId, attemptId: attempt.attemptId };
  const source = food?.source ?? { sourceType: 'PARKING', sourceId } as const;
  assert.equal(source.sourceId, sourceId);
  const provider = createPaymentSimulator({
    route, now, seed: 'synthetic-visitor-' + source.sourceType,
    policy: { methods: [{ method: 'UPI', flow: 'REDIRECT', minimumPaise: 100 }],
      partialRefund: false, transferReversal: false, refundAfterPayout: false, disputes: 'SEPARATE_INSTRUCTIONS' },
    async authorize({ authority }, request) {
      if (!isDeepStrictEqual(authority, operator) ||
          !isDeepStrictEqual(await pending(), [{ accountId, obligationId, attempt }])) return false;
      if (request.operation !== 'startCheckout' && request.operation !== 'lookupPayment') return false;
      if (request.input.attemptId !== key.attemptId || request.input.obligationId !== obligationId) return false;
      return request.operation === 'lookupPayment' || (isDeepStrictEqual(request.input.source, source) &&
        request.input.channel === 'VISITOR_WEB' && request.input.amountPaise === attempt.amountPaise &&
        request.input.method === attempt.method);
    },
  });
  const context = () => ({ authority: operator, operationId: randomUUID(), correlationId: randomUUID() });
  const launch = valueOf(await provider.startCheckout(context(), {
    ...key, source, method: 'UPI', amountPaise: attempt.amountPaise, channel: 'VISITOR_WEB', currency: 'INR',
  }));
  assert('flow' in launch && launch.flow === 'REDIRECT');
  assert.equal(valueOf(await provider.lookupPayment(context(), key)).status, 'PENDING');
  async function capture(): Promise<Verification> {
    provider.admin.observe(key.attemptId, 'CAPTURED');
    const proof = valueOf(await provider.verifyReturn(context(), key, provider.admin.checkoutReturn(key.attemptId)));
    assert.equal(proof.status, 'CAPTURED');
    assert.equal(provider.admin.calls('startCheckout'), 1);
    return { obligationId: proof.obligationId, attemptId: proof.attemptId, status: proof.status,
      amountPaise: proof.amountPaise, currency: proof.currency, accountId: proof.route.accountId,
      providerRef: proof.providerPaymentId };
  }
  return { capture };
}
