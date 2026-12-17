import type { Output } from '@rmz/contracts';
import { createPostgresService as createPayments, type Source } from '../../../../services/payments-and-finance/src/index.ts';
import type { FixtureContext } from '../../runtime/types.ts';
import { call, employeeGrant, inSite, key, privateDb, requireThat, site, worker, type Databases, type Options } from './common.ts';

type Intent = Output<'getPaymentIntent'>;
type Automatic = 'FASTAG' | 'TIMEOUT' | 'HOST_BILLING';
export const simulation = 'headrun-test-checkout-v1';
const processor = worker('payments-worker', site.campus, [
  'payments-and-finance.paymentInstruction', 'payments-and-finance.verifyAttempt',
  'payments-and-finance.confirmRefund', 'payments-and-finance.parkingExit',
  'payments-and-finance.deliveryCompleted', 'payments-and-finance.bookingConfirmed', 'payments-and-finance.posReview',
]);

// Closed, local simulator. No callback endpoint, provider credentials or
// client-chosen outcome. Decisions are derived only from durable instructions
// on the pilot account. A restart preserves the original pending deadline.
export function settlement(db: Databases['payments-and-finance'], policy: Options['payments-and-finance'], ctx?: FixtureContext) {
  const service = createPayments(policy, privateDb(db, processor));
  const inspect = (id: string) => service.run(processor, 'payments-and-finance.paymentInstruction',
    s => s.paymentInstruction(site, id));

  async function refund(intent: Intent) {
    if (intent.status !== 'REVERSING') return intent;
    const original = await inspect(intent.obligationId);
    if (original.intent.status === 'REVERSED') return original.intent;
    const [due] = original.refunds;
    requireThat(original.source.accountId === simulation && inSite(original.source) && original.refunds.length === 1 &&
      original.intent.latestAttempt?.status === 'CAPTURED' && due.cashPaise === original.intent.cashDuePaise &&
      due.obligationId === intent.obligationId && due.cashPaise > 0);
    await service.run(processor, 'payments-and-finance.confirmRefund', s =>
      s.confirmRefund(site, due.refundId, due.cashPaise, key('pilot-refund', simulation, due.refundId)));
    return (await inspect(intent.obligationId)).intent;
  }

  async function verify(current: Intent, automatic?: Automatic, released = false) {
    const original = await inspect(current.obligationId);
    const { source, intent, pendingSince } = original;
    const attempt = intent.latestAttempt;
    if (attempt?.status !== 'PENDING' || current.latestAttempt?.attemptId !== attempt.attemptId) return refund(intent);
    requireThat(inSite(source) && source.accountId === simulation && pendingSince && source.methods.includes(attempt.method) &&
      attempt.amountPaise === intent.cashDuePaise && intent.grossPaise === source.grossPaise);
    const scenario = ctx?.testScenarios?.payment(intent.obligationId);
    if (scenario === 'PENDING') return intent;
    if (!scenario && attempt.method === 'UPI' && Date.now() - Date.parse(pendingSince) < 5_000) return intent;
    if (!scenario && attempt.method === 'FASTAG' && (!automatic || (automatic === 'TIMEOUT' && !released))) return intent;
    requireThat((attempt.method !== 'HOST_BILLING' || automatic === 'HOST_BILLING' &&
      source.sourceType === 'PARKING' && source.payerRole === 'employee') &&
      (attempt.method !== 'FASTAG' || source.sourceType === 'PARKING') &&
      (attempt.method !== 'MEAL_CARD' || source.sourceType === 'FOOD' && source.mealEligible));
    const status = attempt.method === 'HOST_BILLING' ? 'BILLED' :
      scenario && scenario !== 'REPLAY' ? scenario :
        attempt.method === 'MEAL_CARD' ? 'DECLINED' : automatic === 'TIMEOUT' ? 'FAILED' : 'CAPTURED';
    const result = await service.run(processor, 'payments-and-finance.verifyAttempt', s => s.verifyAttempt(site, {
      obligationId: intent.obligationId, attemptId: attempt.attemptId, accountId: simulation,
      providerRef: key('pilot-verification', simulation, attempt.attemptId), currency: 'INR',
      amountPaise: attempt.amountPaise, status,
    }));
    return refund(result);
  }

  // Mobility owns the original obligation. A staff command has no authority to
  // choose an amount, customer or payment result. Only the issued exit can bind them.
  async function exit(source: Source, current: () => boolean, released: boolean, automatic?: Automatic) {
    const { sourceId, sourceType, obligationId, payerRole } = source;
    const active = () => current() && (payerRole === 'visitor' ? !!source.visit && !automatic :
      payerRole === 'employee' && !!ctx && !!automatic && !!source.employmentId &&
      employeeGrant(ctx, source.payerId)?.resource === source.employmentId &&
      !!employeeGrant(ctx, source.payerId, source.resourceId, 'mobility.getParkingSession'));
    requireThat(inSite(source) && sourceType === 'PARKING' && obligationId && active() &&
      source.accountId === simulation, 'FORBIDDEN');
    const owner = worker('mobility', sourceId, ['payments-and-finance.createPaymentIntent',
      'payments-and-finance.startPaymentAttempt', 'payments-and-finance.lookup']);
    const permissions = privateDb(db, owner);
    const client = createPayments({ ...policy, source: (scope, ref) => inSite(scope) && ref.sourceType === sourceType &&
      ref.sourceId === sourceId && active() ? source : undefined },
    { ...permissions, verify: (actor, permission) => active() && permissions.verify(actor, permission) });
    await call(client, owner, 'createPaymentIntent', { sourceId, sourceType }, key('exit', sourceId));
    const read = () => client.run(owner, 'payments-and-finance.lookup', s => s.lookup(site, sourceType, sourceId));
    let intent = await read();
    requireThat(intent.obligationId === obligationId && intent.grossPaise === source.grossPaise);
    if (intent.status === 'OPEN' && !intent.latestAttempt && automatic) {
      await call(client, owner, 'startPaymentAttempt', { id: obligationId,
        method: automatic === 'HOST_BILLING' ? 'HOST_BILLING' : 'FASTAG',
        expectedVersion: intent.version }, key('automatic', sourceId));
      intent = await read();
    }
    if (released) await service.run(processor, 'payments-and-finance.parkingExit',
      s => s.parkingExit(site, sourceId, obligationId));
    return intent.latestAttempt?.method === 'FASTAG' || intent.latestAttempt?.method === 'HOST_BILLING'
      ? verify(intent, automatic, released) : intent;
  }

  return { verify, refund, exit, inspect,
    posReview: (orderId: string, obligation: string) => service.run(processor, 'payments-and-finance.posReview',
      s => s.posReview(site, orderId, obligation)),
    bookingConfirmed: (id: string, obligation: string) => service.run(processor, 'payments-and-finance.bookingConfirmed',
      s => s.bookingConfirmed(site, id, obligation)),
    delivered: (orderId: string) => service.run(processor, 'payments-and-finance.deliveryCompleted',
      s => s.deliveryCompleted(site, orderId)),
  };
}
