import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority, type Input, type OperationName, type Output } from '../../packages/contracts/index.ts';
import { createPaymentSimulator, createPosSimulator } from '../../packages/connectors/commerce/src/index.ts';
import type { Service } from '../../packages/service-runtime/src/index.ts';
import type { Options as FoodOptions } from '../../services/food-ordering/src/index.ts';
import type {
  createService, Options as PaymentOptions, Scope, Source,
} from '../../services/payments-and-finance/src/index.ts';
import type { Options as RunnerOptions } from '../../services/runner-delivery/src/index.ts';

export const outlet = 'lunch-a';
const destinationId = 'workstation-a';
type Pending = ReturnType<ReturnType<typeof createService>['pending']>;
type Intent = Output<'getPaymentIntent'>;

export async function call<K extends OperationName>(
  service: Service, actor: Authority, operation: K, input: Input<K>, operationId: string = randomUUID(),
): Promise<Output<K>> {
  const meta = operations[operation];
  const response = await service.dispatch({
    domain: meta.permission.split('.')[0], operation, input, correlationId: randomUUID(),
    authority: actor, tenant: actor.tenant, campus: actor.campus,
    ...(meta.method === 'POST' && { operationId }),
  });
  return meta.output.parse(response) as Output<K>;
}

export function valueOf<T>(reply: { ok: true; value: T } | { ok: false; error: { code: string } }): T {
  if (!reply.ok) throw new Error(reply.error.code);
  return reply.value;
}

