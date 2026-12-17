import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Authority, Output } from '@rmz/contracts';
import { createPosSimulator, type OutletPosProvider } from '../../../../packages/connectors/commerce/src/index.ts';
import { ServiceError } from '../../../../packages/service-runtime/src/index.ts';
import { createPostgresService as createFood } from '../../../../services/food-ordering/src/index.ts';
import { createPostgresService as createRunner } from '../../../../services/runner-delivery/src/index.ts';
import { grants, memberResourceGrantId } from '../../runtime/grants.ts';
import type { FixtureContext } from '../../runtime/types.ts';
import { call, day, desk, employeeGrant, employment, employmentFor, inOutlet, inSite, iso, key, outlet, privateDb, requireThat, site, tower,
  worker, type Databases, type Options } from './common.ts';
import type { Funding } from './funding.ts';

const kitchen = worker('food-ordering', outlet, [
  'food-ordering.syncOutletMenu', 'food-ordering.menu', 'food-ordering.capabilities', 'food-ordering.submit',
  'food-ordering.drainEffects', 'food-ordering.consumeFoodEvent',
]);
// Only the selected simulator ticket can use this private worker. Menu sync
// and ordinary orders retain the pilot's original, exact kitchen grant.
const recoveryKitchen = worker('food-ordering', outlet, [
  'food-ordering.menu', 'food-ordering.capabilities', 'food-ordering.submit', 'food-ordering.lookup',
  'food-ordering.drainEffects', 'food-ordering.consumeFoodEvent', 'food-ordering.reconcileFoodOrder',
], 'synthetic-pos-recovery');
const courier = worker('delivery-worker', outlet, [
  'runner-delivery.consumeDeliveryEvent', 'runner-delivery.verifyDelivery', 'food-ordering.loadOrder',
]);
const publisher = worker('outbox-publisher', outlet, ['food-ordering.publishReadiness', 'runner-delivery.publishCompletions']);
const sample = worker('employee', outlet, [
  'food-ordering.getOutletMenu', 'food-ordering.quoteFoodCart', 'food-ordering.placeFoodOrder', 'food-ordering.getFoodOrder',
], 'synthetic-customer');
const route = { tenantId: site.tenant, campusId: site.campus, outletId: outlet, vendor: 'headrun-pilot',
  accountId: 'synthetic-kitchen', interfaceVersion: 'v1', locationId: tower.resource, environment: 'SIMULATION' } as const;
const items = [
  { sku: 'lunch', name: 'Garden thali', pricePaise: 20_000, stock: 500 },
  { sku: 'wrap', name: 'Paneer tikka wrap', pricePaise: 14_000, stock: 500 },
  { sku: 'coffee', name: 'Filter coffee', pricePaise: 6_000, stock: 500 },
];
const version = 1;

type Proof = { order: Output<'getFoodOrder'>; intent: Output<'getPaymentIntent'>; guest: boolean };
const orderReaders = new WeakMap<Options['food-ordering'], (actor: Authority, id: string) => Promise<Output<'getFoodOrder'>>>();

