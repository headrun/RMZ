import assert from 'node:assert/strict';
import { test } from 'node:test';
import { operations, type OperationName, type Output } from '@rmz/contracts';
import type { Page } from 'playwright';
import { withPilotBrowser } from './fixture.ts';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const click = (page: Page, name: string) => button(page, name).click();

// Match the receipt to the exact job or order. The queue also contains a seeded meal.
function observe(page: Page, portal: 'customer' | 'delivery-runner') {
  return async function act<K extends OperationName>(label: string, op: K, id = ''): Promise<Output<K>> {
    const { path, method, output } = operations[op];
    const expected = '/_pilot/' + portal + path.replace('{id}', encodeURIComponent(id));
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === method && new URL(r.url()).pathname === expected),
      click(page, label),
    ]);
    assert(response.ok(), op + ' HTTP ' + response.status());
    const result = output.safeParse(await response.json());
    assert(result.success, op + ' receipt did not match its contract');
    return result.data as Output<K>;
  };
}

test('Employee desk order stays open across failed delivery and runner custody transfer, then completes once',
  { timeout: 180_000 }, async () => {
    await withPilotBrowser({ port: 18843, slugs: ['customer', 'partner', 'delivery-runner'] },
      async ({ login, db, httpErrors }) => {
        const { page: employee } = await login('customer');
        const panel = employee.getByRole('dialog');
        const purchase = observe(employee, 'customer');
        await click(employee, 'Food');
        await click(employee, 'View menu for Courtyard Café');
        await click(employee, 'Add one Paneer tikka wrap');
        await click(employee, 'Review order · ₹140');
        await panel.getByRole('radio', { name: 'Desk delivery · Tower A · Desk A' }).click();
        const order = await purchase('Simulate order · ₹140', 'placeFoodOrder');
        assert.equal(order.fulfilment, 'DESK');
        assert.equal(order.status, 'AWAITING_FUNDING');
        await click(employee, 'Choose payment and benefits');
        const intent = await purchase('Review payment', 'createPaymentIntent');
        assert.equal(intent.sourceId, order.orderId);
        assert.equal(intent.cashDuePaise, 14_000);
        await panel.getByRole('radio', { name: 'Credit or debit card' }).click();
        const payment = await purchase('Simulate payment · ₹140', 'startPaymentAttempt', intent.obligationId);
        await panel.getByText('Payment complete', { exact: true }).waitFor();
        const job = await purchase('Back to order', 'getDeliveryProgress', order.orderId);
        assert.equal(job.state, 'AVAILABLE');
        await panel.getByText('Waiting for a runner').waitFor();
        assert.equal(await button(employee, 'Show pickup code').count(), 0);

        // The pilot POS prepares funded meals automatically. The counter tracks desk orders.
        const { page: partner } = await login('partner');
        await click(partner, 'Orders');
        const row = partner.getByRole('listitem').filter({ hasText: order.orderId + ' · Desk delivery' });
        await row.getByText('Ready', { exact: true }).waitFor();
        await row.getByText(/Delivery · Available/).waitFor();
        assert.equal(await row.getByRole('button', { name: /Verify pickup/ }).count(), 0);

        const { page: runner, ctx: outgoing } = await login('delivery-runner');
        const run = observe(runner, 'delivery-runner');
        await button(runner, 'Claim delivery').waitFor();
        const ticket = runner.getByText('Delivery ' + job.id, { exact: true });
        if (!await ticket.isVisible()) await click(runner, 'Next available job');
        await ticket.waitFor();
        assert.equal(await runner.getByText('Destination', { exact: true }).count(), 0);
        await run('Claim delivery', 'claimDelivery', job.id);
        await runner.getByText('Order ' + order.orderId, { exact: true }).waitFor();
        assert.equal(await runner.getByText(/Desk A$/).innerText(), 'Desk A');
        await runner.getByText('Tower A · Floor 2').waitFor();
        await run('Confirm pickup', 'pickUpDelivery', job.id);
        await panel.getByText('Out for delivery', { exact: true }).waitFor();
        await row.getByText(/Delivery · Picked up/).waitFor();
        await click(runner, 'Report a problem');
        const failed = await run('Recipient unavailable', 'reportDeliveryFailure', job.id);
        assert.equal(failed.reason, 'RECIPIENT_UNAVAILABLE');
        await panel.getByText('Handover unsuccessful').waitFor();
        assert.equal(await panel.getByRole('radio', { name: '4 stars' }).count(), 0);
        await click(runner, 'Transfer to a runner');
        await runner.getByLabel('Incoming shift ID').fill('shift-runner-b');
        await run('Offer transfer', 'offerDeliveryTransfer', job.id);
        await runner.getByText('Awaiting acceptance').waitFor();
        await panel.getByText('Runner handover pending').waitFor();
        await click(runner, 'Hand over shift');
        await runner.getByLabel('Work email').waitFor();
        assert.equal(await runner.getByText(job.id, { exact: false }).count(), 0);

        const { page: relief, ctx: incoming } = await login('delivery-runner', undefined, 'runner-b');
        assert(incoming.sessionId !== outgoing.sessionId, 'Incoming runner requires a fresh session');
        await relief.getByText('Delivery ' + job.id, { exact: true }).waitFor();
        await button(relief, 'Accept custody').waitFor();
        assert.equal(await relief.getByText('Destination', { exact: true }).count(), 0);
        const finish = observe(relief, 'delivery-runner');
        await finish('Accept custody', 'acceptDeliveryTransfer', job.id);
        await relief.getByText('Order ' + order.orderId, { exact: true }).waitFor();
        await relief.getByText('Desk A', { exact: true }).waitFor();
        const proof = await finish('Delivered', 'completeDelivery', job.id);
        assert.equal(proof.orderId, order.orderId);
        assert.equal(proof.id, job.id);
        await relief.getByText('Delivery confirmed').waitFor();
        assert.equal(await button(relief, 'Delivered').count(), 0);
        await panel.getByText('Delivery completed', { exact: true }).waitFor();
        await panel.getByRole('radio', { name: '4 stars' }).waitFor();
        await partner.reload();
        await row.getByText('Delivered', { exact: true }).waitFor();

        const jobs = await db.inspect('runner-delivery').query(`SELECT delivery_id, state, runner_shift_id,
          (SELECT count(*)::int FROM outbox_events WHERE tenant_id='headrun' AND campus_id='headrun-pilot'
            AND event_type='delivery.completed' AND envelope->'data'->>'orderId'=$1) AS completions
          FROM delivery_jobs WHERE tenant_id='headrun' AND campus_id='headrun-pilot'
            AND outlet_id='outlet-a' AND order_id=$1`, [order.orderId]);
        assert.deepEqual(jobs.rows, [{ delivery_id: job.id, state: 'DELIVERED', runner_shift_id: 'shift-runner-b', completions: 1 }]);
        const payments = await db.inspect('payments-and-finance').query(`SELECT envelope->'data'->>'attemptId' AS attempt,
          (envelope->'data'->>'amountPaise')::int AS amount FROM outbox_events
          WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND event_type='payment.captured'
            AND envelope->'data'->>'obligationId'=$1`, [intent.obligationId]);
        assert.deepEqual(payments.rows, [{ attempt: payment.attempt.attemptId, amount: 14_000 }]);
        assert.deepEqual(httpErrors, []);
      });
  });
