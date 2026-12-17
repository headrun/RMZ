import { commandHeaders, operations, type Authority, type OperationName, type Output } from '@rmz/contracts';
import { ServiceError } from '../../../packages/service-runtime/src/index.ts';
import type { FundingEvidence } from '../../../services/events/src/index.ts';
import type { FixtureContext } from '../runtime/types.ts';
import { visitForFood, visitForPayment } from '../visits/index.ts';
import { checkout, paisePerPoint } from './commerce/checkout.ts';
import { employmentFor, inSite, organiser, outlet, requireThat, tower, type Databases, type Options } from './commerce/common.ts';
import { foodFlow, foodOptions } from './commerce/food.ts';
import { funding, paymentOptions, type Funding } from './commerce/funding.ts';
import { reservationOptions, reservations } from './commerce/reservations.ts';

type Runtime = {
  context: FixtureContext;
  receipts: Map<string, FundingEvidence>;
  terms?: Output<'getPartnerTerms'>;
  payments?: Funding;
  food?: ReturnType<typeof foodFlow>;
  reservations?: ReturnType<typeof reservations>;
  checkout?: ReturnType<typeof checkout>;
};

// Isolate each host's private databases, service keys and verified projections.
// The public options expose no worker, account routing or provider credential.
const runtimes = new WeakMap<Options['food-ordering'], Runtime>();