// Synthetic verified grants. The test starts at the service boundary, after gateway authentication.
// Service identities, human grants, scoped approval and destination records are separate fixtures.
export function createCommerceFixture(scope: Scope, now: () => number, ports: {
  lookup(actor: Authority, orderId: string): Intent | Promise<Intent>;
  pending(): Pending | Promise<Pending>;
  payments(): Service;
}) {
  const inScope = (candidate: Scope) => candidate.tenant === scope.tenant && candidate.campus === scope.campus;
  const clock = () => new Date(now()).toISOString();
  const merchant = {
    tenantId: scope.tenant, campusId: scope.campus, vendor: 'razorpay', environment: 'SIMULATION',
    accountId: 'meal-' + scope.campus, interfaceVersion: 'v1',
  } as const;
  const route = { ...merchant, outletId: outlet, locationId: 'tower-a', accountId: 'pos-' + scope.campus, vendor: 'test-pos' };
  const menu = { route, version: 1, asOf: clock(), items: [{ sku: 'meal', name: 'Lunch', pricePaise: 20_000, stock: 1 }] };

  const grants = new Map<string, Authority>();
  const current = (actor: Authority) => isDeepStrictEqual(grants.get(actor.grantId), actor);
  function issue(role: string, resource: string, permissions: string[], principal = role, area = scope): Authority {
    const grant: Authority = {
      ...area, principal, role, resource, permissions, grantVersion: 1, grantId: randomUUID(), sessionId: randomUUID(),
      ...(role === 'runner' && { shiftId: randomUUID() }),
    };
    grants.set(grant.grantId, structuredClone(grant));
    return grant;
  }
  const buyer = issue('employee', outlet, [
    'food-ordering.getOutletMenu', 'food-ordering.quoteFoodCart', 'food-ordering.placeFoodOrder',
    'food-ordering.getFoodOrder', 'food-ordering.getFoodPickupCode', 'payments-and-finance.createPaymentIntent',
    'payments-and-finance.getPaymentMethods', 'payments-and-finance.startPaymentAttempt',
    'payments-and-finance.getPaymentIntent', 'payments-and-finance.getPaymentBenefits',
  ], 'employee-a');
  const finance = issue('finance', scope.campus, [
    'payments-and-finance.setPartnerTerms', 'payments-and-finance.getFinanceTrace',
    'payments-and-finance.getDailyReconciliation', 'payments-and-finance.getPartnerPayouts',
  ]);
  const admin = issue('tenant-admin', scope.campus, ['payments-and-finance.issueVoucher']);
  const kitchen = issue('food-ordering', outlet, [
    'food-ordering.syncOutletMenu', 'food-ordering.menu', 'food-ordering.capabilities', 'food-ordering.drainEffects',
    'food-ordering.submit', 'food-ordering.lookup', 'food-ordering.consumeFoodEvent', 'food-ordering.reconcileFoodOrder',
  ]);
  const relay = issue('outbox-publisher', outlet, ['food-ordering.publishReadiness', 'runner-delivery.publishCompletions']);
  const worker = issue('delivery-worker', outlet, [
    'runner-delivery.consumeDeliveryEvent', 'runner-delivery.verifyDelivery', 'food-ordering.loadOrder',
  ]);
  const runnerPermissions = [
    'runner-delivery.listDeliveryJobs', 'runner-delivery.claimDelivery', 'runner-delivery.getDeliveryDestination',
    'runner-delivery.pickUpDelivery', 'runner-delivery.completeDelivery',
  ];
  const courier = issue('runner', outlet, runnerPermissions, 'runner-a');
  const other = issue('runner', outlet, runnerPermissions, 'runner-b');

  // Finance's synchronous source port receives a snapshot of the accepted server order.
  // Prices, beneficiary, fulfilment mode and outlet never come from checkout input.
  let source: Source | undefined;
  let owner: Authority | undefined;
  function projectOrder(authoritative: Output<'getFoodOrder'>) {
    const { orderId } = authoritative;
    if (owner && owner.resource !== orderId) throw new Error('unbound order');
    owner ??= issue('food-ordering', orderId, ['payments-and-finance.recordFundingDecision', 'payments-and-finance.lookup']);
    const ref = { sourceId: orderId, sourceType: 'FOOD' as const };
    source = { ...scope, ...ref, payerId: buyer.principal, payerRole: 'employee',
      resourceId: authoritative.outletId, partnerId: authoritative.outletId, grossPaise: authoritative.grossPaise,
      accountId: merchant.accountId, methods: ['MEAL_CARD'], mealEligible: true,
      feesPaise: 500, taxesPaise: 1_000, requiresDelivery: authoritative.fulfilment === 'DESK' };
    return ref;
  }
  const payments: PaymentOptions = {
    clock: now,
    source: (area, ref) => inScope(area) && ref.sourceType === 'FOOD' && ref.sourceId === source?.sourceId
      ? source : undefined,
    checkoutHandle: (area, _id, attempt) => inScope(area) ? 'session-' + attempt.attemptId : undefined,
    approveTerms: (area, terms) => inScope(area) && terms.id === outlet && terms.approvalId === 'approved-terms',
    approveVoucher: (area, voucher) => inScope(area) && voucher.beneficiaryId === buyer.principal &&
      voucher.resourceId === outlet && voucher.scheduleId === 'lunch' ? 'DISCOUNT' : undefined,
    onSchedule: (area, schedule) => inScope(area) && schedule === 'lunch',
  };
  const pos = createPosSimulator({
    route, now, seed: 'integration', menu, maxMenuAgeMs: 30_000,
    policy: { lookup: 'ORIGINAL_REFERENCE', preventsDuplicates: true, retryLimit: 1,
      reviewAfterMs: 60_000, cancellation: 'UNTIL_READY' },
    authorize: async ({ authority }, request) => {
      if (!current(authority) || authority.grantId !== kitchen.grantId) return false;
      if (request.operation === 'menu' || request.operation === 'capabilities') return true;
      if (!source || !owner || request.input.orderId !== source.sourceId || request.input.posReference !== source.sourceId) return false;
      const intent = await ports.lookup(owner, source.sourceId);
      if (request.operation === 'lookup') return ['CONFIRMED', 'COMMITTED'].includes(intent.status);
      return request.operation === 'submit' && intent.status === 'CONFIRMED' &&
        request.input.obligationId === intent.obligationId && request.input.grossPaise === intent.grossPaise &&
        request.input.fulfilment === 'DESK' && request.input.channel === 'EMPLOYEE';
    },
  });
  const food: FoodOptions = {
    clock, isCurrent: current, outlets: [{ name: 'Lunch', route, provider: pos, open: true }],
    destinationAllowed: (actor, id) => current(actor) && actor.grantId === buyer.grantId && id === destinationId,
    eligible: (ref, owner, id) => inScope(ref) && ref.outletId === outlet && ref.orderId === source?.sourceId &&
      owner.principal === buyer.principal && owner.grantId === buyer.grantId && current(buyer) && id === destinationId,
    getFunding: ref => owner && inScope(ref) && ref.outletId === outlet && ref.orderId === owner.resource
      ? ports.lookup(owner, ref.orderId) : null,
    recordFundingDecision: (ref, decision) => {
      if (!owner || !inScope(ref) || ref.outletId !== outlet || ref.orderId !== owner.resource) throw new Error('unbound order');
      return call(ports.payments(), owner, 'recordFundingDecision', decision, decision.decisionId);
    },
  };
  const runner: RunnerOptions = {
    clock, isCurrent: current,
    loadDestination: ref => inScope(ref) && ref.outletId === outlet && ref.customerId === buyer.principal &&
      ref.destinationId === destinationId ? { ...scope, destinationId, tower: 'A', floor: '2', desk: 'D1' } : null,
  };

  async function place(food: Service) {
    const payments = ports.payments();
    const validFrom = new Date(now() - 86_400_000).toISOString();
    const expiresAt = new Date(now() + 86_400_000).toISOString();
    const terms = await call(payments, finance, 'setPartnerTerms', {
      id: outlet, expectedVersion: 0, approvalId: 'approved-terms', partnerKind: 'OUTLET', partnerShareBps: 8000,
      dueBasis: 'FULFILMENT', delayDays: 0, effectiveAt: validFrom, rulesId: 'outlet-rules',
    });
    const voucher = await call(payments, admin, 'issueVoucher', {
      beneficiaryId: buyer.principal, resourceId: outlet, scheduleId: 'lunch', issuanceId: randomUUID(), useFor: 'FOOD',
      validFrom, expiresAt,
      benefit: { kind: 'DISCOUNT', basisPoints: 2000 }, maxUses: 1,
    });
    await call(food, kitchen, 'syncOutletMenu', { id: outlet, expectedVersion: 0 });
    const listing = await call(food, buyer, 'getOutletMenu', { id: outlet });
    const cart = await call(food, buyer, 'quoteFoodCart', {
      id: outlet, expectedVersion: listing.version, lines: [{ sku: listing.items[0].sku, quantity: 1 }],
    });
    const input: Input<'placeFoodOrder'> = {
      cartId: cart.cartId, expectedVersion: cart.version, fulfilment: { mode: 'DESK', destinationId },
    };
    const operationId = randomUUID();
    const placed = await call(food, buyer, 'placeFoodOrder', input, operationId);
    return { terms, voucher, input, operationId, placed };
  }

  async function openCheckout(
    terms: Output<'setPartnerTerms'>, intent: Output<'createPaymentIntent'>, started: Output<'startPaymentAttempt'>,
  ) {
    const { obligationId: id, sourceId: orderId } = intent;
    const ref = { sourceId: orderId, sourceType: 'FOOD' as const };
    const key = { route: merchant, obligationId: id, attemptId: started.attempt.attemptId };
    const operator = issue('payments-and-finance', merchant.accountId, [
      'payments-and-finance.startCheckout', 'payments-and-finance.lookupPayment', 'payments-and-finance.verifyReturn',
      'payments-and-finance.submitInstruction', 'payments-and-finance.lookupInstruction', 'payments-and-finance.statement',
    ]);
    const context = () => ({ authority: operator, operationId: randomUUID(), correlationId: randomUUID() });
    const gateway = createPaymentSimulator({
      route: merchant, now, seed: 'integration',
      policy: { methods: [{ method: 'MEAL_CARD', flow: 'HOSTED', minimumPaise: 100 }],
        partialRefund: true, transferReversal: true, refundAfterPayout: true, disputes: 'SEPARATE_INSTRUCTIONS' },
      authorize: async ({ authority }, request) => {
        if (!current(authority) || authority.grantId !== operator.grantId) return false;
        if (request.operation === 'statement') return Date.parse(request.input.from) === now() - 1_000 &&
          Date.parse(request.input.until) === now() + 1;
        if (!('attemptId' in request.input) || request.input.attemptId !== key.attemptId ||
          request.input.obligationId !== id) return false;
        if (request.operation === 'startCheckout') return request.input.amountPaise === intent.cashDuePaise &&
          request.input.source.sourceId === orderId && request.input.method === started.attempt.method;
        if (request.operation === 'lookupPayment') return true;
        const pending = await ports.pending();
        if (request.operation === 'lookupInstruction') {
          const { instructionId } = request.input;
          return pending.refunds.some(r => r.obligationId === id && r.refundId === instructionId) ||
            pending.transfers.some(t => t.accountId === merchant.accountId && t.instructionId === instructionId);
        }
        if (request.operation !== 'submitInstruction') return false;
        const instruction = request.input;
        if (instruction.kind === 'REFUND') return pending.refunds.some(r => r.refundId === instruction.reversalId &&
          r.cashPaise === instruction.amountPaise && r.obligationId === id);
        return instruction.kind === 'PAYOUT' && instruction.termsId === terms.termsId &&
          pending.transfers.some(t => t.instructionId === instruction.instructionId && t.payoutId === instruction.payoutId &&
            t.amountPaise === instruction.amountPaise && t.accountId === merchant.accountId);
      },
    });
    const checkout = valueOf(await gateway.startCheckout(context(), {
      ...key, source: { ...ref, outletId: outlet, mealEligible: true }, method: 'MEAL_CARD',
      channel: 'EMPLOYEE', currency: 'INR', amountPaise: started.attempt.amountPaise,
    }));
    return { key, context, gateway, checkout };
  }

  return { issue, current, buyer, finance, kitchen, relay, worker, courier, other, pos, clock,
    food, runner, payments, projectOrder, place, openCheckout };
}