// Closed campus kitchen. No POS transport, gateway callback, timer, automatic
// collection or external order. The SQL stock reservation and funding must agree
// before a synthetic meal can be marked ready. It is never marked collected here.
function counter(proof?: Proof, simulator?: OutletPosProvider): OutletPosProvider {
  const authorize = (actor: Authority, binding: unknown) => {
    requireThat(isDeepStrictEqual(actor, simulator ? recoveryKitchen : kitchen) && isDeepStrictEqual(binding, route), 'FORBIDDEN');
  };
  return {
    async menu(ctx, input) {
      authorize(ctx.authority, input);
      if (simulator) return simulator.menu(ctx, input);
      return { ok: true, value: { route, items: structuredClone(items), version, asOf: iso(Date.now()) } };
    },
    async capabilities(ctx, input) {
      authorize(ctx.authority, input);
      if (simulator) return simulator.capabilities(ctx, input);
      return { ok: true, value: { lookup: 'UNAVAILABLE', preventsDuplicates: true, retryLimit: 0,
        cancellation: 'STAFF_ONLY', reviewAfterMs: 60_000 } };
    },
    async submit(ctx, input) {
      authorize(ctx.authority, input.route);
      requireThat(proof, 'FORBIDDEN');
      const { order, intent, guest } = proof;
      const { orderId, posReference } = input;
      requireThat(orderId === order.orderId && orderId === posReference && order.outletId === outlet &&
        input.menuVersion === version && input.channel === (guest ? 'VISITOR_WEB' : 'EMPLOYEE') && input.currency === 'INR' &&
        input.fulfilment === order.fulfilment && input.grossPaise === order.grossPaise &&
        isDeepStrictEqual(input.lines, order.lines) && intent.sourceType === 'FOOD' && intent.sourceId === orderId &&
        input.obligationId === intent.obligationId && input.funding === 'CONFIRMED' && intent.status === 'CONFIRMED' &&
        intent.receiptId && intent.grossPaise === order.grossPaise &&
        intent.cashDuePaise + intent.benefitPaise + intent.discountPaise === order.grossPaise &&
        (intent.cashDuePaise === 0 ? !intent.latestAttempt : intent.latestAttempt?.status === 'CAPTURED' &&
          intent.latestAttempt.amountPaise === intent.cashDuePaise) &&
        (!guest || (order.fulfilment === 'PICKUP' && intent.cashDuePaise === order.grossPaise)), 'FORBIDDEN');
      if (simulator) return simulator.submit(ctx, input);
      return { ok: true, value: { route, orderId, posReference, status: 'READY',
        posOrderId: key('synthetic-ticket', orderId), eventId: key('synthetic-ready', orderId) } };
    },
    async lookup(ctx, input) {
      authorize(ctx.authority, input.route);
      requireThat(simulator && proof && input.orderId === proof.order.orderId && input.posReference === input.orderId, 'FORBIDDEN');
      return simulator.lookup(ctx, input);
    },
    async cancel() { throw new Error('No external kitchen'); },
    async receiveCallback() { return 'DENIED'; },
  };
}

function outlets(proof?: Proof, simulator?: OutletPosProvider) {
  return [{ route, name: 'Courtyard Café', open: true, provider: counter(proof, simulator) }];
}

// Each selected test order owns a new connector journal. Neither the public
// service nor a caller can select a fault or replace another order's outcome.
function simulatedTicket(id: string, obligationId: string) {
  requireThat(process.env.NODE_ENV === 'test', 'FORBIDDEN');
  const pos = createPosSimulator({
    route, now: Date.now, seed: randomUUID(), timeoutMs: 40, maxMenuAgeMs: 300_000,
    menu: { route, version, items, asOf: iso(Date.now()) },
    policy: { lookup: 'ORIGINAL_REFERENCE', preventsDuplicates: true, retryLimit: 1,
      reviewAfterMs: 60_000, cancellation: 'STAFF_ONLY' },
    authorize: async ({ authority }, action) => {
      if (!isDeepStrictEqual(authority, recoveryKitchen)) return false;
      if (action.operation === 'capabilities' || action.operation === 'menu') return true;
      return action.input.orderId === id && action.input.posReference === id &&
        (action.operation === 'lookup' || action.operation === 'submit' && action.input.obligationId === obligationId);
    },
  });
  async function callback(status: 'REJECTED' | 'READY') {
    pos.admin.observe(id, status);
    const delivery = pos.admin.callback(id, key('status', id, status));
    requireThat(await pos.receiveCallback(delivery) === 'QUEUED');
    requireThat(await pos.receiveCallback(delivery) === 'DUPLICATE');
  }
  return { pos, callback };
}

