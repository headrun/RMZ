import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { envelope, operations as op, type Authority, type Output } from '@rmz/contracts';
import { domain as cafe } from '@rmz/contracts/food-ordering';
import { domain as finance } from '@rmz/contracts/payments-and-finance';
import { createPosSimulator } from '../../packages/connectors/commerce/src/index.ts';
import { withScope } from '../../packages/db-core/src/index.ts';
import { ServiceError } from '../../packages/service-runtime/src/index.ts';
import { createPostgresService as foodService } from '../../services/food-ordering/src/index.ts';
import { createPostgresService as paymentService, type Source } from '../../services/payments-and-finance/src/index.ts';
import { call, outlet } from './commerce-fixtures.ts';
import { site, tower, type Databases } from './guest-claim-owners.ts';
import { guestJourney, type GuestAccess } from './guest-order-fixtures.ts';
import { checkout } from './guest-parking-provider.ts';

const accountId = 'synthetic-visitor-meals';
const route = { tenantId: site.tenant, campusId: site.campus, locationId: tower, outletId: outlet,
  interfaceVersion: 'v1', vendor: 'synthetic', accountId: 'cafe', environment: 'SIMULATION' } as const;

export async function guestOrders(db: Databases) {
  let clock = Math.floor(Date.now() / 1000) * 1000;
  const now = () => clock;
  const stamp = () => new Date(now()).toISOString();
  const keys = { [cafe.name]: randomBytes(32), [finance.name]: randomBytes(32) };
  const staff: Authority[] = [];
  function trust(role: string, resource: string, permissions: string[]) {
    const actor = { ...site, principal: role, role, resource, permissions, grantVersion: 1,
      grantId: randomUUID(), sessionId: randomUUID(), ...(role === 'outlet' && { shiftId: randomUUID() }) };
    staff.push(actor);
    return actor;
  }
  const kitchen = trust('food-ordering', outlet, [
    'food-ordering.syncOutletMenu', 'food-ordering.menu', 'food-ordering.capabilities', 'food-ordering.drainEffects',
    'food-ordering.submit', 'food-ordering.lookup', 'food-ordering.consumeFoodEvent', 'food-ordering.reconcileFoodOrder',
  ]);
  const desk = trust('outlet', outlet, [op.redeemFoodPickup.permission]);
  const notify = trust('notifications', outlet, ['food-ordering.resolveGuestPickup']);
  const visits = trust('visitors-and-parcels', tower, ['food-ordering.resolveOutstanding']);
  const processor = trust('payments-worker', site.campus, ['payments-and-finance.pending', 'payments-and-finance.verifyAttempt']);
  const admin = trust('finance', site.campus, [op.setPartnerTerms.permission]);
  const relay = trust('outbox-publisher', site.campus, ['payments-and-finance.publishFunding']);
  const checks = { owner: 0, payment: 0 };
  function current(actor: Authority, guest?: GuestAccess) {
    return staff.some(candidate => isDeepStrictEqual(actor, candidate)) ||
      (!!guest && isDeepStrictEqual(actor, guest.actor) && now() < guest.grant.sessionExpiresAtMs);
  }
  function persistence(name: keyof typeof keys, guest?: GuestAccess) {
    return { pool: db[name].pool, key: keys[name], verify: (actor: Authority, permission: string) =>
      current(actor, guest) && actor.permissions.includes(permission) };
  }

  // Only the accepted S06 order determines amount, member, visit and outlet. Never trust a public payment input.
  let source: Source | undefined;
  let payer: Authority | undefined;
  let owner: Authority | undefined;
  const inScope = (scope: typeof site) => scope.tenant === site.tenant && scope.campus === site.campus;
  function payments(guest?: GuestAccess): ReturnType<typeof paymentService> {
    return paymentService({
      clock: now,
      approveTerms: (area, terms) => inScope(area) && terms.id === outlet && terms.approvalId === 'approved-terms',
      checkoutHandle: (area, _id, attempt) => inScope(area) ? 'synthetic-' + attempt.attemptId : undefined,
      source: (area, ref) => inScope(area) && ref.sourceType === 'FOOD' && ref.sourceId === source?.sourceId ? source : undefined,
      visitorPayment: async (actor, request) => {
        if (!guest || !payer || !isDeepStrictEqual(actor, guest.actor) || guest.proof.kind !== 'VISITOR' ||
          request.resourceId !== payer.resource) return;
        const original = await food(guest).lookupGuestOrder({
          authority: actor, orderId: request.resourceId, purpose: request.purpose,
        }, payer);
        checks.payment++;
        return { grant: guest.grant, entitlement: guest.proof, owner: original };
      },
    }, persistence(finance.name, guest));
  }
  type Receipt = Readonly<Output<'getPaymentIntent'>>;
  let latest: Receipt | undefined;
  function remember(value: Output<'getPaymentIntent'>): Receipt {
    assert(source && value.sourceType === 'FOOD' && value.sourceId === source.sourceId &&
      value.grossPaise === source.grossPaise && value.receiptId);
    if (latest) {
      assert(value.obligationId === latest.obligationId && value.version >= latest.version);
      if (value.version === latest.version) assert.deepEqual(value, latest);
    }
    latest = Object.freeze(structuredClone(value));
    return latest;
  }
  // Payment verification can read S06 while holding S08. In the other direction, complete
  // the S08 lookup before opening S06. A later observed receipt invalidates older snapshots.
  async function fundedFood(id: string, guest?: GuestAccess) {
    if (!owner || owner.resource !== id) throw new ServiceError('FORBIDDEN');
    const value = await payments().run(owner, 'payments-and-finance.lookup', s => s.lookup(site, 'FOOD', id));
    return food(guest, remember(value));
  }
  const pos = createPosSimulator({
    route, now, seed: 'guest-order', maxMenuAgeMs: 30_000,
    menu: { route, version: 1, asOf: stamp(), items: [{ sku: 'lunch', name: 'Lunch', pricePaise: 20000, stock: 2 }] },
    policy: { lookup: 'ORIGINAL_REFERENCE', preventsDuplicates: true, retryLimit: 1,
      reviewAfterMs: 60_000, cancellation: 'UNTIL_READY' },
    authorize: async ({ authority }, request) => {
      if (!isDeepStrictEqual(authority, kitchen)) return false;
      if (request.operation === 'menu' || request.operation === 'capabilities') return true;
      if (!source || request.input.orderId !== source.sourceId || request.input.posReference !== source.sourceId) return false;
      const intent = latest;
      if (!intent || intent.sourceId !== request.input.orderId) return false;
      if (request.operation === 'lookup') return intent.status === 'COMMITTED';
      return request.operation === 'submit' && intent.status === 'CONFIRMED' &&
        request.input.obligationId === intent.obligationId && request.input.grossPaise === intent.grossPaise &&
        request.input.fulfilment === 'PICKUP' && request.input.channel === 'VISITOR_WEB';
    },
  });
  function food(guest?: GuestAccess, receipt?: Receipt): ReturnType<typeof foodService> {
    return foodService({
      clock: stamp, outlets: [{ route, open: true, name: 'Visitor cafe', provider: pos }],
      isCurrent: actor => current(actor, guest),
      visit: actor => guest && isDeepStrictEqual(actor, guest.actor) ? guest.grant : null,
      eligible: (ref, buyer, destination) => !!guest && guest.grant.kind === 'VISIT' && !destination &&
        inScope(ref) && ref.outletId === outlet && 'memberId' in buyer && buyer.principal === guest.actor.principal &&
        buyer.grantId === guest.actor.grantId && buyer.visitId === guest.grant.visitId &&
        buyer.memberId === guest.grant.memberId && buyer.entitlementId === guest.grant.entitlementId &&
        buyer.towerId === tower && current(guest.actor, guest),
      getFunding: ref => receipt && receipt.version === latest?.version && inScope(ref) && ref.outletId === outlet &&
        ref.orderId === owner?.resource && ref.orderId === receipt.sourceId ? structuredClone(receipt) : null,
      // S06 drain sends this after its claim commits, before its separate finish transaction.
      recordFundingDecision: async (ref, input) => {
        assert(owner && inScope(ref) && ref.outletId === outlet && ref.orderId === owner.resource &&
          receipt && receipt.version === latest?.version && input.expectedVersion === receipt.version);
        receipt = remember(await call(payments(), owner, 'recordFundingDecision', input, input.decisionId));
        return structuredClone(receipt);
      },
    }, persistence(cafe.name, guest));
  }

  const h = await guestJourney(db, {
    now, services: ['FOOD', 'FOOD_PAYMENT'], outletIds: [outlet], domains: [cafe, finance],
    resolveOutstanding: async request => {
      if (request.kind !== 'ORDER' || request.resourceId !== owner?.resource) return;
      checks.owner++;
      return (await fundedFood(request.resourceId)).resolveOutstanding(request, visits);
    },
    authorize: ({ domain, operation, input }, { actor, proof, grant }) => {
      if (proof.kind !== 'VISITOR') return proof.kind === 'ORDER' && domain === cafe.name &&
        operation === 'getFoodOrder' && proof.resourceId === input.id && actor.resource === input.id;
      if (actor.resource !== proof.memberId) return false;
      if (domain === finance.name) return grant.services?.includes('FOOD_PAYMENT') === true;
      if (operation === 'getOutletMenu' || operation === 'quoteFoodCart') return input.id === outlet;
      return domain === cafe.name && grant.outletIds?.includes(outlet) === true;
    },
    dispatch: async (request, guest) => {
      if (request.domain === cafe.name) {
        const service = guest.proof.kind === 'ORDER' ? await fundedFood(guest.proof.resourceId, guest) : food(guest);
        return service.dispatch(request);
      }
      if (request.domain !== finance.name || guest.proof.kind !== 'VISITOR') throw new ServiceError('FORBIDDEN');
      return payments(guest).dispatch(request);
    },
  });
  async function prepare() {
    await call(payments(), admin, 'setPartnerTerms', {
      id: outlet, expectedVersion: 0, approvalId: 'approved-terms', partnerKind: 'OUTLET', partnerShareBps: 8000,
      dueBasis: 'FULFILMENT', delayDays: 0, effectiveAt: new Date(now() - 86_400_000).toISOString(), rulesId: 'outlet-rules',
    });
    await call(food(), kitchen, 'syncOutletMenu', { id: outlet, expectedVersion: 0 });
  }
  async function project(actor: Authority, orderId: string) {
    assert(!source);
    payer = trust('payments-and-finance', orderId, ['food-ordering.lookupGuestOrder']);
    owner = trust('food-ordering', orderId, ['payments-and-finance.lookup', op.recordFundingDecision.permission]);
    const order = await food(await h.resolve(actor)).lookupGuestOrder({ authority: actor, orderId }, payer);
    const { memberId, visitId, entitlementId, towerId } = order;
    const ref = { sourceType: 'FOOD' as const, sourceId: order.orderId };
    source = { ...site, ...ref, visit: { memberId, visitId, entitlementId, towerId }, resourceId: memberId,
      payerId: order.guestId, payerRole: 'visitor', partnerId: order.outletId, accountId, methods: ['UPI'],
      grossPaise: order.grossPaise, expiresAt: order.expiresAt, requiresDelivery: false };
    return ref;
  }
  async function accept(actor: Authority, orderId: string, started: Output<'startPaymentAttempt'>) {
    const rail = await checkout(now, orderId, started, () => payments().run(processor, 'payments-and-finance.pending',
      s => s.pending(site).attempts), {
      accountId, source: { sourceId: orderId, sourceType: 'FOOD', outletId: outlet, mealEligible: false },
    });
    const evidence = await rail.capture();
    const verify = () => payments().run(processor, 'payments-and-finance.verifyAttempt', s => s.verifyAttempt(site, evidence));
    const receipt = await verify();
    assert.equal(receipt.status, 'CONFIRMED');
    await h.restart();
    assert.deepEqual(await verify(), receipt);
    const event = await withScope(db[finance.name].pool, relay, async client => {
      const { rows } = await client.query<{ envelope: unknown }>(
        "SELECT envelope FROM outbox_events WHERE event_type='funding.confirmed'");
      assert.equal(rows.length, 1);
      return envelope.parse(rows[0].envelope);
    });
    assert.equal(event.subject, receipt.obligationId);
    await (await fundedFood(orderId, await h.resolve(actor))).consume(event, kitchen);
    await h.restart();
    const beforeCommit = await fundedFood(orderId, await h.resolve(actor));
    await beforeCommit.consume(event, kitchen);
    await (await fundedFood(orderId, await h.resolve(actor))).drain(kitchen, orderId);
    assert.equal(pos.admin.calls('submit'), 1);
    assert.equal(latest?.status, 'COMMITTED');
    return () => beforeCommit.guestPickup(orderId, notify);
  }
  async function ready(actor: Authority, id: string, expectedVersion: number) {
    pos.admin.observe(id, 'READY');
    const updated = await call(await fundedFood(id), kitchen, 'reconcileFoodOrder', { id, expectedVersion });
    assert.equal(updated.status, 'READY');
    return (await fundedFood(id, await h.resolve(actor))).guestPickup(id, notify);
  }
  const collect = async (id: string, code: string, expectedVersion: number, command: string) =>
    call(await fundedFood(id), desk, 'redeemFoodPickup', { id, code, expectedVersion }, command);
  return { ...h, prepare, project, accept, ready, collect, checks, advance() { clock += 1000; } };
}
