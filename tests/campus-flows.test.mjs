import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { signInFixture, scope } from './identity-fixture.mjs';
import { createCampusSimulator } from '../services/partners/campus/index.mjs';
import { createMessaging } from '../services/partners/messaging/index.mjs';
import { createPosAdapter } from '../services/partners/pos/index.mjs';
import { createMemoryStore, createRazorpayTestAdapter } from '../services/partners/razorpay/index.mjs';
import dev from '../config/rmz-development.json' with { type: 'json' };

test('Mumbai development config covers six matching app pairs and the four portals', () => {
  assert.equal(dev.projectId, 'rmz-campus-dev');
  assert.equal(dev.region, 'asia-south1');
  assert.equal(dev.syntheticDataOnly, true);
  assert.equal(dev.apps.length, 16);
  assert.equal(new Set(dev.apps.map(a => a.appId)).size, 16);
  for (const app of dev.apps) {
    assert.equal(app.state, 'ACTIVE');
    assert.ok(app.appId.startsWith('1:' + dev.projectNumber + ':' + app.os + ':'));
  }
  const packages = dev.apps.filter(a => a.os === 'android').map(a => a.packageName).sort();
  assert.deepEqual(packages, dev.apps.filter(a => a.os === 'ios').map(a => a.bundleId).sort());
  assert.equal(new Set(packages).size, 6);
  assert.ok(packages.every(name => name.startsWith('dev.rmzcampus.')));
  assert.equal(dev.apps.filter(a => a.os === 'web').length, 4);
});

test('push validation targets the correct app for each of the 12 mobile registrations', async () => {
  const requests = [];
  for (const registration of dev.apps.filter(a => a.os !== 'web')) {
    const push = {
      projectId: dev.projectId, iosBundleId: registration.bundleId,
      androidPackage: registration.packageName, getAccessToken: async () => 'simulated',
      async transport(url, { body }) {
        requests.push({ url, ...JSON.parse(body) });
        return Response.json({});
      },
    };
    const messages = createMessaging({ ...scope, push });
    const result = await messages.send({ ...scope, requestId: registration.appId,
      to: 'synthetic-installation', channel: 'push', platform: registration.os,
      kind: 'update', expiresAt: Date.now() + 60000 });
    assert.equal(result.status, 'validated');
    const { url, validate_only, message } = requests.at(-1);
    assert.equal(url, 'https://fcm.googleapis.com/v1/projects/rmz-campus-dev/messages:send');
    assert.equal(validate_only, true);
    if (registration.os === 'ios') {
      assert.equal(message.apns.headers['apns-topic'], registration.bundleId);
    } else {
      assert.equal(message.android.restricted_package_name, registration.packageName);
    }
  }
  assert.equal(requests.length, 12);
});

test('synthetic messaging OTP establishes an employee session only in its assigned scope', async () => {
  const { identity, sessionToken } = await signInFixture();
  const staff = { ...scope, role: 'employee' };
  assert.throws(() => identity.authorize(sessionToken, { ...staff, role: 'tenant-admin' }));
  assert.throws(() => identity.authorize(sessionToken, { ...staff, campusId: 'another-campus' }));
  await assert.rejects(identity.issueFirebaseToken(sessionToken));
  identity.signOut(sessionToken);
  assert.throws(() => identity.authorize(sessionToken, staff));
});

// A deterministic wire fixture. No network or vendor account is used.
function checkout(amountPaise) {
  const writes = [];
  const provider = createRazorpayTestAdapter({
    ...scope, accountId: 'acc_Test123', keyId: 'rzp_test_Test123', store: createMemoryStore(),
    keySecret: randomBytes(32).toString('hex'), webhookSecret: randomBytes(32).toString('hex'),
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      if (init.method === 'POST') writes.push(path);
      if (path === '/v1/orders') return Response.json({
        ...JSON.parse(init.body), id: 'order_Test123', entity: 'order', status: 'created',
        amount_paid: 0, amount_due: amountPaise,
      });
      if (path === '/v1/payments/pay_Test123') return Response.json({
        id: 'pay_Test123', entity: 'payment', order_id: 'order_Test123', currency: 'INR',
        amount: amountPaise, status: 'captured', captured: true, amount_refunded: 0, refund_status: null,
      });
      if (path === '/v1/payments/pay_Test123/refund') return Response.json({
        ...JSON.parse(init.body), id: 'rfnd_Test123', entity: 'refund', payment_id: 'pay_Test123',
        currency: 'INR', status: 'processed',
      });
      throw new Error('Unexpected operation');
    },
  });
  return { provider, writes };
}

