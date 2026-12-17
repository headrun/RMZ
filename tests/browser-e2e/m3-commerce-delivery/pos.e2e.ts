import { operations, type Output } from '@rmz/contracts';
import type { Page } from 'playwright/test';
import { expect, fillSecret, test, type MultiActorWorld } from '../world.ts';
import { act, button, checkCapture, click, orderRow, orderWrap, outlet } from './actions.ts';

// The shared observer revalidates the exact version using an ETag. A 304
// proves the writer did not change the receipt, a 200 must match in full.
async function refreshUnchanged(page: Page, original: Output<'getFoodOrder'>) {
  const path = operations.getFoodOrder.path.replace('{id}', original.orderId);
  const [read] = await Promise.all([
    page.waitForResponse(res => res.url().endsWith(path) && res.request().method() === 'GET'),
    click(page, 'Refresh'),
  ]);
  if (read.status() === 304) {
    expect(await read.request().headerValue('if-none-match')).toBeTruthy();
  } else {
    expect(read.status()).toBe(200);
    expect(operations.getFoodOrder.output.parse(await read.json())).toEqual(original);
  }
}

async function receipt(world: MultiActorWorld, id: string) {
  const result = await world.db.inspect('food-ordering').query(`
    SELECT o.status, o.review_open, p.attempts, p.retry_limit, p.lookup_for_attempt, p.supports_lookup,
      p.deduplicates, o.code_key_id IS NOT NULL AND o.code_expires_at IS NOT NULL AS code,
      p.pos_order_id IS NOT NULL AS acknowledged,
      (SELECT count(*)::int FROM outbox_events WHERE tenant_id=o.tenant_id AND campus_id=o.campus_id
        AND event_type='order.ready' AND envelope->'data'->>'orderId'=o.order_id) AS emitted
    FROM food_orders o JOIN food_pos_submissions p USING (tenant_id,campus_id,outlet_id,order_id)
    WHERE o.tenant_id='headrun' AND o.campus_id='headrun-pilot' AND o.outlet_id=$1 AND o.order_id=$2`, [outlet, id]);
  expect(result.rows).toHaveLength(1);
  return result.rows[0];
}

async function funding(world: MultiActorWorld, order: string, obligation: string) {
  const result = await world.db.inspect('payments-and-finance').query(`
    SELECT o.status, (SELECT count(*)::int FROM payment_attempts
      WHERE tenant_id=o.tenant_id AND campus_id=o.campus_id AND obligation_id=o.obligation_id) AS attempts,
      (SELECT count(*)::int FROM finance_payouts WHERE tenant_id=o.tenant_id AND campus_id=o.campus_id
        AND obligation_id=o.obligation_id) AS payouts,
      (SELECT count(*)::int FROM payment_refunds WHERE tenant_id=o.tenant_id AND campus_id=o.campus_id
        AND obligation_id=o.obligation_id) AS refunds,
      (SELECT coalesce(sum(cash_paise),0)::int FROM payment_refunds WHERE tenant_id=o.tenant_id AND campus_id=o.campus_id
        AND obligation_id=o.obligation_id AND status='REVERSED') AS reversed
    FROM payment_obligations o WHERE o.tenant_id='headrun' AND o.campus_id='headrun-pilot'
      AND o.source_type='FOOD' AND o.source_id=$1 AND o.obligation_id=$2`, [order, obligation]);
  expect(result.rows).toHaveLength(1);
  return result.rows[0];
}

const pending = { status: 'CONFIRMED', attempts: 1, refunds: 0, reversed: 0, payouts: 0 };
const submitted = { status: 'POS_PENDING', review_open: false, attempts: 1, retry_limit: 1,
  supports_lookup: true, deduplicates: true, lookup_for_attempt: 0, code: false, acknowledged: false, emitted: 0 };

