import { operations, type OperationName, type Output } from '@rmz/contracts';
import type { Page } from 'playwright/test';
import { expect } from '../world.ts';

export const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
export const click = (page: Page, name: string) => button(page, name).click();
export const select = (page: Page, name: string) => page.getByRole('radio', { name, exact: true }).click();

export async function observe<K extends OperationName>(page: Page, key: K, trigger: () => Promise<unknown>, id = '') {
  const op = operations[key];
  const path = op.path.replace('{id}', id);
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === op.method && new URL(r.url()).pathname.endsWith(path)),
    trigger(),
  ]);
  expect(response.status(), key).toBe(200);
  return op.output.parse(await response.json()) as Output<K>;
}

export async function meal(page: Page, first: boolean | 'browse' = true) {
  if (first === true) await click(page, 'Food');
  else if (first === false) {
    await click(page, 'Back to order');
    await click(page, 'All orders and outlets');
  }
  await click(page, 'View menu for Courtyard Café');
  await click(page, 'Add one Garden thali');
  await click(page, 'Review order · ₹200');
  const order = await observe(page, 'placeFoodOrder', () => click(page, 'Simulate order · ₹200'));
  expect(order.status).toBe('AWAITING_FUNDING');
  const benefits = await observe(page, 'getPaymentBenefits', () => click(page, 'Choose payment and benefits'));
  return { order, benefits };
}

export async function pay(page: Page, id: string, method: string, rupees: number) {
  await select(page, method);
  return observe(page, 'startPaymentAttempt', () => click(page, 'Simulate payment · ₹' + rupees), id);
}

export async function issue(tenant: Page, label: string) {
  await tenant.getByRole('combobox', { name: 'Team member', exact: true }).selectOption({ label: 'Pilot employee' });
  await tenant.getByRole('combobox', { name: 'Benefit', exact: true }).selectOption({ label });
  const receipt = await observe(tenant, 'issueVoucher', () => click(tenant, 'Issue voucher'));
  expect(receipt.beneficiaryId).toBe('pilot-employee');
  await expect(tenant.getByText(label + ' confirmed for Pilot employee.', { exact: false })).toBeVisible();
  await click(tenant, 'Choose another benefit');
  return receipt;
}

export async function rewards(page: Page) {
  await page.getByRole('tab', { name: 'Me', exact: true }).click();
  await click(page, 'Benefits & rewards');
  await expect(page.getByText('Points activity', { exact: true })).toBeVisible();
}

export function financeHome(page: Page) {
  return observe(page, 'getDailyReconciliation', () =>
    page.getByRole('combobox', { name: 'Workspace', exact: true }).selectOption({ label: 'Daily reconciliation' }));
}
