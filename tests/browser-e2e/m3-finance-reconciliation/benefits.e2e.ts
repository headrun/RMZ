import { expect, test } from '../world.ts';
import { button, click, issue, meal, observe, pay, rewards, select } from './actions.ts';

test('Tenant vouchers reach the right employee resources and a stale meal redemption is refused @desktop', async ({ world }) => {
  const { page } = await world.login('customer');
  const tenant = await world.tenant();
  await tenant.getByRole('link', { name: 'Company settings' }).click();
  const mealPass = await issue(tenant, 'Free meal');
  const parking = await issue(tenant, 'Free parking');
  const amenity = await issue(tenant, 'Free amenity booking');
  expect([mealPass, parking, amenity].map(v => [v.useFor, v.resourceId])).toEqual([
    ['FOOD', 'outlet-a'], ['PARKING', 'parking-a'], ['BOOKING', 'tower-a'],
  ]);
  expect(mealPass.maxUses).toBe(1);
  await rewards(page);
  for (const grant of [mealPass, parking, amenity]) {
    await expect(page.getByText('Free use · ' + grant.voucherId.slice(-6), { exact: true })).toBeVisible();
  }

  // Two already open employee checkouts make the second submission race a
  // genuinely stale offer. Both use the signed-in employee's own browser.
  const other = await page.context().newPage();
  await other.goto(world.url('customer'));
  await click(page, 'Browse food');
  const first = await meal(page, 'browse');
  const second = await meal(other);
  expect(first.order.orderId).not.toBe(second.order.orderId);
  for (const { benefits } of [first, second]) {
    expect(benefits.vouchers.some(v => v.voucherId === mealPass.voucherId && v.remainingUses === 1)).toBe(true);
    expect(benefits.vouchers.every(v => v.useFor === 'FOOD' && v.resourceId === 'outlet-a')).toBe(true);
  }
  const label = 'Free use · 1 left · ' + mealPass.voucherId.slice(-6);
  await select(page, label);
  await select(other, label);
  const intent = await observe(page, 'createPaymentIntent', () => click(page, 'Confirm free checkout'));
  expect(intent).toMatchObject({ sourceId: first.order.orderId, cashDuePaise: 0, benefitPaise: 20000, discountPaise: 0 });
  expect(intent.latestAttempt).toBeUndefined();
  await expect(page.getByText('Payment complete', { exact: true })).toBeVisible();
  world.expectHTTP(other, 409, /\/customer\/api\/v1\/payment-intents$/);
  await click(other, 'Confirm free checkout');
  await expect(other.getByText('This action is no longer available. Check the current status.')).toBeVisible();
  await click(other, 'Check status');
  await expect(button(other, 'Review payment')).toBeVisible();
  await expect(other.getByRole('radio', { name: label })).toHaveCount(0);
  const db = world.db.inspect('payments-and-finance');
  expect((await db.query(`SELECT obligation_id, status FROM benefit_redemptions
    WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND voucher_id=$1`, [mealPass.voucherId])).rows)
    .toEqual([{ obligation_id: intent.obligationId, status: 'CONSUMED' }]);
  expect((await db.query(`SELECT attempt_id FROM payment_attempts
    WHERE tenant_id='headrun' AND campus_id='headrun-pilot'`)).rows).toEqual([]);
});

test('Discount survives a meal-card decline and one card retry funds a single outlet payable @phone', async ({ world }) => {
  const { page } = await world.login('customer');
  const tenant = await world.tenant();
  await tenant.getByRole('link', { name: 'Company settings' }).click();
  const voucher = await issue(tenant, '20% off food');
  const { order } = await meal(page);
  await select(page, '20% off · 5 left · ' + voucher.voucherId.slice(-6));
  const bill = await observe(page, 'createPaymentIntent', () => click(page, 'Review payment'));
  expect(bill).toMatchObject({ sourceId: order.orderId, grossPaise: 20000, discountPaise: 4000, cashDuePaise: 16000 });
  const id = bill.obligationId;
  const declined = await pay(page, id, 'Meal card', 160);
  await expect(page.getByText('Meal card declined', { exact: true })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Meal card', exact: true })).toHaveCount(0);
  await expect(page.getByText(/Use a different method for the same payment/)).toBeVisible();
  const retry = await pay(page, id, 'Credit or debit card', 160);
  expect(retry.attempt.attemptId).not.toBe(declined.attempt.attemptId);
  expect(retry.obligationId).toBe(declined.obligationId);
  await expect(page.getByText('Payment complete', { exact: true })).toBeVisible();
  await click(page, 'Check status');
  await expect(page.getByText('Payment receipt', { exact: true })).toBeVisible();
  const { page: owner } = await world.login('partner', { device: 'phone' });
  const payouts = await observe(owner, 'getPartnerPayouts', () => click(owner, 'Payouts'), 'outlet-a');
  expect(payouts.items.filter(p => p.obligationId === id))
    .toEqual([expect.objectContaining({ obligationId: id, payablePaise: 12800 })]);
  await expect(owner.getByText(/₹128(?:\.00)?$/, { exact: true })).toBeVisible();
  const db = world.db.inspect('payments-and-finance');
  expect((await db.query(`SELECT method, status, amount_paise::int amount FROM payment_attempts
    WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND obligation_id=$1 ORDER BY method`, [id])).rows)
    .toEqual([{ method: 'CARD', status: 'CAPTURED', amount: 16000 },
      { method: 'MEAL_CARD', status: 'DECLINED', amount: 16000 }]);
  expect((await db.query(`SELECT allocated_uses::int AS uses FROM finance_vouchers
    WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND voucher_id=$1`, [voucher.voucherId])).rows)
    .toEqual([{ uses: 1 }]);
});
