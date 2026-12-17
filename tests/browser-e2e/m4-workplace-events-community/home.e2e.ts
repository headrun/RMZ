import { expect, test } from '../world.ts';
import { invite } from '../m4-guest-analytics-ui-audit/invitation.ts';
import { button, click, receipt, visible } from './actions.ts';

test.use({ members: true });

test('Today adapts to a visit and a pickup while keeping each employee’s actions private @phone', async ({ world }) => {
  const { page: peer } = await world.login('customer');
  const employee = await world.employee(await world.admin());
  const visit = /Guest 010, .*Courtyard café/;
  const today = employee.getByRole('tabpanel');
  const top = async (name: string | RegExp) => {
    const action = today.getByRole('button', { name, exact: true });
    await expect(action).toBeVisible();
    await expect(action).toBeEnabled();
    return action.evaluate(node => node.getBoundingClientRect().top);
  };
  await expect(button(employee, 'Food')).toBeVisible();
  await expect(button(employee, 'Track order')).toHaveCount(0);
  await invite(employee);
  await employee.reload();
  expect(await top('Food')).toBeLessThan(await top(visit));
  await click(employee, 'Food');
  await click(employee, 'View menu for Courtyard Café');
  await click(employee, 'Add one Garden thali');
  await click(employee, 'Review order · ₹200');
  const order = await receipt(employee, 'customer', 'placeFoodOrder', 'Simulate order · ₹200');
  expect(order.status).toBe('AWAITING_FUNDING');
  await expect(button(employee, 'Choose payment and benefits')).toBeVisible();
  await employee.reload();
  await visible(employee, 'Café pickup · ₹200');
  await visible(employee, 'Awaiting funding');
  for (const action of ['Show pass', 'Send test SOS']) await expect(button(employee, action)).toBeVisible();
  // The current pickup moves ahead of Up next. The shortcut row stays
  // accessible below the visit so the employee can still browse other meals.
  const visitTop = await top(visit);
  expect(await top('Track order')).toBeLessThan(visitTop);
  expect(await top('Food')).toBeGreaterThan(visitTop);
  const opened = await receipt(employee, 'customer', 'getFoodOrder', 'Track order', order.orderId);
  expect(opened.orderId).toBe(order.orderId);
  await peer.reload();
  await expect(button(peer, /Magnolia · Tower A, .*Confirmed/)).toBeVisible();
  await expect(button(peer, visit)).toHaveCount(0);
  await expect(button(peer, 'Track order')).toHaveCount(0);
  await expect(button(peer, 'Food')).toBeVisible();
});
