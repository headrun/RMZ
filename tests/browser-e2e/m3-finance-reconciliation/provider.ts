import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Output } from '@rmz/contracts';
import { createPaymentSimulator, type Delivery, type PaymentExchange } from '../../../packages/connectors/commerce/src/index.ts';
import type { Source } from '../../../services/payments-and-finance/src/index.ts';
import { inSite, iso, outlet, site, worker } from '../../../tools/headrun/options/commerce/common.ts';
import { simulation } from '../../../tools/headrun/options/commerce/settlement.ts';
import { pilotGuestId } from '../../../tools/headrun/visits/guest-client.ts';

type Payout = Output<'getPartnerPayouts'>['items'][number];
type Intent = Output<'getPaymentIntent'>;
const route = { tenantId: site.tenant, campusId: site.campus, accountId: simulation,
  environment: 'SIMULATION', vendor: 'razorpay', interfaceVersion: 'v1' } as const;
function unwrap<T>(reply: { ok: true; value: T } | { ok: false; error: { code: string } }) {
  if (!reply.ok) throw new Error('Payment connector: ' + reply.error.code);
  return reply.value;
}

// This private connector is bound to one already persisted browser checkout.
// Its actual signed webhook inbox is separate from the durable service journal.
export async function signedCapture({ source, intent }: { source: Source; intent: Intent }) {
  const { latestAttempt: attempt, obligationId } = intent;
  assert(inSite(source) && source.accountId === simulation && source.sourceType === intent.sourceType &&
    source.sourceId === intent.sourceId && source.grossPaise === intent.grossPaise && source.methods.includes('CARD'));
  const food = source.sourceType === 'FOOD';
  if (food) {
    assert(source.partnerId === outlet && source.resourceId === outlet && source.payerRole === 'employee');
  } else {
    assert(source.sourceType === 'PARKING' && source.obligationId === obligationId && source.resourceId === source.sourceId &&
      !source.partnerId && source.payerRole === 'visitor' && pilotGuestId.safeParse(source.payerId).success &&
      source.visit?.towerId === 'desk-a' && source.visit.visitId && source.visit.entitlementId && source.visit.memberId);
  }
  assert(attempt?.status === 'PENDING' && attempt.method === 'CARD' && attempt.amountPaise === intent.cashDuePaise);
  const { attemptId, amountPaise } = attempt;
  const identity = { route, obligationId, attemptId };
  const charge = { ...identity, channel: food ? 'EMPLOYEE' : 'VISITOR_WEB', currency: 'INR', method: attempt.method, amountPaise,
    source: food ? { sourceType: 'FOOD', sourceId: source.sourceId, outletId: outlet, mealEligible: !!source.mealEligible }
      : { sourceType: 'PARKING', sourceId: source.sourceId } } satisfies Extract<PaymentExchange, { operation: 'startCheckout' }>['input'];
  const authority = (op: PaymentExchange['operation']) => worker('payments-and-finance', route.accountId,
    ['payments-and-finance.' + op, ...(op === 'lookupPayment' ? ['payments-and-finance.verifyReturn'] : [])]);
  const context = (op: PaymentExchange['operation']) => ({
    authority: authority(op),
    correlationId: obligationId, operationId: randomUUID(),
  });
  type Instruction = Extract<PaymentExchange, { operation: 'submitInstruction' }>['input'];
  let approved: Instruction | undefined;
  const api = createPaymentSimulator({
    now: Date.now, route, seed: randomUUID(),
    policy: { methods: [{ method: 'CARD', flow: 'HOSTED', minimumPaise: 100 }],
      partialRefund: false, refundAfterPayout: false, transferReversal: false, disputes: 'SEPARATE_INSTRUCTIONS' },
    async authorize(ctx, request) {
      if (!isDeepStrictEqual(authority(request.operation), ctx.authority)) return false;
      switch (request.operation) {
        case 'startCheckout': return isDeepStrictEqual(request.input, charge);
        case 'lookupPayment': return isDeepStrictEqual(request.input, identity);
        case 'submitInstruction': return isDeepStrictEqual(request.input, approved);
        case 'statement': return isDeepStrictEqual(request.input.route, route);
        default: return false;
      }
    },
  });
  const launch = unwrap(await api.startCheckout(context('startCheckout'), charge));
  assert('providerOrderId' in launch);
  api.admin.observe(attemptId, 'CAPTURED');
  const payment = unwrap(await api.verifyReturn(context('lookupPayment'), identity, api.admin.checkoutReturn(attemptId)));
  assert(payment.status === 'CAPTURED' && payment.providerOrderId === launch.providerOrderId &&
    payment.amountPaise === amountPaise && !payment.refundedPaise);
  const { providerPaymentId, providerOrderId } = payment;
  async function deliver(body: Delivery) {
    const results = await Promise.all([api.receiveCallback(body), api.receiveCallback(body)]);
    assert.deepEqual(results.sort(), ['DUPLICATE', 'QUEUED']);
    const changedHeader = await api.receiveCallback({ ...body, eventId: randomUUID() });
    assert.equal(changedHeader, 'DUPLICATE');
    return [...results, changedHeader];
  }
  const paymentCallbacks = await deliver(api.admin.callback(attemptId, randomUUID()));
  const lookup = async () => {
    const observed = unwrap(await api.lookupPayment(context('lookupPayment'), identity));
    assert.deepEqual(observed, payment);
    return { obligationId, attemptId, accountId: simulation, providerRef: providerPaymentId,
      amountPaise, currency: 'INR', status: 'CAPTURED' } as const;
  };

  async function settle(payout: Payout, termsVersion: number, instructionId: string, amount: number) {
    assert(food && payout.obligationId === obligationId && payout.heldPaise > 0 &&
      amount === payout.payablePaise - payout.heldPaise && amount <= amountPaise);
    approved = { ...identity, amountPaise: amount, instructionId, kind: 'PAYOUT',
      approvalId: payout.payoutId, payoutId: payout.payoutId, captureId: providerPaymentId,
      termsId: payout.termsId, termsVersion, dueAt: payout.dueAt, currency: 'INR',
      payee: { kind: 'OUTLET', outletId: outlet } };
    const submit = () => api.submitInstruction(context('submitInstruction'), approved!);
    const response = unwrap(await submit());
    assert.equal(response.status, 'PROCESSED');
    assert.deepEqual(unwrap(await submit()), response);
    assert.equal(api.admin.calls('submitInstruction'), 1);
    const now = Date.now();
    const settlement = { status: 'SETTLED', settlementId: randomUUID(), settledAt: iso(now), bankRef: randomUUID() } as const;
    const { providerRef } = response;
    const statement = { providerOrderId, providerPaymentId, providerRef, rowId: randomUUID(),
      kind: 'PAYOUT', currency: 'INR', amountPaise: amount, creditPaise: 0, debitPaise: amount,
      feesPaise: 0, taxPaise: 0, settlement } as const;
    api.admin.statement([statement]);
    const callbacks = await deliver(api.admin.settlementCallback(settlement.settlementId, randomUUID()));
    const evidence = unwrap(await api.statement(context('statement'), { route, from: iso(now - 60_000), until: iso(now + 60_000) }));
    assert.deepEqual(evidence.rows, [statement]);
    return { callbacks, settlement, providerRef, queued: (await api.admin.inbox()).length,
      transfers: api.admin.calls('submitInstruction') };
  }
  return { lookup, settle, paymentCallbacks, queued: (await api.admin.inbox()).length,
    checkouts: api.admin.calls('startCheckout') };
}
