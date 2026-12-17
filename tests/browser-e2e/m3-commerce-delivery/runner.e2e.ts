import { operations } from '@rmz/contracts';
import { expect, test } from '../world.ts';
import { act, button, checkCapture, click, orderRow, orderWrap } from './actions.ts';

test('PRD-14 · A failed desk handover stays open until Runner B accepts and double-taps Delivered @phone', async ({ world }) => {
  const { page: employee } = await world.login('customer');
  const { panel, order, intent, pay } = await orderWrap(employee, true);
  const attempt = await pay();
  await expect(panel.getByText('Payment complete', { exact: true })).toBeVisible();
  const job = await act(employee, 'getDeliveryProgress', order.orderId, 'Back to order');
  expect(job.state).toBe('AVAILABLE');
  await expect(panel.getByText('Waiting for a runner')).toBeVisible();
  await expect(button(employee, 'Show pickup code')).toHaveCount(0);

  const { page: partner } = await world.login('partner', { device: 'phone' });
  await click(partner, 'Orders');
  const row = orderRow(partner, order.orderId);
  await expect(row.getByText('Ready', { exact: true })).toBeVisible();
  await expect(row.getByText(/Delivery · Available/)).toBeVisible();
  await expect(row.getByRole('button', { name: /Verify pickup/ })).toHaveCount(0);
  const { page: runner, ctx: outgoing } = await world.login('delivery-runner');
  await expect(button(runner, 'Claim delivery')).toBeVisible();
  // The seeded sample may be ahead of the employee's new job.
  const card = runner.getByText('Delivery ' + job.id, { exact: true });
  if (!await card.isVisible()) await click(runner, 'Next available job');
  await expect(card).toBeVisible();
  await expect(runner.getByText(/Desk A|Tower A|Destination/)).toHaveCount(0);
  await act(runner, 'claimDelivery', job.id, 'Claim delivery');
  await expect(runner.getByText('Order ' + order.orderId, { exact: true })).toBeVisible();
  await expect(runner.getByText('Tower A · Floor 2')).toBeVisible();
  await expect(runner.getByText('Desk A', { exact: true })).toBeVisible();
  await expect(button(runner, 'Claim delivery')).toHaveCount(0);
  await act(runner, 'pickUpDelivery', job.id, 'Confirm pickup');
  await expect(panel.getByText('Out for delivery', { exact: true })).toBeVisible();
  await expect(row.getByText(/Delivery · Picked up/)).toBeVisible();

  await click(runner, 'Report a problem');
  await expect(runner.getByText('Why is it still open?')).toBeVisible();
  await expect(button(runner, 'Delivered')).toHaveCount(0);
  const failed = await act(runner, 'reportDeliveryFailure', job.id, 'Recipient unavailable');
  expect(failed).toMatchObject({ state: 'HANDOVER_FAILED', reason: 'RECIPIENT_UNAVAILABLE' });
  await expect(panel.getByText('Handover unsuccessful')).toBeVisible();
  await expect(panel.getByRole('radio', { name: '4 stars' })).toHaveCount(0);
  const db = world.db.inspect('runner-delivery');
  const jobs = async () => (await db.query(`
    SELECT delivery_id, state, runner_id, runner_shift_id, failure_reason, completed_at FROM delivery_jobs
    WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND outlet_id='outlet-a' AND order_id=$1`,
  [order.orderId])).rows;
  expect(await jobs()).toEqual([expect.objectContaining({ delivery_id: job.id, failure_reason: failed.reason,
    state: 'HANDOVER_FAILED', completed_at: null })]);
  await click(runner, 'Transfer to a runner');
  await expect(button(runner, 'Offer transfer')).toBeDisabled();
  await runner.getByLabel('Incoming shift ID').fill('shift-runner-b');
  await act(runner, 'offerDeliveryTransfer', job.id, 'Offer transfer');
  await expect(runner.getByText('Awaiting acceptance')).toBeVisible();
  await expect(panel.getByText('Runner handover pending')).toBeVisible();
  await click(runner, 'Hand over shift');
  await expect(runner.getByLabel('Work email')).toBeVisible();
  await expect(runner.getByText(/Desk A|Tower A/)).toHaveCount(0);

  const { page: relief, ctx: incoming } = await world.login('delivery-runner', { duty: 'Runner B' });
  expect(incoming.sessionId === outgoing.sessionId).toBe(false);
  const custodian = incoming.authorities.find(a => a.shiftId === 'shift-runner-b' && a.role === 'runner');
  expect(custodian).toBeDefined();
  await expect(relief.getByText('Delivery ' + job.id, { exact: true })).toBeVisible();
  await expect(button(relief, 'Accept custody')).toBeVisible();
  await expect(relief.getByText(/Desk A|Tower A|Destination/)).toHaveCount(0);
  await expect(button(relief, 'Delivered')).toHaveCount(0);
  await act(relief, 'acceptDeliveryTransfer', job.id, 'Accept custody');
  await expect(relief.getByText('Order ' + order.orderId, { exact: true })).toBeVisible();
  await expect(relief.getByText('Desk A', { exact: true })).toBeVisible();
  await expect(relief.getByText('Tower A · Floor 2')).toBeVisible();
  await expect(relief.locator('input,textarea,canvas,[role="textbox"]')).toHaveCount(0);
  await expect(relief.getByText(/\b(PIN|QR|signature|photo)\b/i)).toHaveCount(0);
  const deliveries: unknown[] = [];
  relief.on('request', request => {
    if (request.url().endsWith(operations.completeDelivery.path.replace('{id}', job.id))) {
      deliveries.push(Object.keys(request.postDataJSON()).sort());
    }
  });
  const proof = await act(relief, 'completeDelivery', job.id, () => button(relief, 'Delivered').dblclick());
  expect(proof).toMatchObject({ state: 'DELIVERED', id: job.id, orderId: order.orderId, completedAt: proof.updatedAt });
  await expect(relief.getByText('Delivery confirmed')).toBeVisible();
  await expect(button(relief, 'Delivered')).toHaveCount(0);
  await expect(panel.getByText('Delivery completed', { exact: true })).toBeVisible();
  await expect(panel.getByRole('radio', { name: '4 stars' })).toBeVisible();
  await expect(row.getByText('Delivered', { exact: true })).toBeVisible();
  expect(deliveries).toEqual([['expectedVersion']]);
  expect(await jobs()).toEqual([{ delivery_id: job.id, state: 'DELIVERED', runner_id: custodian!.principal,
    runner_shift_id: custodian!.shiftId, failure_reason: null, completed_at: new Date(proof.completedAt) }]);
  const events = await db.query(`SELECT envelope->'data' AS proof FROM outbox_events
    WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND event_type='delivery.completed'
      AND envelope->'data'->>'orderId'=$1`, [order.orderId]);
  expect(events.rows).toEqual([{ proof: { deliveryId: job.id, orderId: order.orderId, completedAt: proof.completedAt } }]);
  await checkCapture(world, intent.obligationId, attempt);
});
