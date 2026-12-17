import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { operations } from '@rmz/contracts';
import { withDatabases } from '../postgres/harness.ts';
import { outlet } from './commerce-fixtures.ts';
import { site } from './guest-claim-owners.ts';
import { guestOrders } from './guest-order-owners.ts';
import { command } from './guest-shared.ts';

const forbidden = { code: 'FORBIDDEN' };
const denied = { ...forbidden, status: 403 };
const signedOut = { code: 'UNAUTHENTICATED', status: 401 };
const domains = ['identity-and-tenancy', 'access-and-safety', 'visitors-and-parcels', 'food-ordering', 'payments-and-finance'];

// W-06/07. One guest pays for a pickup before exit. A second guest from the same group is never its owner.
void withDatabases(domains, async db => {
  const h = await guestOrders(db);
  type Client = Awaited<ReturnType<typeof h.exchange>>;
  const issue = (client: Client) => client.api.call('issueCampusCredential', {
    issuanceId: randomUUID(), medium: 'ROTATING_QR',
  }, command());
  try {
    await h.prepare();
    const [first, second] = h.members;
    assert.equal(first.visitId, second.visitId);
    assert.notEqual(first.holder, second.holder);
    const guest = await h.exchange(h.link(first));
    const other = await h.exchange(h.link(second));
    await h.arrive(first.memberId, (await issue(guest)).presentationRef);
    await h.arrive(second.memberId, (await issue(other)).presentationRef);
    const pass = await issue(guest);
    const menu = await guest.api.call('getOutletMenu', { id: outlet });
    assert.equal(menu.items[0].stock, 2);
    const meal = { id: outlet, expectedVersion: menu.version, lines: [{ sku: menu.items[0].sku, quantity: 1 }] };
    const cart = await guest.api.call('quoteFoodCart', meal, command());
    const input = { cartId: cart.cartId, expectedVersion: cart.version, fulfilment: { mode: 'PICKUP' } } as const;
    await assert.rejects(other.api.call('placeFoodOrder', input, command()), denied);
    await assert.rejects(guest.api.call('placeFoodOrder', {
      ...input, fulfilment: { mode: 'DESK', destinationId: 'not-a-visitor-destination' },
    }, command()), denied);
    const orderKey = command();
    const placed = await guest.api.call('placeFoodOrder', input, orderKey);
    assert.equal(placed.status, 'AWAITING_FUNDING');
    assert.equal(placed.grossPaise, cart.grossPaise);
    const id = placed.orderId;
    const status = { id: first.visitId, memberId: first.memberId, kind: 'ORDER', resourceId: id } as const;
    const lookup = { ...site, ...status, guestId: first.holder };
    await assert.rejects(h.outstanding(lookup), forbidden);
    await h.restart();
    assert.deepEqual(await guest.api.call('placeFoodOrder', input, orderKey), placed);
    await assert.rejects(other.api.call('getFoodOrder', { id }), denied);
    const ref = await h.project(guest.actor, id);
    await assert.rejects(other.api.call('createPaymentIntent', ref, command()), denied);
    const bill = await guest.api.call('createPaymentIntent', ref, command());
    assert.equal(bill.cashDuePaise, placed.grossPaise);
    assert(h.checks.payment > 0);
    const payment = { id: bill.obligationId };
    const choices = await guest.api.call('getPaymentMethods', payment);
    assert.deepEqual(choices.methods, [{ method: 'UPI', flow: 'REDIRECT' }]);
    const started = await guest.api.call('startPaymentAttempt', {
      ...payment, method: 'UPI', expectedVersion: bill.version,
    }, command());
    const stalePickup = await h.accept(guest.actor, id, started);
    assert.equal((await guest.api.call('getPaymentIntent', payment)).status, 'COMMITTED');
    const accepted = await guest.api.call('getFoodOrder', { id });
    assert.equal(accepted.status, 'ACCEPTED');
    // Independent S08 status and S06 readiness operations must both finish with the same obligation.
    const [delivery, concurrent] = await Promise.all([
      h.ready(guest.actor, id, accepted.version), guest.api.call('getPaymentIntent', payment),
    ]);
    assert.equal(concurrent.status, 'COMMITTED');
    assert.equal(concurrent.sourceId, id);
    // Holding an earlier CONFIRMED receipt cannot bypass the newer COMMITTED decision.
    await assert.rejects(stalePickup(), { code: 'UNAVAILABLE' });
    const ready = await guest.api.call('getFoodOrder', { id });
    assert.equal(ready.status, 'READY');
    assert.equal(ready.fulfilment, 'PICKUP');
    assert.equal(ready.reviewOpen, false);
    await assert.rejects(guest.api.call('getFoodPickupCode', { id }), denied);

    h.advance();
    await h.checkout(first.memberId);
    await h.checkout(second.memberId);
    await h.restart();
    assert.equal(await h.writer(guest.actor), null);
    await assert.rejects(h.scan(first.memberId, pass.presentationRef), forbidden);
    await assert.rejects(guest.api.call('getFoodOrder', { id }, { previous: ready }), denied);
    await assert.rejects(guest.api.call('placeFoodOrder', input, orderKey), denied);
    await assert.rejects(guest.api.call('getPaymentIntent', payment), denied);
    await assert.rejects(h.exchange(h.link(first)), signedOut);
    const checks = h.checks.owner;
    await assert.rejects(h.outstanding({ ...lookup, memberId: second.memberId, guestId: second.holder }), forbidden);
    assert(h.checks.owner > checks);
    await assert.rejects(h.exchange(h.link(second, 'ORDER', id)), signedOut);
    const proof = await h.outstanding(lookup);
    assert.equal(proof.openedAt, placed.createdAt);
    assert.equal(proof.entitlementId, first.entitlementId);
    assert.equal(proof.version, ready.version);
    const link = h.link(first, 'ORDER', id);
    const reader = await h.exchange(link);
    assert.notEqual(reader.actor.sessionId, guest.actor.sessionId);
    assert.equal(reader.actor.resource, id);
    assert.deepEqual(reader.actor.permissions, [
      operations.getOutstandingVisitService.permission, operations.getFoodOrder.permission,
    ]);
    await h.restart();
    await assert.rejects(h.exchange(link), signedOut);
    const summary = await reader.api.call('getOutstandingVisitService', status);
    assert.deepEqual(summary, { kind: 'ORDER', resourceId: id, version: ready.version, expiresAt: proof.expiresAt });
    const existing = await reader.api.call('getFoodOrder', { id });
    assert.deepEqual(existing, ready);
    await assert.rejects(reader.api.call('getFoodOrder', { id: randomUUID() }), denied);
    await assert.rejects(reader.api.call('getFoodPickupCode', { id }), denied);
    await assert.rejects(reader.api.call('getOutletMenu', { id: outlet }), denied);
    await assert.rejects(reader.api.call('quoteFoodCart', meal, command()), denied);
    await assert.rejects(reader.api.call('placeFoodOrder', input, orderKey), denied);
    await assert.rejects(reader.api.call('createPaymentIntent', ref, command()), denied);
    await assert.rejects(issue(reader), denied);

    // The private notification channel delivered a code before exit. The status link never conveys it.
    const operation = randomUUID();
    const pickup = await h.collect(id, delivery.code, ready.version, operation);
    assert.equal(pickup.status, 'COLLECTED');
    await h.restart();
    assert.deepEqual(await h.collect(id, delivery.code, ready.version, operation), pickup);
    await assert.rejects(h.outstanding(lookup), forbidden);
    assert.equal(await h.writer(reader.actor), null);
    await assert.rejects(reader.api.call('getFoodOrder', { id }, { previous: existing }), denied);
    await assert.rejects(h.exchange(h.link(first, 'ORDER', id)), signedOut);
    console.log('PASS W-06/07 · S01/03/05 guest → S06 pickup → S08 verified funding, status only after exit until collection');
  } finally { await h.close(); }
});