test('PRD-13 · No POS reply keeps one payment pending until original-reference lookup and one counter pickup @desktop', async ({ world }) => {
  const { page: employee } = await world.login('customer');
  const { order, panel, pay, intent } = await orderWrap(employee);
  const { orderId } = order;
  await world.scenario('pos', orderId, 'NO_REPLY');
  const attempt = await pay();
  await expect(panel.getByText('Payment confirmed', { exact: true })).toBeVisible();
  const waiting = await act(employee, 'getFoodOrder', orderId, 'Back to order');
  expect(waiting).toMatchObject({ status: 'POS_PENDING', reviewOpen: false, orderId });
  await expect(panel.getByText('Waiting for outlet confirmation', { exact: true })).toBeVisible();
  await expect(button(employee, 'Show pickup code')).toHaveCount(0);
  await expect(button(employee, 'Choose payment and benefits')).toHaveCount(0);
  const { page: partner } = await world.login('partner', { device: 'desktop' });
  await click(partner, 'Orders');
  const row = orderRow(partner, orderId);
  await expect(row.getByText('Awaiting POS', { exact: true })).toBeVisible();
  await expect(row.getByRole('button')).toHaveCount(0);
  expect(await receipt(world, orderId)).toEqual(submitted);
  expect(await funding(world, orderId, intent.obligationId)).toEqual(pending);
  await world.scenario('pos', orderId, 'READY');
  await employee.bringToFront();
  await expect(panel.getByText('Ready for pickup', { exact: true })).toBeVisible();
  await expect(row.getByText('Ready', { exact: true })).toBeVisible();
  expect(await receipt(world, orderId)).toEqual({ ...submitted, status: 'READY', code: true, acknowledged: true, emitted: 1 });
  const pickup = await act(employee, 'getFoodPickupCode', orderId, 'Show pickup code');
  expect(pickup.orderId).toBe(orderId);
  const code = await panel.getByText(/^\d{6}$/).innerText();
  expect(code === pickup.code).toBe(true);
  await click(partner, 'Verify pickup for ' + orderId);
  await fillSecret(partner.getByLabel('Pickup code for ' + orderId), code);
  const collected = await act(partner, 'redeemFoodPickup', orderId, 'Confirm pickup');
  expect(collected).toMatchObject({ orderId, status: 'COLLECTED' });
  await expect(panel.getByText('Collected', { exact: true }).first()).toBeVisible();
  await expect(panel.getByText(/^\d{6}$/)).toHaveCount(0);
  await expect(button(partner, 'Verify pickup for ' + orderId)).toHaveCount(0);
  expect(await receipt(world, orderId)).toEqual({ ...submitted, status: 'COLLECTED', acknowledged: true, emitted: 1 });
  expect(await funding(world, orderId, intent.obligationId)).toEqual({ ...pending, status: 'COMMITTED', payouts: 1 });
  await checkCapture(world, intent.obligationId, attempt);
});

test('PRD-13 · POS rejection refunds once and a signed late Ready replay cannot reopen it or earn a payout @phone', async ({ world }) => {
  const { page: employee } = await world.login('customer');
  const { order, panel, pay, intent } = await orderWrap(employee);
  const { orderId } = order;
  await world.scenario('pos', orderId, 'REJECT');
  const attempt = await pay();
  await expect(panel.getByText('Reversed', { exact: true })).toBeVisible();
  await expect(panel.getByText('₹140 refunded', { exact: true })).toBeVisible();
  const rejected = await act(employee, 'getFoodOrder', orderId, 'Back to order');
  expect(rejected).toMatchObject({ orderId, status: 'REJECTED', reviewOpen: false });
  const { page: partner } = await world.login('partner', { device: 'phone' });
  await click(partner, 'Orders');
  const row = orderRow(partner, orderId);
  await expect(row.getByText('Rejected', { exact: true })).toBeVisible();
  await expect(row.getByRole('button')).toHaveCount(0);
  const reversal = { ...pending, status: 'REVERSED', refunds: 1, reversed: 14_000 };
  expect(await funding(world, orderId, intent.obligationId)).toEqual(reversal);
  // This isolated database contains only the one order and the seed meal.
  const reconciliations = () => world.db.inspect('food-ordering').query(`
    SELECT operation FROM idempotency WHERE tenant_id='headrun' AND campus_id='headrun-pilot'
      AND role_id='food-ordering' AND resource_id=$1 AND operation='reconcileFoodOrder'`, [outlet]);
  expect((await reconciliations()).rowCount).toBe(1);
  await world.scenario('pos', orderId, 'READY');
  await refreshUnchanged(employee, rejected);
  await expect(panel.getByText('Rejected', { exact: true }).first()).toBeVisible();
  await expect(button(employee, 'Show pickup code')).toHaveCount(0);
  await expect(button(employee, 'Choose payment and benefits')).toHaveCount(0);
  // Check the replay reached the worker, instead of merely observing a stale UI.
  expect((await reconciliations()).rowCount).toBe(2);
  expect(await receipt(world, orderId)).toEqual({ ...submitted, status: 'REJECTED', acknowledged: true });
  expect(await funding(world, orderId, intent.obligationId)).toEqual(reversal);
  const payouts = await act(partner, 'getPartnerPayouts', outlet, 'Payouts');
  expect(payouts.items.some(item => item.obligationId === intent.obligationId)).toBe(false);
  await checkCapture(world, intent.obligationId, attempt);
});

