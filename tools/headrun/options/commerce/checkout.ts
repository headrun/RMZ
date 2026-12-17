import { isDeepStrictEqual } from 'node:util';
import type { Authority, Output } from '@rmz/contracts';
import { ServiceError } from '../../../../packages/service-runtime/src/index.ts';
import { createPostgresService as createPayments, type Source } from '../../../../services/payments-and-finance/src/index.ts';
import type { FixtureContext } from '../../runtime/types.ts';
import { applyMobilityPayment, applyMobilityUnpaid, mobilitySource } from '../operations/mobility.ts';
import { call, employmentFor, inSite, key, privateDb, requireThat, type Databases, type Options } from './common.ts';
import type { foodFlow } from './food.ts';
import type { Funding } from './funding.ts';
import type { reservations } from './reservations.ts';
import { simulation } from './settlement.ts';

type Intent = Output<'getPaymentIntent'>;
type Ref = Pick<Intent, 'sourceType' | 'sourceId'>;
type Price = Omit<Source, 'accountId' | 'methods'>;
export const paisePerPoint = 100;

function price(row: Price): Source {
  const employeeMeal = row.sourceType === 'FOOD' && row.payerRole === 'employee';
  const automatic = row.sourceType === 'PARKING' && row.payerRole === 'employee';
  return { ...row, accountId: simulation, methods: employeeMeal ? ['CARD', 'UPI', 'MEAL_CARD'] :
    automatic ? ['CARD', 'UPI', 'FASTAG'] : ['CARD', 'UPI'],
  ...(employeeMeal && { mealEligible: true, awardPoints: 5, paisePerPoint }) };
}

