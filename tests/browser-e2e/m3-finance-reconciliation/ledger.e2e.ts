import { expect, test } from '../world.ts';
import { button, click, financeHome, meal, observe, pay, select } from './actions.ts';

test('Meal-card purchase earns five points and POS rejection restores all five plus a single cash refund @phone', async ({ world }) => {
  const { page } = await world.login('customer');
  const first = await meal(page);
  expect(first.benefits.availablePoints).toBe(0);
  const purchase = await observe(page, 'createPaymentIntent', () => click(page, 'Review payment'));
  await world.scenario('payment', purchase.obligationId, 'CAPTURED');
  const paid = await pay(page, purchase.obligationId, 'Meal card', 200);
  expect(paid.attempt.method).toBe('MEAL_CARD');
  await expect(page.getByText('Payment complete', { exact: true })).toBeVisible();
  const second = await meal(page, false);
  expect(second.benefits.availablePoints).toBe(5);
  await select(page, 'Use 5 points');
  const redemption = await observe(page, 'createPaymentIntent', () => click(page, 'Review payment'));
  expect(redemption).toMatchObject({ sourceId: second.order.orderId, cashDuePaise: 19500, benefitPaise: 500 });
  await world.scenario('pos', second.order.orderId, 'REJECT');
  await pay(page, redemption.obligationId, 'Credit or debit card', 195);
  await expect(page.getByText('Reversed', { exact: true })).toBeVisible();
  await expect(page.getByText('₹195 refunded', { exact: true })).toBeVisible();
  await expect(page.getByText('The original request was rejected.')).toBeVisible();
  await click(page, 'Check status');
  await expect(page.getByText('Refund completed', { exact: true })).toBeVisible();
  await click(page, 'Back to order');
  await click(page, 'Payments and refunds');
  await click(page, 'Benefits & rewards');
  await expect(page.getByText('5 points', { exact: true })).toBeVisible();
  await expect(button(page, 'Payment · ' + purchase.obligationId.slice(-8))).toBeVisible();
  await expect(page.getByText('+5', { exact: true })).toBeVisible();

  const db = world.db.inspect('payments-and-finance');
  const refunds = await db.query(`SELECT refund_id, cash_paise::int cash, benefit_paise::int benefit,
    points_restored::int restored, points_reversed::int reversed, status FROM payment_refunds
    WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND obligation_id=$1`, [redemption.obligationId]);
  expect(refunds.rows).toEqual([expect.objectContaining({
    cash: 19500, benefit: 500, restored: 5, reversed: 0, status: 'REVERSED',
  })]);
  const refundId = String(refunds.rows[0].refund_id);
  const finance = await world.admin();
  const day = await financeHome(finance);
  expect(day).toMatchObject({ collectedPaise: 39500, refundedPaise: 19500 });
  await finance.getByLabel('Refund reference').fill(refundId);
  const proof = await observe(finance, 'getRefund', () => click(finance, 'Check refund'), refundId);
  expect(proof).toMatchObject({ reason: 'REJECTED', obligationId: redemption.obligationId,
    status: 'REVERSED', cashPaise: 19500, benefitPaise: 500, pointsRestored: 5 });
  await expect(finance.locator('dd').filter({ hasText: refundId + ' · Reversed' })).toBeVisible();
  expect((await db.query(`SELECT obligation_id, payable_paise::int amount FROM finance_payouts
    WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND obligation_id IN ($1,$2)`,
  [purchase.obligationId, redemption.obligationId])).rows)
    .toEqual([{ obligation_id: purchase.obligationId, amount: 16000 }]);

  // The rejected sale released its reservation. All five points must actually
  // be spendable on a later sale, which earns its own five-point award.
  await click(page, 'Browse food');
  await click(page, 'All orders and outlets');
  const third = await meal(page, 'browse');
  expect(third.benefits.availablePoints).toBe(5);
  await select(page, 'Use 5 points');
  const spend = await observe(page, 'createPaymentIntent', () => click(page, 'Review payment'));
  expect(spend).toMatchObject({ sourceId: third.order.orderId, cashDuePaise: 19500, benefitPaise: 500 });
  await pay(page, spend.obligationId, 'Credit or debit card', 195);
  await expect(page.getByText('Payment complete', { exact: true })).toBeVisible();
  await click(page, 'Back to order');
  await click(page, 'Payments and refunds');
  await click(page, 'Benefits & rewards');
  await expect(page.getByText('5 points', { exact: true })).toBeVisible();
  await expect(page.getByText('−5', { exact: true })).toBeVisible();
  await expect(page.getByText('+5', { exact: true })).toHaveCount(2);
  expect((await db.query(`SELECT obligation_id, points::int, status FROM benefit_redemptions
    WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND beneficiary_id='pilot-employee'
      AND obligation_id IN ($1,$2) ORDER BY status`, [redemption.obligationId, spend.obligationId])).rows)
    .toEqual([{ obligation_id: spend.obligationId, points: 5, status: 'CONSUMED' },
      { obligation_id: redemption.obligationId, points: 5, status: 'RELEASED' }]);
});