test('a simulated payment dispatches once, a confirmed POS rejection reconciles one refund', async () => {
  const shop = { ...scope, outletId: 'restaurant' };
  const { provider, writes } = checkout(5000);
  const pos = createPosAdapter({ scope: shop, policy: {
    reviewAfterMs: 60000, refundReviewAfterMs: 120000, refundOnRejection: true,
  } });
  pos.syncMenu({ ...shop, revision: 1, items: [{ sku: 'meal', name: 'Meal', pricePaise: 5000, stock: 3 }] });
  const orderId = 'meal-1';
  const cart = { ...shop, revision: 1, orderId, lines: [{ sku: 'meal', quantity: 1 }] };
  const { currency, amountPaise } = pos.quote(cart);
  const { razorpayOrderId } = await provider.createOrder({ ...shop, orderId, currency, amountPaise });
  pos.startOrder({ ...cart, razorpayOrderId });
  const paid = await provider.getPayment(orderId, 'pay_Test123');
  assert.throws(() => pos.payment({ ...paid, tenantId: 'foreign' }));
  assert.deepEqual(pos.payment(paid).commands.map(c => c.type), ['dispatch_order']);
  assert.deepEqual(pos.payment(paid).commands, []);
  const rejection = { ...shop, orderId, eventId: 'decline-1', status: 'rejected' };
  const { commands } = pos.orderStatus(rejection);
  assert.equal(commands.length, 1);
  assert.deepEqual(pos.orderStatus(rejection).commands, []);
  const refund = await provider.refund(commands[0]);
  const { order } = pos.refundStatus(refund);
  assert.equal(order.refund, 'processed');
  assert.equal(order.pickupEligible, false);
  assert.equal(order.payoutEligible, false);
  const delayed = pos.refundStatus({ ...refund, eventId: 'late-pending', status: 'pending' });
  assert.equal(delayed.order.refund, 'processed');
  assert.deepEqual(delayed.commands, []);
  const conflict = pos.refundStatus({ ...refund, eventId: 'late-failure', status: 'failed' });
  assert.equal(conflict.order.refund, 'processed');
  assert.equal(conflict.order.review, 'conflict_after_refund');
  assert.deepEqual(conflict.commands.map(c => c.type), ['manual_review']);
  assert.equal(conflict.order.payoutEligible, false);
  assert.equal(conflict.order.pickupEligible, false);
  assert.deepEqual(writes, ['/v1/orders', '/v1/payments/pay_Test123/refund']);
});

test('an EV reservation reconciles only its own verified capture, including replays', async () => {
  const slot = { chargerId: 'ev-01', slotId: 'slot-1', amountPaise: 15000, available: true };
  const { ev } = createCampusSimulator({ campuses: [
    { campusId: scope.campusId, slots: [slot] },
  ] }).scope(scope);
  const { provider, writes } = checkout(slot.amountPaise);
  ev.reserve({ reservationId: 'r1', slotId: slot.slotId });
  const order = await provider.createOrder(ev.bill('r1'));
  ev.bindOrder('r1', order.razorpayOrderId);
  const payment = await provider.getPayment(order.orderId, 'pay_Test123');
  assert.throws(() => ev.reconcile({ ...payment, tenantId: 'foreign' }));
  assert.equal(ev.reconcile(payment).status, 'paid');
  assert.equal(ev.reconcile(payment).status, 'paid');
  assert.deepEqual(writes, ['/v1/orders']);
});
