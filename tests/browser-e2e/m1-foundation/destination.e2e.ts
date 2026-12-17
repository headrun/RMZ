import { operations, type Authority } from '@rmz/contracts';
import type { Page } from 'playwright/test';
import { orderRow, orderWrap } from '../m3-commerce-delivery/actions.ts';
import { expect, test } from '../world.ts';
import { button, click, submit } from './actors.ts';

test.use({ analytics: true });

// An outlet and runner share the same outlet ID, but never the same rights
// to a desk location. Reuse the actor's actual cookies and assigned grant.
async function location(page: Page, portal: 'partner' | 'delivery-runner', actor: Authority, id: string,
  status: 200 | 401 | 403) {
  const op = operations.getDeliveryDestination;
  const url = new URL('/_pilot/' + portal + op.path.replace('{id}', id), page.url()).href;
  const result = await page.request.get(url, { headers: {
    'x-tenant-id': actor.tenant, 'x-campus-id': actor.campus,
    'x-rmz-session-id': actor.sessionId, 'x-rmz-grant-id': actor.grantId,
  }, maxRedirects: 0 });
  expect(result.status()).toBe(status);
  if (status === 200) expect(op.output.parse(await result.json())).toMatchObject({
    id, outletId: 'outlet-a', tower: 'Tower A', floor: '2', desk: 'Desk A',
  });
  else expect(await result.text()).not.toMatch(/Tower A|Desk A|Floor 2/);
}

test('PRD-04/14/42 · A desk destination belongs only to a runner with a current claim @phone', async ({ world }) => {
  const { page: employee } = await world.login('customer');
  const { panel, order, pay } = await orderWrap(employee, true);
  await pay();
  await expect(panel.getByText('Payment complete', { exact: true })).toBeVisible();
  const job = await submit(employee, 'Back to order', 'getDeliveryProgress', order.orderId);
  expect(job.state).toBe('AVAILABLE');
  const { page: partner, ctx: business } = await world.login('partner', { device: 'phone' });
  const outlet = business.authorities.find(a => a.role === 'outlet')!;
  await click(partner, 'Orders');
  const partnerOrder = orderRow(partner, order.orderId);
  await expect(partnerOrder.getByText(/Delivery · Available/)).toBeVisible();
  await expect(partnerOrder).not.toContainText('Desk A');
  expect(outlet.permissions).not.toContain(operations.getDeliveryDestination.permission);
  const { page: runner, ctx: shift } = await world.login('delivery-runner');
  const courier = shift.authorities.find(a => a.role === 'runner' && a.shiftId === 'shift-runner')!;
  expect(courier.resource).toBe(outlet.resource);
  expect(courier.sessionId).not.toBe(outlet.sessionId);
  await expect(button(runner, 'Claim delivery')).toBeVisible();
  const card = runner.getByText('Delivery ' + job.id, { exact: true });
  if (!await card.isVisible()) await click(runner, 'Next available job');
  await expect(card).toBeVisible();
  await expect(runner.locator('body')).not.toContainText('Desk A');
  await location(runner, 'delivery-runner', courier, job.id, 403);
  const claimed = await submit(runner, 'Claim delivery', 'claimDelivery', job.id);
  expect(claimed.state).toBe('ASSIGNED');
  await expect(runner.getByText('Desk A', { exact: true })).toBeVisible();
  await location(runner, 'delivery-runner', courier, job.id, 200);
  await location(partner, 'partner', outlet, job.id, 403);
  await expect(partnerOrder.getByText(/Delivery · Assigned/)).toBeVisible();
  await expect(partnerOrder).not.toContainText('Desk A');
  const released = await submit(runner, 'Release job', 'releaseDelivery', job.id);
  expect(released.state).toBe('AVAILABLE');
  await expect(runner.locator('body')).not.toContainText('Desk A');
  await location(runner, 'delivery-runner', courier, job.id, 403);
  await expect(partnerOrder.getByText(/Delivery · Available/)).toBeVisible();
  await expect(panel.getByText('Waiting for a runner')).toBeVisible();
  await click(runner, 'Hand over shift');
  await expect(runner.getByLabel('Work email')).toBeVisible();
  await location(runner, 'delivery-runner', courier, job.id, 401);
  await expect(button(runner, 'Claim delivery')).toHaveCount(0);
  await world.verifyActions(['delivery-runner', 'claimDelivery'], ['customer', 'placeFoodOrder']);
});