test('A bank difference blocks closure until matched and a documented unpaid ticket carries to the next IST day @desktop',
  async ({ world }) => {
    const { page: employee } = await world.login('customer');
    const admin = await world.admin();
    const unpaid = await world.finance('unpaid', world.id) as { caseId: string; day: string; evidenceId: string };
    const gap = await world.finance('difference', world.id) as string;
    const current = await financeHome(admin);
    await expect(button(admin, 'Close day')).toBeDisabled();
    await expect(admin.getByText('Closure is available after midnight IST.')).toBeVisible();
    await admin.getByLabel('Business day (IST)').fill(unpaid.day);
    const day = await observe(admin, 'getDailyReconciliation', () => click(admin, 'View day'));
    expect(day).toMatchObject({ businessDay: unpaid.day, status: 'BLOCKED', unexplainedCount: 1 });
    await expect(admin.getByText(gap + ' · Unexplained', { exact: true })).toBeVisible();
    await expect(admin.getByText(unpaid.caseId + ' · Unpaid', { exact: true })).toBeVisible();
    await expect(button(admin, 'Close day')).toBeDisabled();
    await admin.getByLabel('Evidence reference').fill(unpaid.evidenceId);
    await admin.getByLabel('Review owner').fill('pilot-finance');
    await admin.getByLabel('Finance review at (IST)').fill(new Date(Date.now() + 172800000).toISOString().slice(0, 16));
    const record = await observe(admin, 'documentFinanceException', () => click(admin, 'Document exception'), unpaid.caseId);
    expect(record).toMatchObject({ status: 'DOCUMENTED', amountPaise: 8500, obligationId: world.id,
      followUp: { evidenceId: unpaid.evidenceId, ownerId: 'pilot-finance', nextAction: 'FINANCE_REVIEW' } });
    await expect(admin.getByText('Documented', { exact: true })).toBeVisible();
    await expect(admin.getByText('Unexplained amounts block closure.', { exact: false })).toBeVisible();
    await expect(button(admin, 'Close day')).toBeDisabled();
    const db = world.db.inspect('payments-and-finance');
    const closed = () => db.query(`SELECT report_id FROM finance_days WHERE tenant_id='headrun'
      AND campus_id='headrun-pilot' AND business_day=$1 AND closed_at IS NOT NULL`, [unpaid.day]);
    expect((await closed()).rows).toEqual([]);
    await world.finance('match', gap);
    const cleared = await observe(admin, 'getDailyReconciliation', () => click(admin, 'Refresh finance records'));
    expect(cleared).toMatchObject({ status: 'OPEN', unexplainedCount: 0, carriedPaise: 8500 });
    await click(admin, 'Close day');
    const result = await observe(admin, 'closeReconciliationDay', () => click(admin, 'Confirm closure'));
    expect(result).toMatchObject({ status: 'CLOSED', businessDay: unpaid.day, carriedPaise: 8500 });
    await expect(admin.getByText('Day closed', { exact: true })).toBeVisible();
    expect((await closed()).rows).toEqual([{ report_id: unpaid.day }]);

    await admin.getByLabel('Business day (IST)').fill(current.businessDay);
    const today = await observe(admin, 'getDailyReconciliation', () => click(admin, 'View day'));
    expect(today.businessDay).toBe(current.businessDay);
    expect(today.carriedPaise).toBe(8500);
    await expect(admin.getByText(unpaid.caseId + ' · Unpaid', { exact: true })).toBeVisible();
    await expect(admin.getByText(unpaid.evidenceId, { exact: true })).toBeVisible();
    await employee.getByRole('tab', { name: 'Me', exact: true }).click();
    await click(employee, 'Payments & refunds');
    await expect(employee.getByText('Parking · ₹85', { exact: true })).toBeVisible();
    await expect(employee.getByText(new RegExp('Awaiting payment.*' + world.id.slice(-8)))).toBeVisible();
  });
