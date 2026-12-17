import { operations, type OperationName, type Output } from '@rmz/contracts';
import type { Page } from 'playwright/test';
import { expect } from '../world.ts';

export function button(page: Page, name: string) {
  return page.getByRole('button', { name, exact: true });
}

export function response(page: Page, op: OperationName) {
  const { method, path } = operations[op];
  const target = new RegExp('^/_pilot/[^/]+' + path.replace(/\{\w+\}/g, '[^/]+') + '$');
  return page.waitForResponse(r => r.request().method() === method && target.test(new URL(r.url()).pathname));
}

export async function perform<K extends OperationName>(page: Page, op: K, action: string | (() => Promise<void>)) {
  const [r] = await Promise.all([response(page, op), typeof action === 'string' ? button(page, action).click() : action()]);
  expect(r.status(), op).toBe(200);
  return operations[op].output.parse(await r.json()) as Output<K>;
}

export async function scan(page: Page, qr: Buffer, name = 'Scan campus pass') {
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), button(page, name).click()]);
  await picker.setFiles({ name: 'scan.png', mimeType: 'image/png', buffer: qr });
}

export async function employeeQr(page: Page) {
  const symbol = page.getByTestId('campus-pass-qr');
  await expect(symbol.locator('path').first()).toBeVisible();
  return symbol.screenshot();
}