export function checkout(context: FixtureContext, options: Options, db: Databases, payments: Funding,
  food: ReturnType<typeof foodFlow>, holds: ReturnType<typeof reservations>) {
  function mobility() {
    requireThat(options.mobility && db.mobility, 'UNAVAILABLE');
    return [options.mobility, db.mobility] as const;
  }

  async function resolve(actor: Authority, { sourceType, sourceId }: Ref) {
    const employmentId = employmentFor(context, actor);
    requireThat(inSite(actor) && context.current(actor) && (actor.role === 'visitor' || employmentId), 'FORBIDDEN');
    const source = sourceType === 'FOOD' ? await food.source(actor, sourceId) :
      sourceType === 'BOOKING' || sourceType === 'EVENT' ? await holds.source(actor, sourceType, sourceId) :
        await mobilitySource(actor, sourceType, sourceId, ...mobility());
    requireThat(context.current(actor) && inSite(source) && source.sourceType === sourceType &&
      source.sourceId === sourceId && source.payerId === actor.principal && source.payerRole === actor.role &&
      source.resourceId === actor.resource && (source.payerRole === 'visitor' ||
        source.employmentId === employmentId && employmentFor(context, actor) === employmentId), 'FORBIDDEN');
    const charge = price(source);
    if (sourceType === 'EV') {
      // A new EV checkout needs either a live prepaid hold or a final
      // meter-backed charge. An unpriced reservation is status-only.
      requireThat(charge.obligationId && (charge.outstandingOnly || charge.expiresAt || charge.evMeter), 'FORBIDDEN');
    }
    return charge;
  }

  async function apply(actor: Authority, intent: Intent) {
    const { sourceType: type, sourceId: id } = intent;
    requireThat(context.current(actor), 'FORBIDDEN');
    if (type === 'FOOD') return food.serve(actor, id);
    if (type === 'BOOKING') return holds.booking(actor, id);
    if (type === 'EVENT') return holds.registration(actor, id);
    const notice = await payments.notice(intent, actor.resource);
    await applyMobilityPayment(actor, intent, notice, ...mobility());
    if (intent.status === 'CONFIRMED') {
      await payments.sourceOwner(type, id).decide({
        id: intent.obligationId, expectedVersion: intent.version, decisionId: key('mobility-commit', type, id),
        decision: 'COMMITTED',
      });
    }
  }

  async function cancel(intent: Intent, expired: boolean) {
    const { sourceType, sourceId } = intent;
    return payments.sourceOwner(sourceType, sourceId).decide({
      id: intent.obligationId, expectedVersion: intent.version,
      decisionId: key('closed', sourceType, sourceId), decision: expired ? 'EXPIRED' : 'CANCELLED',
    });
  }

  async function ev(actor: Authority, id: string) {
    if (actor.role !== 'employee') return;
    const source = await mobilitySource(actor, 'EV', id, ...mobility());
    if (!source.reverse) return;
    let intent: Intent;
    try { intent = await payments.sourceOwner('EV', id).lookup(); }
    catch (error) {
      if (error instanceof ServiceError && error.code === 'NOT_FOUND') return;
      throw error;
    }
    requireThat(intent.obligationId === source.obligationId && intent.grossPaise === source.grossPaise &&
      source.payerId === actor.principal && context.current(actor), 'FORBIDDEN');
    if (['CONFIRMED', 'COMMITTED', 'OPEN', 'PENDING'].includes(intent.status)) {
      intent = await cancel(intent, source.expired === true);
    }
    if (intent.status === 'REVERSING') intent = await payments.refund(intent);
    if (intent.status === 'REVERSED' && intent.receiptId) await apply(actor, intent);
  }

  // The gateway has verified the active caller. Ask S08 to verify ownership
  // (including the visitor grant, entitlement and source proof) before any
  // simulated provider lookup or relay. The public dispatch verifies it again.
  async function status(actor: Authority, id: string) {
    const permissions = privateDb(db['payments-and-finance'], actor);
    const service = createPayments(options['payments-and-finance'], { ...permissions,
      verify: (a, p) => context.current(a) && permissions.verify(a, p) });
    let intent: Intent;
    try { intent = await call(service, actor, 'getPaymentIntent', { id }); }
    catch (error) {
      // Let the normal service path return its typed refusal without dispatching a worker.
      if (error instanceof ServiceError && ['NOT_FOUND', 'FORBIDDEN', 'EXPIRED'].includes(error.code)) return;
      throw error;
    }
    if (intent.sourceType === 'EV') {
      await ev(actor, intent.sourceId);
      intent = await payments.sourceOwner('EV', intent.sourceId).lookup();
    }
    if (intent.status === 'OPEN' || intent.status === 'PENDING' ||
      (intent.sourceType === 'EV' && intent.status === 'CONFIRMED')) {
      const live = await resolve(actor, intent);
      requireThat(live.grossPaise === intent.grossPaise && (!live.obligationId ||
        live.obligationId === intent.obligationId), 'FORBIDDEN');
      if (live.sourceType === 'EV') {
        // A resumed collection or zero-usage receipt must refer to the
        // exact final reading that opened this obligation, even at equal cost.
        const { source } = await payments.inspect(intent.obligationId);
        requireThat(isDeepStrictEqual(source.evMeter, live.evMeter) &&
          (!source.evMeter || !live.outstandingOnly || intent.status === 'CONFIRMED'), 'CONFLICT');
      }
      if (intent.status !== 'CONFIRMED' && intent.sourceType !== 'PARKING' && (live.outstandingOnly ||
        (live.expiresAt && Date.parse(live.expiresAt) <= Date.now()))) {
        intent = await cancel(intent, true);
      }
    }
    // Closing a hold does not cancel an already submitted rail. A delayed
    // capture must be reconciled and refunded against that exact attempt.
    if (intent.latestAttempt?.status === 'PENDING') intent = await payments.verify(intent);
    if (intent.status === 'REVERSING') intent = await payments.refund(intent);
    if (intent.sourceType === 'BOOKING' && (intent.status === 'EXPIRED' || intent.status === 'REVERSED')) {
      await holds.booking(actor, intent.sourceId);
    }
    if (intent.status === 'CONFIRMED' && !(actor.role === 'visitor' && intent.sourceType === 'PARKING')) {
      await apply(actor, intent);
    }
  }

  async function parking(actor: Authority, id: string, released: boolean) {
    requireThat(actor.role === 'parking' && actor.shiftId && context.current(actor), 'FORBIDDEN');
    const row = await mobilitySource(actor, 'PARKING', id, ...mobility());
    const { automatic, ...source } = row;
    const exitPrice = price(source);
    if (automatic === 'HOST_BILLING') exitPrice.methods = ['HOST_BILLING'];
    const intent = await payments.exit(exitPrice, () => context.current(actor), released, automatic);
    if (intent.status === 'CONFIRMED') await apply(actor, intent);
    if (intent.status === 'OPEN' && (source.payerRole === 'visitor' ||
      (released && intent.latestAttempt?.method === 'FASTAG' && intent.latestAttempt.status === 'FAILED'))) {
      await applyMobilityUnpaid(actor, intent, ...mobility());
    }
  }

  return { resolve, apply, status, ev, parking };
}
