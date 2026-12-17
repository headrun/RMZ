import { expect, test } from '../world.ts';
import { button, click, enter, exit, paidOnce, perform, release, reopenParking, travel } from './actions.ts';

test('PRD-06 visitor exit exception, late card capture and callback replay close one session @phone', async ({ world }) => {
  const { page: guest } = await world.login('visitor');
  await click(guest, 'Parking');
  await expect(guest.getByText(/No parking session is linked yet/)).toBeVisible();
  const { page: lane } = await world.login('parking-valet', { duty: 'Parking' });
  const vehicle = 'Visitor · pay later';
  const ticket = await enter(lane, vehicle, 'bay-b', 'FASTag');
  const id = ticket.settlement.obligationId;
  expect(ticket.payer).toBe('VISITOR');
  await click(lane, 'Clear vehicle');
  await exit(lane, vehicle, ticket);
  await release(lane, ticket);
  await expect(lane.getByText('Payment requested from payer')).toBeVisible();
  await world.scenario('payment', id, 'PENDING');
  await reopenParking(guest);
  await expect(guest.getByText('B1 · bay-b', { exact: true })).toBeVisible();
  await expect(guest.getByText('Exited', { exact: true })).toBeVisible();
  const attempt = await perform(guest, 'Pay by card', 'startPaymentAttempt', id);
  expect(attempt.attempt).toMatchObject({ method: 'CARD', status: 'PENDING', amountPaise: 5000 });
  await expect(guest.getByText(/Waiting for payment confirmation/)).toBeVisible();
  await expect(button(guest, 'Pay by card')).toHaveCount(0);
  await expect(button(guest, 'Check payment status')).toBeEnabled();
  // Concurrent copies of the same signed capture and a third delivery under
  // a changed event header must reach the connector inbox only once.
  const captured = await world.finance('signedCapture', id) as { receiptId: string };
  expect(captured).toMatchObject({ status: 'CONFIRMED', attemptId: attempt.attempt.attemptId,
    deliveries: ['DUPLICATE', 'QUEUED', 'DUPLICATE'], queued: 1, checkouts: 1 });
  // The guest app polls the original obligation. That authenticated read
  // relays the verified capture without racing its own refresh control.
  await expect(lane.getByText('Payment confirmed', { exact: true })).toBeVisible();
  const original = await paidOnce(world, ticket, 5000, 'CARD');
  expect(original).toBe(captured.receiptId);
  await click(lane, 'Check current status');
  await expect(lane.getByText('Receipt ' + original)).toBeVisible();
  await expect(guest.getByText('Settled · Receipt ' + original)).toBeVisible();
  expect(await paidOnce(world, ticket, 5000, 'CARD')).toBe(original);
});

test('PRD-06 pending FASTag release confirms the original debit once with no customer retry @phone', async ({ world }) => {
  const { page: employee } = await world.login('customer');
  await travel(employee);
  const { page: lane } = await world.login('parking-valet', { duty: 'Parking' });
  const ticket = await enter(lane, 'Vehicle D', 'bay-d', 'FASTag');
  const id = ticket.settlement.obligationId;
  await world.scenario('payment', id, 'PENDING');
  await click(lane, 'Clear vehicle');
  await exit(lane, 'Vehicle D', ticket);
  await click(employee, 'Refresh parking');
  await expect(employee.getByText(/Waiting for settlement/)).toBeVisible();
  await expect(button(employee, 'Review parking payment')).toHaveCount(0);
  const db = world.db.inspect('payments-and-finance');
  const query = () => db.query(`SELECT attempt_id, status FROM payment_attempts WHERE tenant_id='headrun'
    AND campus_id='headrun-pilot' AND obligation_id=$1 AND method='FASTAG'`, [id]);
  const original = (await query()).rows;
  expect(original).toEqual([{ attempt_id: expect.any(String), status: 'PENDING' }]);
  await world.scenario('payment', id, 'CAPTURED');
  await release(lane, ticket);
  const receipt = await paidOnce(world, ticket, 5000, 'FASTAG');
  expect((await query()).rows).toEqual([{ ...original[0], status: 'CAPTURED' }]);
  await click(employee, 'Refresh parking');
  await expect(employee.getByText(receipt, { exact: true })).toBeVisible();
  await expect(button(employee, 'Review parking payment')).toHaveCount(0);
});

test('PRD-06/36 confirmed unpaid release creates a request and escalates to Finance @desktop', async ({ world }) => {
  const { page: employee } = await world.login('customer');
  await travel(employee);
  const { page: lane } = await world.login('parking-valet', { duty: 'Parking' });
  const ticket = await enter(lane, 'Vehicle B', 'bay-b', 'FASTag');
  const id = ticket.settlement.obligationId;
  await click(lane, 'Clear vehicle');
  await exit(lane, 'Vehicle B', ticket);
  await release(lane, ticket);
  await expect(lane.getByText('Payment requested from payer')).toBeVisible();
  await click(employee, 'Refresh parking');
  await expect(button(employee, 'Review parking payment')).toBeVisible();
  const actions = await world.finance('escalate', id);
  expect(actions).toEqual(['LOOKUP', 'REQUEST_PAYMENT', 'FINANCE_REVIEW']);
  const admin = await world.admin();
  await admin.getByRole('combobox', { name: 'Workspace', exact: true }).selectOption({ label: 'Daily reconciliation' });
  await expect(admin.getByText(id + ' · Opened', { exact: false })).toBeVisible();
  await click(admin, 'Trace payment');
  await expect(admin.getByText('Ledger entries for ' + id)).toBeVisible();
  await expect(admin.getByText('Parking · ' + ticket.id + ' · Open')).toBeVisible();
  await expect(admin.getByText(/Fastag · ₹50.00 · Failed/)).toBeVisible();
  await expect(button(admin, 'Close day')).toBeDisabled();
  const { rows } = await world.db.inspect('payments-and-finance').query(`SELECT status, method, amount_paise::int amount
    FROM payment_attempts WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND obligation_id=$1`, [id]);
  expect(rows).toEqual([{ status: 'FAILED', method: 'FASTAG', amount: 5000 }]);
});
