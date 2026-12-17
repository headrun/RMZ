import { operations, type OperationName, type Output } from '@rmz/contracts';
import type { Page } from 'playwright/test';
import { expect, type Slug } from '../world.ts';

export const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true });
export const click = (page: Page, name: string | RegExp) => button(page, name).click();
export const visible = (page: Page, text: string | RegExp) => expect(page.getByText(text, { exact: true })).toBeVisible();
export const select = (page: Page, name: string) => page.getByRole('combobox', { name, exact: true });
export const field = (page: Page, label: string) => page.getByLabel(label, { exact: true });

export async function campus(page: Page, category: string, item: RegExp) {
  await page.getByRole('tab', { name: 'Campus', exact: true }).click();
  await click(page, category);
  await click(page, item);
}

// Only observe requests from a real user gesture. Match the app, verb and
// resource before using the public contract to validate a successful response.
export async function receipt<K extends OperationName>(
  page: Page, slug: Slug, operation: K, gesture: string | (() => Promise<unknown>), id = '',
): Promise<Output<K>> {
  const spec = operations[operation];
  const path = '/_pilot/' + slug + spec.path.replace(/\{\w+\}/, encodeURIComponent(id));
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === spec.method && new URL(r.url()).pathname === path),
    typeof gesture === 'string' ? click(page, gesture) : gesture(),
  ]);
  expect(response.status(), operation).toBe(200);
  return spec.output.parse(await response.json()) as Output<K>;
}

export async function pay(page: Page, type: 'BOOKING' | 'EVENT', id: string, cash: number, saving = 0) {
  await click(page, type === 'BOOKING' ? 'Choose payment and benefits' : 'Choose payment method');
  if (saving) await page.getByRole('radio', { name: /^20% off ·/ }).click();
  const intent = await receipt(page, 'customer', 'createPaymentIntent', 'Review payment');
  expect(intent).toMatchObject({
    sourceType: type, sourceId: id, grossPaise: cash + saving, cashDuePaise: cash, discountPaise: saving, benefitPaise: 0,
  });
  await page.getByRole('radio', { name: 'Credit or debit card' }).click();
  const payment = await receipt(page, 'customer', 'startPaymentAttempt', 'Simulate payment · ₹' + cash / 100, intent.obligationId);
  expect(payment).toMatchObject({ obligationId: intent.obligationId, attempt: { method: 'CARD' } });
  await expect(page.getByRole('dialog').getByText('Payment complete', { exact: true })).toBeVisible();
  await click(page, type === 'BOOKING' ? 'Back to booking' : 'Back to registration');
  return intent.obligationId;
}

// The portal accepts local wall-clock values in IST regardless of the host timezone.
export const ist = (deltaMinutes: number) =>
  new Date(Date.now() + (330 + deltaMinutes) * 60_000).toISOString().slice(0, 16);