test('PRD-13 · An unresolved final lookup stops retries and shows the review to Customer, Partner and Finance @phone', async ({ world }) => {
  const { page: employee } = await world.login('customer');
  const { order, panel, pay, intent } = await orderWrap(employee);
  const { orderId } = order;
  await world.scenario('pos', orderId, 'UNRESOLVED');
  const attempt = await pay();
  await expect(panel.getByText('Payment confirmed', { exact: true })).toBeVisible();
  const review = await act(employee, 'getFoodOrder', orderId, 'Back to order');
  expect(review).toMatchObject({ orderId, status: 'POS_PENDING', reviewOpen: true });
  await expect(panel.getByText('Under review', { exact: true }).first()).toBeVisible();
  await expect(button(employee, 'Show pickup code')).toHaveCount(0);
  await expect(button(employee, 'Choose payment and benefits')).toHaveCount(0);
  const { page: partner } = await world.login('partner', { device: 'phone' });
  await click(partner, 'Orders');
  await partner.getByLabel('Show orders').selectOption('review');
  const row = orderRow(partner, orderId);
  await expect(row.getByText('Under review', { exact: true })).toBeVisible();
  await expect(row.getByRole('button')).toHaveCount(0);
  await refreshUnchanged(employee, review);
  expect(await receipt(world, orderId)).toEqual({ ...submitted, review_open: true, attempts: 2, lookup_for_attempt: 1 });
  expect(await funding(world, orderId, intent.obligationId)).toEqual(pending);
  const admin = await world.admin();
  await admin.getByRole('combobox', { name: 'Workspace', exact: true }).selectOption({ label: 'Daily reconciliation' });
  const exception = admin.getByRole('listitem').filter({ hasText: intent.obligationId });
  await expect(exception).toHaveCount(1);
  await expect(exception.getByText('Open', { exact: true })).toBeVisible();
  const trace = await act(admin, 'getFinanceTrace', intent.obligationId,
    () => exception.getByRole('button', { name: 'Trace payment' }).click());
  expect(trace.obligation).toMatchObject({ sourceId: orderId, status: 'CONFIRMED',
    latestAttempt: { attemptId: attempt, amountPaise: 14000, status: 'CAPTURED' } });
  expect(trace.entries.length).toBeGreaterThan(0);
  expect(trace.nextCursor).toBeUndefined();
  const ledger = await world.db.inspect('payments-and-finance').query(`
    SELECT journal_id AS "journalId", leg_no AS "legNo", reference_id AS "referenceId",
      debit_account AS "debitAccount", credit_account AS "creditAccount", amount_paise::int AS "amountPaise"
    FROM finance_entries WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND obligation_id=$1`,
  [intent.obligationId]);
  expect(trace.entries).toHaveLength(ledger.rows.length);
  for (const leg of ledger.rows) {
    expect(trace.entries).toContainEqual(expect.objectContaining(leg));
    await expect(exception.getByText(leg.journalId + ' · Entry ' + leg.legNo + ' ·')).toBeVisible();
  }
  await expect(exception.getByText('Food · ' + orderId + ' · Confirmed', { exact: true })).toBeVisible();
  await expect(exception.getByText(new RegExp(attempt + '.*Captured'))).toBeVisible();
  await checkCapture(world, intent.obligationId, attempt);
});
