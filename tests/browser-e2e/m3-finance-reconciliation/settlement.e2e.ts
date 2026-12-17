import { expect, test } from '../world.ts';
import { button, click, financeHome, observe, pay } from './actions.ts';

test('Signed capture and settlement replays release the verified amount once and hold only the disputed ₹500 @desktop',
  async ({ world }) => {
    const { page } = await world.login('customer');
    const { page: outlet } = await world.login('partner');
    const admin = await world.admin();
    const baseline = await financeHome(admin);
    const sale = await world.finance('sameDayTerms', world.id) as { termsId: string };
    await click(page, 'Food');
    await click(page, 'View menu for Courtyard Café');
    for (let n = 0; n < 4; n++) await click(page, 'Add one Garden thali');
    await click(page, 'Review order · ₹800');
    const order = await observe(page, 'placeFoodOrder', () => click(page, 'Simulate order · ₹800'));
    await click(page, 'Choose payment and benefits');
    const bill = await observe(page, 'createPaymentIntent', () => click(page, 'Review payment'));
    expect(bill).toMatchObject({ sourceId: order.orderId, grossPaise: 80000, cashDuePaise: 80000 });
    const id = bill.obligationId;
    await world.scenario('payment', id, 'PENDING');
    const attempt = await pay(page, id, 'Credit or debit card', 800);
    await expect(page.getByText('Checking payment', { exact: true })).toBeVisible();
    await expect(button(page, 'Simulate payment · ₹800')).toHaveCount(0);
    const deliveries = ['DUPLICATE', 'QUEUED', 'DUPLICATE'];
    const captured = await world.finance('signedCapture', id) as { receiptId: string };
    expect(captured).toMatchObject({ deliveries, queued: 1, checkouts: 1,
      status: 'CONFIRMED', attemptId: attempt.attempt.attemptId });
    await click(page, 'Check status');
    await expect(page.getByText('Payment complete', { exact: true })).toBeVisible();
    await expect(page.getByText(captured.receiptId, { exact: true })).toBeVisible();
    await click(page, 'Back to order');
    await expect(page.getByText('Ready for pickup', { exact: true })).toBeVisible();

    const before = await observe(outlet, 'getPartnerPayouts', () => click(outlet, 'Payouts'), 'outlet-a');
    const rows = before.items.filter(item => item.obligationId === id);
    expect(rows).toEqual([expect.objectContaining({ payablePaise: 64000, heldPaise: 0, termsId: sale.termsId })]);
    const [{ payoutId }] = rows;
    await admin.getByLabel('Partner reference').fill('outlet-a');
    await click(admin, 'Open account');
    const account = admin.locator('.ops-stack').filter({ has: button(admin, 'Trace payout ' + payoutId) })
      .filter({ has: admin.getByLabel('Contested amount in paise') });
    await account.getByLabel('Contested amount in paise').fill('50000');
    await account.getByLabel('Dispute evidence').fill(String(await world.finance('payoutEvidence', payoutId)));
    const held = await observe(admin, 'openPayoutDispute', () => account.getByRole('button',
      { name: 'Open dispute', exact: true }).click(), payoutId);
    expect(held).toMatchObject({ payoutId, contestedPaise: 50000, status: 'HELD' });

    const verify = async () => (await observe(outlet, 'getPartnerPayouts',
      () => click(outlet, 'Refresh payouts'), 'outlet-a')).items.filter(item => item.obligationId === id);
    expect(await verify()).toEqual([expect.objectContaining({
      payoutId, payablePaise: 64000, heldPaise: 50000, instructedPaise: 0, settledPaise: 0,
    })]);
    const proof = await world.finance('signedSettlement', payoutId);
    expect(proof).toMatchObject({ callbacks: deliveries, queued: 2, amountPaise: 14000, transfers: 1,
      payout: { payoutId, heldPaise: 50000, instructedPaise: 14000, settledPaise: 14000 } });
    expect(await verify()).toEqual([expect.objectContaining({ payoutId, payablePaise: 64000,
      heldPaise: 50000, instructedPaise: 14000, settledPaise: 14000 })]);
    const partnerRow = outlet.locator('.partner-stack').filter({ hasText: payoutId });
    await expect(partnerRow.getByText(/₹500(?:\.00)?$/)).toBeVisible();
    await expect(partnerRow.getByText(/₹140(?:\.00)?$/)).toHaveCount(2);
    const current = await observe(admin, 'getDailyReconciliation', () => click(admin, 'Refresh finance records'));
    expect(current).toMatchObject({ collectedPaise: baseline.collectedPaise + 80000, heldPaise: 50000,
      retainedPaise: baseline.retainedPaise + 16000, payoutPaise: baseline.payoutPaise + 14000 });
    await expect(admin.getByText('Finance records refreshed for ' + current.businessDay + '.', { exact: true })).toBeVisible();
    await expect(admin.getByText(/Current · Report and ledger figures agree\./)).toBeVisible();
    const trace = await observe(admin, 'getFinanceTrace', () => click(admin, 'Trace payout ' + payoutId), id);
    expect(trace.obligation.receiptId).toBe(captured.receiptId);
    const entries = trace.entries.map(row => [row.debitAccount, row.creditAccount, row.amountPaise]);
    expect(entries).toHaveLength(4);
    expect(entries).toEqual(expect.arrayContaining([['gateway', 'clearing', 80000],
      ['clearing', 'partner-payable', 64000], ['clearing', 'retained', 16000], ['partner-payable', 'bank', 14000]]));
    await expect(admin.getByText('Ledger entries for ' + id, { exact: true })).toBeVisible();
    const db = world.db.inspect('payments-and-finance');
    expect((await db.query(`SELECT event_type FROM outbox_events WHERE tenant_id='headrun'
      AND campus_id='headrun-pilot' AND envelope->>'subject'=$1 ORDER BY event_type`, [id])).rows)
      .toEqual([{ event_type: 'funding.confirmed' }, { event_type: 'payment.captured' }]);
    expect((await db.query(`SELECT status, amount_paise::int amount FROM payout_transfers
      WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND payout_id=$1`, [payoutId])).rows)
      .toEqual([{ status: 'SETTLED', amount: 14000 }]);
  });
