import { expect, fillSecret, test } from '../world.ts';
import { act, button, click, orderRow, orderWrap, outlet } from './actions.ts';

test.use({ analytics: true });

const ist = (minutes: number) => new Date(Date.now() + (330 + minutes) * 60_000).toISOString().slice(0, 16);

test('PRD-15 · Mobile outlet sees the sale, stock decrement, loyalty and payout for a prepaid employee pickup @phone', async ({ world }) => {
  const { page: employee } = await world.login('customer');
  const { page: partner } = await world.login('partner', { device: 'phone' });
  const stock = partner.getByRole('listitem').filter({ hasText: 'Paneer tikka wrap' });
  await expect(stock.getByText('500 available')).toBeVisible();
  const before = (await act(partner, 'getScopedReport', 'OUTLET_DAILY', 'Sales')).result;
  if (before.type !== 'OUTLET_DAILY') throw new Error('Wrong report scope');
  await click(partner, 'Orders');
  const { panel, order, intent, pay } = await orderWrap(employee);
  const row = orderRow(partner, order.orderId);
  await expect(row.getByText('Awaiting funding', { exact: true })).toBeVisible();
  await expect(row.getByRole('button')).toHaveCount(0);
  await pay();
  await expect(panel.getByText('Payment complete', { exact: true })).toBeVisible();
  await click(employee, 'Back to order');
  await expect(panel.getByText('Ready for pickup')).toBeVisible();
  await expect(row.getByText('Ready', { exact: true })).toBeVisible();
  await click(partner, 'Refresh stock');
  await expect(stock.getByText('499 available')).toBeVisible();
  await expect(stock.getByText('₹140', { exact: true })).toBeVisible();
  await click(employee, 'Show pickup code');
  const code = await panel.getByText(/^\d{6}$/).innerText();
  await click(partner, 'Verify pickup for ' + order.orderId);
  await fillSecret(partner.getByLabel('Pickup code for ' + order.orderId), code);
  await act(partner, 'redeemFoodPickup', order.orderId, 'Confirm pickup');
  await expect(row.getByText('Collected', { exact: true })).toBeVisible();
  await expect(panel.getByText('Collected', { exact: true }).first()).toBeVisible();
  const report = await act(partner, 'getScopedReport', 'OUTLET_DAILY', 'Sales');
  const total = before.salesPaise + 14000;
  expect(report).toMatchObject({ freshness: 'CURRENT', result: { type: 'OUTLET_DAILY', salesPaise: total,
    orders: before.orders + 1, refundsPaise: before.refundsPaise } });
  const sales = partner.getByRole('region', { name: 'Sales' });
  await expect(sales.getByText('₹' + (total / 100).toLocaleString('en-IN'), { exact: true })).toBeVisible();
  await expect(sales.getByText('Points redeemed', { exact: true })).toBeVisible();
  const payouts = await act(partner, 'getPartnerPayouts', outlet, 'Payouts');
  const due = payouts.items.filter(entry => entry.obligationId === intent.obligationId);
  expect(due).toEqual([expect.objectContaining({ payablePaise: 11200, heldPaise: 0, settledPaise: 0 })]);
  await expect(partner.getByText('80%', { exact: true })).toBeVisible();
  const payable = partner.getByRole('listitem').filter({ hasText: due[0].payoutId });
  await expect(payable.getByText('₹112', { exact: true })).toBeVisible();
  await expect(payable.getByText('Awaiting confirmation', { exact: true })).toBeVisible();
});

test('PRD-15–17 · Outlet previews, publishes and withdraws an offer while an employee browses retail and sponsored listings @phone', async ({ world }) => {
  const { page: employee } = await world.login('customer');
  const { page: partner } = await world.login('partner', { device: 'phone' });
  const title = 'Courtyard wrap special';
  const terms = 'One wrap per person while supplies last.';
  await click(partner, 'Offers');
  await partner.getByLabel('Offer title').fill(title);
  await partner.getByLabel('Offer terms').fill(terms);
  await partner.getByLabel('Starts').fill(ist(-5));
  await partner.getByLabel('Ends').fill(ist(60));
  await click(partner, 'Preview offer');
  await expect(partner.getByRole('heading', { name: title })).toBeVisible();
  await employee.getByRole('tab', { name: 'Campus', exact: true }).click();
  await click(employee, 'Food & shops');
  const listings = await act(employee, 'listRetailListings', '', () => click(employee, /^Shops & offers,/));
  expect(listings.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ title: 'Courtyard Café', openNow: true,
      content: expect.objectContaining({ format: 'RETAIL', outletId: outlet }) }),
    expect.objectContaining({ title: 'Courtyard roasting stall', openNow: true,
      content: expect.objectContaining({ format: 'POP_UP' }) }),
  ]));
  await expect(button(employee, 'Opening hours for Courtyard Café')).toBeVisible();
  await expect(button(employee, 'View offer · ' + title)).toHaveCount(0);
  await click(employee, 'Pop-ups');
  await expect(button(employee, 'Opening hours for Courtyard Café')).toHaveCount(0);
  await click(employee, 'Opening hours for Courtyard roasting stall');
  await expect(employee.getByText('Tower A · Ground floor', { exact: true })).toBeVisible();
  await expect(employee.getByText('Opening hours', { exact: true })).toBeVisible();
  await click(employee, 'Back to shops and offers');
  await click(employee, 'Offers');
  await click(employee, 'View offer · Sample roaster tasting');
  await expect(employee.getByText('One tasting per employee at the courtyard stall.')).toBeVisible();
  await click(employee, 'Back to shops and offers');

  const draft = await act(partner, 'createPublication', '', 'Schedule offer');
  await expect(partner.getByText('Offer is live.')).toBeVisible();
  const offers = await act(employee, 'listActiveOffers', '', 'Refresh');
  expect(offers.items.find(item => item.id === draft.id)).toMatchObject({ title,
    content: { kind: 'OFFER', sponsor: { kind: 'OUTLET', outletId: outlet }, terms } });
  await click(employee, 'View offer · ' + title);
  await expect(employee.getByText(terms)).toBeVisible();
  await click(employee, 'Back to shops and offers');
  await expect(button(employee, 'View offer · ' + title)).toBeVisible();
  const removed = await act(partner, 'withdrawPublication', draft.id, 'Withdraw offer');
  expect(removed.state).toBe('WITHDRAWN');
  await expect(partner.getByText('Offer withdrawn.')).toBeVisible();
  const remaining = await act(employee, 'listActiveOffers', '', 'Refresh');
  expect(remaining.items.some(item => item.id === draft.id)).toBe(false);
  await expect(button(employee, 'View offer · ' + title)).toHaveCount(0);
  await expect(button(employee, 'View offer · Sample roaster tasting')).toBeVisible();
  await click(employee, 'Back');
  await click(employee, 'Events & community');
  await click(employee, /^Community,/);
  await click(employee, 'Read more · Coffee tasting at the courtyard');
  await expect(employee.getByText('Paid placement', { exact: true })).toBeVisible();
  await expect(employee.getByText('A cup of hot coffee at the campus café', { exact: true })).toBeVisible();
  await world.verifyActions(['partner', 'createPublication']);
});