export function foodOptions(ctx: FixtureContext, getFunding: () => Funding, visit: Options['food-ordering']['visit']) {
  const current = (actor: Authority) => inSite(actor) && ctx.current(actor) &&
    (actor.role !== 'employee' || !!employmentFor(ctx, actor));
  const employee = (actor: Authority) => actor.role === 'employee' && actor.resource === outlet && current(actor);
  const hasDesk = (principal: string) =>
    !!employeeGrant(ctx, principal, tower.resource, 'workplace-services.listDeliveryDestinations');
  const visitOrder = (actor: Authority, id: string) => current(actor) && actor.role === 'visitor' &&
    actor.resource === ctx.visitor?.memberId && ctx.visitor.orderIds?.includes(id) === true;
  const food: Options['food-ordering'] = {
    isCurrent: current, outlets: outlets(), policy: { holdMs: 300_000, pickupMs: 900_000, menuAgeMs: 31 * day },
    allowedOutlets: actor => employee(actor) && ctx.assigned(actor, 'food-ordering.getOutletMenu') ? [outlet] : [],
    visit,
    allowGuestPickup: visitOrder, allowGuestStatusRecovery: visitOrder,
    destinationAllowed: (actor, id) => employee(actor) && id === desk && hasDesk(actor.principal),
    async eligible(ref, origin, destination) {
      if (!inOutlet(ref)) return false;
      if (origin.role === 'employee') return (!destination || destination === desk && hasDesk(origin.principal)) &&
        !!employmentFor(ctx, { ...site, resource: outlet, ...origin }, 'food-ordering.placeFoodOrder');
      const pilot = ctx.visitor;
      if (origin.role !== 'visitor' || !('memberId' in origin) || destination || !pilot || !ctx.sessionExpiresAtMs) return false;
      const grant = ctx.visitorAuthority ? ctx.visitorAuthority() :
        grants({ portal: 'visitor', sessionId: origin.sessionId, expiresAtMs: ctx.sessionExpiresAtMs,
        mfaVerified: false }, pilot).find(row => row.authority.grantId === origin.grantId)?.authority;
      if (!grant || !current(grant) || grant.role !== 'visitor' || grant.sessionId !== origin.sessionId ||
          grant.resource !== origin.memberId || grant.principal !== origin.principal ||
          grant.grantId !== origin.grantId || grant.grantVersion !== origin.grantVersion ||
          !grant.permissions.includes('food-ordering.placeFoodOrder')) return false;
      const proof = await visit(grant);
      return !!proof && current(grant) && proof.kind === 'VISIT' && proof.memberId === origin.memberId &&
        proof.visitId === origin.visitId && proof.towerId === origin.towerId && proof.entitlementId === origin.entitlementId &&
        proof.eligibilityVersion === origin.eligibilityVersion && Date.parse(origin.expiresAt) > Date.now() &&
        proof.outletIds?.includes(outlet) === true && proof.services?.includes('FOOD_PAYMENT') === true;
    },
    getFunding: ref => inOutlet(ref) ? getFunding().sourceOwner('FOOD', ref.orderId).lookup() : null,
    recordFundingDecision: (ref, decision) => {
      requireThat(inOutlet(ref) && decision.decisionId === ref.orderId, 'FORBIDDEN');
      return getFunding().sourceOwner('FOOD', ref.orderId).decide(decision);
    },
    verifyDelivery: () => false,
    offboardedGrants(area, principal, job) {
      if (!inOutlet(area)) return [];
      if (principal === 'pilot-employee' && job === employment) return ['pilot-employee-' + outlet];
      // A departed employee is absent from the active roster. Reconstruct
      // only their original outlet grant from the signed departure event.
      const id = memberResourceGrantId(principal, job, outlet);
      return id ? [id] : [];
    },
    canReconcile: () => false,
  };
  function incomingShift(sender: Authority, shiftId: string) {
    const expiresAtMs = ctx.sessionExpiresAtMs;
    if (!expiresAtMs || sender.role !== 'runner' || sender.resource !== outlet || !current(sender) ||
        !ctx.assigned(sender, 'runner-delivery.offerDeliveryTransfer')) return null;
    const slots = grants({ portal: 'delivery-runner', sessionId: sender.sessionId, expiresAtMs, mfaVerified: false });
    const incoming = slots.map(({ authority }) => ctx.duty ? ctx.duty(authority.grantId) : authority)
      .find(a => a && inSite(a) && a.role === 'runner' && a.resource === outlet && a.shiftId === shiftId);
    // This is a projection for the current offer only. Accepting custody
    // requires the incoming runner's own authenticated session.
    return incoming && ctx.assigned(incoming, 'runner-delivery.acceptDeliveryTransfer')
      ? { ...incoming, sessionId: sender.sessionId } : null;
  }
  const runner: Options['runner-delivery'] = {
    isCurrent: (actor, sender) => sender
      ? !!actor.shiftId && isDeepStrictEqual(incomingShift(sender, actor.shiftId), actor)
      : current(actor),
    loadOrder: () => null,
    loadShift: (query, sender) => inOutlet(query) ? incomingShift(sender, query.shiftId) : null,
    async mayTrackOrder(actor, orderId) {
      if (!employee(actor) || !ctx.assigned(actor, 'runner-delivery.getDeliveryProgress') ||
          !ctx.assigned(actor, 'food-ordering.getFoodOrder')) return false;
      try {
        const order = await orderReaders.get(food)?.(actor, orderId);
        return employee(actor) && order?.orderId === orderId && order.outletId === outlet && order.fulfilment === 'DESK';
      } catch (error) {
        if (error instanceof ServiceError && (error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND')) return false;
        throw error;
      }
    },
    loadDestination: (ref, actor) => inOutlet(ref) && current(actor) && actor.resource === outlet &&
      actor.role === 'runner' && !!actor.shiftId && ctx.assigned(actor, 'runner-delivery.getDeliveryDestination') &&
      ref.destinationId === desk && (ref.customerId === sample.principal ||
        hasDesk(ref.customerId) && employeeGrant(ctx, ref.customerId, outlet, 'food-ordering.placeFoodOrder'))
      ? { ...site, destinationId: desk, tower: 'Tower A', floor: '2', desk: 'Desk A' } : null,
    offboardedGrants: () => [], canReconcile: () => false,
  };
  return { 'food-ordering': food, 'runner-delivery': runner };
}

export function foodFlow(db: Databases, options: Options, payments: Funding, ctx: FixtureContext) {
  const config = options['food-ordering'];
  const privateGrants = [kitchen, courier, publisher, sample];
  const internal = (a: Authority) => privateGrants.some(actor => isDeepStrictEqual(actor, a));
  const foodDb = privateDb(db['food-ordering'], ...privateGrants);
  const scoped = { ...config, isCurrent: internal,
    destinationAllowed: (a: Authority, id: string) => isDeepStrictEqual(a, sample) && id === desk,
    eligible: (ref, origin, destination) => origin.principal === sample.principal
      ? inOutlet(ref) && origin.role === 'employee' && origin.grantId === sample.grantId &&
        origin.grantVersion === sample.grantVersion && destination === desk
      : config.eligible(ref, origin, destination),
  } satisfies Options['food-ordering'];
  const food = createFood(scoped, foodDb);
  const tickets = new Map<string, ReturnType<typeof simulatedTicket>>();
  function orderConsumer(proof: Proof, ticket?: ReturnType<typeof simulatedTicket>) {
    if (!ticket) return createFood({ ...scoped, outlets: outlets(proof) }, foodDb);
    requireThat(ctx.testScenarios && process.env.NODE_ENV === 'test' && tickets.get(proof.order.orderId) === ticket, 'FORBIDDEN');
    return createFood({ ...scoped, outlets: outlets(proof, ticket.pos),
      isCurrent: actor => isDeepStrictEqual(actor, recoveryKitchen) },
      privateDb(db['food-ordering'], recoveryKitchen));
  }
  const customer = (actor: Authority) => createFood(config, privateDb(db['food-ordering'], actor));
  orderReaders.set(config, (actor, id) => call(customer(actor), actor, 'getFoodOrder', { id }));
  const runner = createRunner({ ...options['runner-delivery'], isCurrent: internal,
    loadOrder: (ref, actor) => inOutlet(ref) && isDeepStrictEqual(actor, courier) ? food.loadOrder(ref, actor) : null,
  }, privateDb(db['runner-delivery'], courier, publisher));

  async function complete(proof: Output<'completeDelivery'>) {
    const done = (await runner.outbox(publisher)).find(m => m.subject === proof.id);
    requireThat(done && done.data.orderId === proof.orderId && done.data.completedAt === proof.completedAt);
    const consumer = createFood({ ...scoped, verifyDelivery: (ref, id, at) =>
      inOutlet(ref) && runner.verifyDelivery(ref, id, at, courier) }, foodDb);
    await consumer.consume(done, kitchen);
    await payments.delivered(proof.orderId);
  }

  async function guestOrder(actor: Authority, id: string, purpose: 'STATUS' | 'PAYMENT') {
    requireThat(inSite(actor) && actor.role === 'visitor' && config.isCurrent(actor) === true, 'FORBIDDEN');
    const verifier = worker('payments-and-finance', id, ['food-ordering.lookupGuestOrder']);
    const service = createFood({ ...config, isCurrent: a => config.isCurrent(actor) === true &&
      (isDeepStrictEqual(a, verifier) || isDeepStrictEqual(a, actor)) }, privateDb(db['food-ordering'], verifier));
    const record = await service.lookupGuestOrder({ authority: actor, orderId: id, purpose }, verifier);
    requireThat(inOutlet(record) && record.guestId === actor.principal && record.memberId === actor.resource &&
      record.orderId === id && config.isCurrent(actor) === true, 'FORBIDDEN');
    return record;
  }

  async function source(actor: Authority, id: string) {
    const base = { ...site, sourceType: 'FOOD' as const, sourceId: id, payerId: actor.principal,
      resourceId: actor.resource, partnerId: outlet };
    if (actor.role === 'visitor') {
      const { visitId, memberId, towerId, entitlementId, grossPaise, expiresAt } = await guestOrder(actor, id, 'STATUS');
      // S08 separately requires a fresh PAYMENT purpose proof for every new attempt.
      return { ...base, payerRole: 'visitor' as const, grossPaise, expiresAt, requiresDelivery: false,
        visit: { visitId, memberId, towerId, entitlementId } };
    }
    requireThat(inSite(actor) && actor.role === 'employee' && actor.resource === outlet &&
      config.isCurrent(actor) === true, 'FORBIDDEN');
    const origin = await customer(actor).run(actor, 'food-ordering.getFoodOrder', s => s.paymentSource(actor, id));
    const employmentId = employmentFor(ctx, actor, 'food-ordering.getFoodOrder');
    requireThat(employmentId && config.isCurrent(actor) === true && origin.outletId === outlet && origin.orderId === id, 'FORBIDDEN');
    return { ...base, payerRole: 'employee' as const, grossPaise: origin.grossPaise, expiresAt: origin.expiresAt,
      requiresDelivery: origin.fulfilment === 'DESK', outstandingOnly: origin.outstandingOnly,
      employmentId, mealEligible: true };
  }

  async function publishReady(order: Output<'getFoodOrder'>) {
    requireThat(order.status === 'READY' && !order.reviewOpen);
    if (order.fulfilment === 'DESK') {
      const event = (await food.outbox(publisher)).find(m => m.subject === order.orderId);
      requireThat(event && await runner.consume(event, courier));
    }
  }

  // The gateway runs this worker on a signed status refresh only for test
  // tickets. Re-read the order as its owner before touching any POS state.
  async function recover(actor: Authority, id: string) {
    const scenario = ctx.testScenarios?.pos(id);
    const ticket = tickets.get(id);
    if (!ticket || (scenario !== 'READY' && scenario !== 'UNRESOLVED')) return;
    const order = await call(customer(actor), actor, 'getFoodOrder', { id });
    if (!['POS_PENDING', 'REJECTED'].includes(order.status)) return;
    const intent = await payments.sourceOwner('FOOD', id).lookup();
    requireThat(config.isCurrent(actor) === true && order.outletId === outlet && intent.sourceId === id);
    const consumer = orderConsumer({ order, intent, guest: actor.role === 'visitor' }, ticket);
    const reconcile = (step: string) => call(consumer, recoveryKitchen, 'reconcileFoodOrder',
      { id, expectedVersion: order.version }, key('pos-status', id, step));
    if (scenario === 'UNRESOLVED' && order.status === 'POS_PENDING') {
      if (!order.reviewOpen) {
        ticket.pos.admin.failNext('submit', 'BEFORE_RECEIPT');
        await reconcile('retry');
        await consumer.drain(recoveryKitchen, id);
        // A final original-reference lookup follows the last permitted retry.
        const final = await reconcile('final');
        requireThat(final.reviewOpen && ticket.pos.admin.calls('lookup') === 2 && ticket.pos.admin.calls('submit') === 2);
      }
      await payments.posReview(id, intent.obligationId);
      return;
    }
    if (scenario !== 'READY') return;
    await ticket.callback('READY');
    if (order.status === 'REJECTED') {
      const late = await ticket.pos.lookup({ authority: recoveryKitchen, operationId: randomUUID(), correlationId: randomUUID() },
        { route, orderId: id, posReference: id });
      requireThat(!late.ok && late.error.code === 'CONFLICT');
      const terminal = await reconcile('late-ready');
      requireThat(terminal.status === 'REJECTED' && terminal.version === order.version);
    } else {
      await reconcile('ready');
      await consumer.drain(recoveryKitchen, id);
      await publishReady(await call(customer(actor), actor, 'getFoodOrder', { id }));
    }
    tickets.delete(id);
  }

  async function serve(actor: Authority, id: string) {
    const seed = isDeepStrictEqual(actor, sample);
    const guest = actor.role === 'visitor';
    const employmentId = seed ? sample.principal : employmentFor(ctx, actor, 'food-ordering.placeFoodOrder');
    const active = () => seed || config.isCurrent(actor) === true &&
      (guest || !!employmentId && employmentFor(ctx, actor, 'food-ordering.placeFoodOrder') === employmentId);
    requireThat(inSite(actor) && (guest || actor.role === 'employee' && actor.resource === outlet) && active(), 'FORBIDDEN');
    const service = seed ? food : customer(actor);
    const read = () => call(service, actor, 'getFoodOrder', { id });
    const order = await read();
    const scenario = !seed && ctx.testScenarios?.pos(id);
    requireThat(order.outletId === outlet && (!guest || order.fulfilment === 'PICKUP'));
    if (scenario && tickets.has(id) && (order.status === 'POS_PENDING' || order.status === 'REJECTED')) return;
    requireThat(!order.reviewOpen);
    if (order.status === 'DELIVERED' || order.status === 'COLLECTED') return;
    if (order.status === 'AWAITING_FUNDING' || order.status === 'POS_PENDING' || order.status === 'ACCEPTED') {
      const intent = guest ? await payments.sourceOwner('FOOD', id).lookup() :
        await payments.cover({ ...site, sourceId: id, sourceType: 'FOOD', payerRole: 'employee',
        payerId: actor.principal, resourceId: outlet, partnerId: outlet, grossPaise: order.grossPaise,
        requiresDelivery: order.fulfilment === 'DESK', employmentId }, active);
      requireThat(active() && (intent.status === 'CONFIRMED' || intent.status === 'COMMITTED'));
      const ticket = scenario && scenario !== 'READY' ? simulatedTicket(id, intent.obligationId) : undefined;
      if (ticket) {
        tickets.set(id, ticket);
        ticket.pos.admin.failNext('submit', scenario === 'UNRESOLVED' ? 'BEFORE_RECEIPT' : 'NO_REPLY');
      }
      const consumer = orderConsumer({ order, intent, guest }, ticket);
      const processor = ticket ? recoveryKitchen : kitchen;
      await consumer.consume(await payments.notice(intent, actor.resource), processor);
      await consumer.drain(processor, id);
      if (ticket) {
        const pending = await read();
        requireThat(pending.status === 'POS_PENDING' && !pending.reviewOpen && ticket.pos.admin.calls('submit') === 1);
        if (scenario === 'REJECT') {
          await ticket.callback('REJECTED');
          const rejected = await call(consumer, processor, 'reconcileFoodOrder',
            { id, expectedVersion: pending.version }, key('pos-status', id, 'reject'));
          requireThat(rejected.status === 'REJECTED');
          await consumer.drain(processor, id);
        }
        return;
      }
    }
    await publishReady(await read());
  }

  const refresh = () => food.run(kitchen, 'food-ordering.syncOutletMenu', s => s.revalidateMenu(kitchen));

  async function seed() {
    await call(food, kitchen, 'syncOutletMenu', { id: outlet, expectedVersion: 0 }, key('menu-v1'));
    await refresh();
    const cart = await call(food, sample, 'quoteFoodCart', { id: outlet, expectedVersion: version,
      lines: [{ sku: 'lunch', quantity: 1 }] }, key('sample-cart'));
    const order = await call(food, sample, 'placeFoodOrder', { cartId: cart.cartId, expectedVersion: cart.version,
      fulfilment: { mode: 'DESK', destinationId: desk } }, key('sample-order'));
    await serve(sample, order.orderId);
  }
  return { seed, refresh, recover, serve, complete, source, guestOrder };
}
