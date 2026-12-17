import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { operations, type OperationName, type Output } from '@rmz/contracts';
import type { Page } from 'playwright';
import { withPilotBrowser } from './fixture.ts';

const outlet = 'outlet-a';
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true });
const click = (page: Page, name: string | RegExp) => button(page, name).click();

// Observe the real application traffic. Only the UI can send a command.
function observe(page: Page, portal: 'customer' | 'partner', writes: string[]) {
  const prefix = '/_pilot/' + portal;
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && path.startsWith('/_pilot/')) writes.push(path);
  });
  return async function perform<K extends OperationName>(label: string, op: K, id = ''): Promise<Output<K>> {
    const { method, path, output } = operations[op];
    const expected = prefix + path.replace('{id}', encodeURIComponent(id));
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === method && new URL(r.url()).pathname === expected),
      click(page, label),
    ]);
    assert(response.ok(), op + ' HTTP ' + response.status());
    const parsed = output.safeParse(await response.json());
    assert(parsed.success, op + ' response did not match its contract');
    return parsed.data as Output<K>;
  };
}

test('Employee checkout and Partner Café collection share one funded pickup order', { timeout: 180_000 }, async () => {
  const preview = process.env.PILOT_CAFE_PREVIEW;
  if (preview) await mkdir(preview, { recursive: true });
  async function capture(page: Page, name: string) {
    // Capture only before code display or after collection has cleared the code.
    if (preview) await page.screenshot({ path: join(preview, 'cafe-' + name + '.png'), fullPage: true });
  }
  await withPilotBrowser({ port: 38234, slugs: ['customer', 'partner'] }, async ({ login, db, httpErrors }) => {
    const writes: string[] = [];
    const { page: employee, ctx: buyer } = await login('customer');
    assert(buyer.authorities.some(a => a.role === 'employee' && a.resource === outlet));
    const purchase = observe(employee, 'customer', writes);
    const panel = employee.getByRole('dialog');
    await click(employee, 'Food');
    await panel.getByText('Open now', { exact: true }).waitFor();
    await click(employee, 'View menu for Courtyard Café');
    await click(employee, 'Add one Garden thali');
    const quote = await purchase('Review order · ₹200', 'quoteFoodCart', outlet);
    assert.equal(quote.grossPaise, 20_000);
    assert.deepEqual(quote.lines, [{ sku: 'lunch', pricePaise: 20_000, quantity: 1 }]);
    await panel.getByRole('radio', { name: 'Counter pickup', checked: true }).waitFor();
    const order = await purchase('Simulate order · ₹200', 'placeFoodOrder');
    assert.equal(order.status, 'AWAITING_FUNDING');
    assert.equal(order.fulfilment, 'PICKUP');
    assert.equal(order.outletId, outlet);
    await click(employee, 'Choose payment and benefits');
    const intent = await purchase('Review payment', 'createPaymentIntent');
    assert.equal(intent.sourceId, order.orderId);
    assert.equal(intent.sourceType, 'FOOD');
    assert.equal(intent.cashDuePaise, quote.grossPaise);
    await panel.getByRole('radio', { name: 'Credit or debit card' }).click();
    const payment = await purchase('Simulate payment · ₹200', 'startPaymentAttempt', intent.obligationId);
    assert.equal(payment.obligationId, intent.obligationId);
    assert.equal(payment.attempt.method, 'CARD');
    await panel.getByText('Payment complete', { exact: true }).waitFor();
    await panel.getByText('Payment receipt', { exact: true }).waitFor();
    await click(employee, 'Back to order');
    await panel.getByText('Ready for pickup', { exact: true }).waitFor();
    await button(employee, 'Show pickup code').waitFor();
    await capture(employee, 'ready');

    const { page: partner, ctx: cashier } = await login('partner');
    assert(cashier.authorities.some(a => a.role === 'outlet' && a.resource === outlet && a.shiftId));
    const counter = observe(partner, 'partner', writes);
    await click(partner, 'Orders');
    const verify = 'Verify pickup for ' + order.orderId;
    await button(partner, verify).waitFor();
    await partner.getByText(order.orderId + ' · Counter pickup', { exact: true }).waitFor();
    await partner.getByText('Tower A · Ground floor · Open now', { exact: true }).waitFor();
    await capture(partner, 'partner-ready');

    const pickup = await purchase('Show pickup code', 'getFoodPickupCode', order.orderId);
    assert.equal(pickup.orderId, order.orderId);
    const shown = await panel.getByText(/^\d{6}$/).innerText();
    assert(shown === pickup.code, 'Displayed code must match the active order');
    await click(partner, verify);
    await partner.getByLabel('Pickup code for ' + order.orderId).fill(shown)
      .catch(() => { throw new Error('Could not enter the displayed pickup code'); });
    const receipt = await counter('Confirm pickup', 'redeemFoodPickup', order.orderId);
    assert.equal(receipt.status, 'COLLECTED');
    assert.equal(receipt.orderId, order.orderId);
    assert(receipt.version > pickup.version);
    await partner.getByText('Pickup confirmed for ' + order.orderId).waitFor();
    await partner.getByText('Collected', { exact: true }).waitFor();
    assert.equal(await button(partner, verify).count(), 0);
    await capture(partner, 'partner-collected');

    await employee.bringToFront();
    await panel.getByText('Collected', { exact: true }).first().waitFor();
    await panel.getByRole('radio', { name: '4 stars' }).waitFor();
    assert.equal(await panel.getByText(/^\d{6}$/).count(), 0);
    assert.equal(await button(employee, 'Show pickup code').count(), 0);
    await capture(employee, 'collected');
    await partner.reload();
    await partner.getByText(order.orderId + ' · Counter pickup', { exact: true }).waitFor();
    await partner.getByText('Collected', { exact: true }).waitFor();
    assert.equal(await button(partner, verify).count(), 0);

    const sale = await db.inspect('food-ordering').query(`SELECT status, fulfilment,
      collection_operation_id IS NOT NULL AS redeemed, code_key_id IS NULL AND code_expires_at IS NULL AS cleared,
      delivery_id IS NULL AND destination_id IS NULL AS counter_only
      FROM food_orders WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND outlet_id=$1
      AND order_id=$2 AND cart_id=$3 AND obligation_id=$4 AND channel='EMPLOYEE'`,
    [outlet, order.orderId, quote.cartId, intent.obligationId]);
    assert.deepEqual(sale.rows, [{ status: 'COLLECTED', fulfilment: 'PICKUP', redeemed: true, cleared: true, counter_only: true }]);
    const payments = await db.inspect('payments-and-finance').query(`SELECT
      envelope->'data'->>'attemptId' AS attempt, (envelope->'data'->>'amountPaise')::int AS amount
      FROM outbox_events WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND event_type='payment.captured'
      AND envelope->'data'->>'obligationId'=$1`, [intent.obligationId]);
    assert.deepEqual(payments.rows, [{ attempt: payment.attempt.attemptId, amount: quote.grossPaise }]);
    assert.deepEqual(writes, [
      '/_pilot/customer/api/v1/outlets/outlet-a/carts', '/_pilot/customer/api/v1/orders',
      '/_pilot/customer/api/v1/payment-intents', '/_pilot/customer/api/v1/payment-intents/' + intent.obligationId + '/attempts',
      '/_pilot/partner/api/v1/orders/' + order.orderId + '/pickup',
    ]);
    assert.deepEqual(httpErrors, []);
  });
});