export function commerceOptions(context: FixtureContext): Options {
  const runtime: Runtime = { context, receipts: new Map() };
  const resolve: NonNullable<Options['payments-and-finance']['visitorSource']> = async (actor, ref) => {
    requireThat(runtime.checkout, 'UNAVAILABLE');
    try { return await runtime.checkout.resolve(actor, ref); }
    catch (error) {
      // Neither an absent record nor a foreign owner proves an entitlement.
      // Let Finance report the same refusal for both.
      if (error instanceof ServiceError && (error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND')) return;
      throw error;
    }
  };
  const options = {
    ...foodOptions(context, () => {
      requireThat(runtime.payments, 'UNAVAILABLE');
      return runtime.payments;
    }, visitForFood(context)),
    ...reservationOptions(context, () => runtime.terms, runtime.receipts),
    'payments-and-finance': {
      ...paymentOptions(context), visitorSource: resolve, visitorPayment: visitForPayment(context),
      employeeCheckout: { resolve, paisePerPoint,
        active: actor => context.current(actor) && !!employmentFor(context, actor) },
    },
  } satisfies Options;
  runtimes.set(options['food-ordering'], runtime);
  return options;
}

export async function seedCommerce(options: Options, db: Databases) {
  const runtime = runtimes.get(options['food-ordering']);
  requireThat(runtime, 'UNAVAILABLE');
  const payments = funding(db['payments-and-finance'], runtime.context);
  runtime.payments = payments;
  await payments.approve(outlet);
  await payments.welcome();
  runtime.terms = await payments.approve(organiser);
  runtime.food = foodFlow(db, options, payments, runtime.context);
  runtime.reservations = reservations(db, options, payments, runtime.context, runtime.receipts);
  runtime.checkout = checkout(runtime.context, options, db, payments, runtime.food, runtime.reservations);
  const listing = await runtime.reservations.seed();
  await runtime.food.seed();
  return listing;
}

function check(options: Options, actor: Authority, operation: OperationName) {
  const runtime = runtimes.get(options['food-ordering']);
  requireThat(runtime?.food && runtime.reservations && runtime.checkout && runtime.payments, 'UNAVAILABLE');
  const permission = operations[operation].permission;
  const { visitor, remaining } = runtime.context;
  requireThat(inSite(actor) && actor.permissions.includes(permission) && runtime.context.current(actor) &&
    (actor.role === 'visitor' ? !!visitor || (remaining?.kind === 'PARKING_PAYMENT' &&
      remaining.resourceId === actor.resource) : runtime.context.assigned(actor, permission)), 'FORBIDDEN');
  return { food: runtime.food, reservations: runtime.reservations, payment: runtime.checkout, funding: runtime.payments };
}

export async function beforeCommerce(options: Options, actor: Authority, operation: OperationName,
  input: Record<string, unknown> = {}) {
  if (operation === 'getBookingSlot' || operation === 'listBookingSlots' || operation === 'createBookingHold') {
    // Employee RLS exposes other members' occupied units, never their holds.
    // Release elapsed units under the tower's private recovery grant before
    // checking shared availability, even if the original payer never returns.
    if (actor.role !== 'employee' || actor.resource !== tower.resource) return;
    return check(options, actor, operation).reservations.expireHolds();
  }
  if (['getOutletMenu', 'getOutletStock', 'listOutletOrders', 'quoteFoodCart', 'placeFoodOrder',
    'listMyFoodOrders', 'getFoodOrder'].includes(operation)) {
    // The outlet worker releases abandoned holds before a stock or order
    // read. A post-checkout grant remains a direct, status-only lookup.
    if (actor.role === 'visitor') {
      const visit = runtimes.get(options['food-ordering'])?.context.visitor;
      if (!visit || actor.resource !== visit.memberId || !visit.outletIds.includes(outlet)) return;
    } else if (actor.resource !== outlet) return;
    if (['getOutletMenu', 'getOutletStock', 'listOutletOrders', 'quoteFoodCart'].includes(operation) &&
        input.id !== outlet) return;
    const food = check(options, actor, operation).food;
    await food.refresh();
    if (operation === 'getFoodOrder') await food.recover(actor, operations.getFoodOrder.input.parse(input).id);
    return;
  }
  if (operation === 'getPaymentIntent') {
    return check(options, actor, operation).payment.status(actor, operations.getPaymentIntent.input.parse(input).id);
  }
  if (operation === 'getEvReservation' && actor.role === 'employee' && options.mobility) {
    return check(options, actor, operation).payment.ev(actor, operations.getEvReservation.input.parse(input).id);
  }
  if (operation !== 'getOrganiserEventSales' && operation !== 'validateEventTicket') return;
  requireThat(actor.role === 'organiser' && actor.resource === organiser, 'FORBIDDEN');
  await check(options, actor, operation).reservations.refreshSales();
}

// A guest's parking grant ends on settlement. Deliver its verified confirmation
// to Mobility only after S08 has authorised the response on the outstanding ticket.
export async function afterCommerceRead(options: Options, actor: Authority, operation: OperationName, output: unknown) {
  if (operation !== 'getPaymentIntent' || actor.role !== 'visitor') return;
  const result = operations.getPaymentIntent.output.parse(output);
  if (result.sourceType !== 'PARKING' || result.status !== 'CONFIRMED') return;
  const { payment, funding } = check(options, actor, operation);
  const intent = await funding.sourceOwner('PARKING', result.sourceId).lookup();
  requireThat(actor.resource === result.sourceId && intent.obligationId === result.obligationId &&
    intent.receiptId && intent.receiptId === result.receiptId, 'FORBIDDEN');
  if (intent.status === 'CONFIRMED') await payment.apply(actor, intent);
}

// Invoked only with the validated result of a committed, authorised command.
// Re-read each owner before applying an effect. A replay uses the original
// resource and its journalled server-side decision, never a customer price.
export async function afterCommerce<K extends OperationName>(options: Options, actor: Authority, operation: K,
  output: Output<K>, operationId: string, input: Record<string, unknown> = {}) {
  if (!['placeFoodOrder', 'completeDelivery', 'createBookingHold', 'cancelBooking', 'registerForEvent',
    'cancelEventRegistration', 'cancelCampusEvent', 'createPaymentIntent', 'requestParkingExit', 'releaseParking',
    'cancelEvReservation'].includes(operation)) return;
  requireThat(commandHeaders.shape['idempotency-key'].safeParse(operationId).success, 'INVALID_INPUT');
  const { food, reservations, payment } = check(options, actor, operation);
  switch (operation) {
    case 'createPaymentIntent': {
      const intent = operations.createPaymentIntent.output.parse(output);
      if (intent.status === 'CONFIRMED') await payment.status(actor, intent.obligationId);
      return;
    }
    case 'requestParkingExit':
    case 'releaseParking':
      return payment.parking(actor, operations.requestParkingExit.output.parse(output).id, operation === 'releaseParking');
    case 'cancelEvReservation': return payment.ev(actor, operations.cancelEvReservation.output.parse(output).id);
    case 'placeFoodOrder':
      if (actor.role === 'visitor' || input.checkout === 'SELECT_METHOD') return;
      return food.serve(actor, operations.placeFoodOrder.output.parse(output).orderId);
    case 'completeDelivery':
      requireThat(actor.role === 'runner' && actor.resource === outlet && actor.shiftId, 'FORBIDDEN');
      return food.complete(operations.completeDelivery.output.parse(output));
    case 'createBookingHold': {
      const held = operations.createBookingHold.output.parse(output);
      if (input.checkout === 'SELECT_METHOD' && held.pricePaise) return;
      return reservations.booking(actor, held.bookingId);
    }
    case 'cancelBooking': return reservations.booking(actor, operations.cancelBooking.output.parse(output).bookingId);
    case 'registerForEvent': return reservations.registration(actor, operations.registerForEvent.output.parse(output).id);
    case 'cancelEventRegistration': return reservations.registration(actor, operations.cancelEventRegistration.output.parse(output).id);
    case 'cancelCampusEvent':
      requireThat(actor.role === 'organiser' && actor.resource === organiser, 'FORBIDDEN');
      return reservations.cancelledEvent(operations.cancelCampusEvent.output.parse(output).id);
  }
}
