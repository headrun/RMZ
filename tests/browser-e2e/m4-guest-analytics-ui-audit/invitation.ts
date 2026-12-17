import assert from 'node:assert/strict';
import { operations, type OperationName, type Output } from '@rmz/contracts';
import type { Page } from 'playwright/test';
import { parseGuestResult } from '../../../tools/headrun/visits/guest-client.ts';
import { expect, type MultiActorWorld } from '../world.ts';

export const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true });
export const click = (page: Page, name: string | RegExp) => button(page, name).click();

export async function perform<K extends OperationName>(page: Page, operation: K, action: () => Promise<unknown>): Promise<Output<K>> {
  const contract = operations[operation];
  const path = new RegExp('^/_pilot/[^/]+' + contract.path.replace(/\{\w+\}/g, '[^/]+') + '$');
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === contract.method && path.test(new URL(r.url()).pathname)),
    action(),
  ]);
  expect(response.status(), operation).toBe(200);
  const result = contract.output.safeParse(await response.json());
  assert(result.success, operation + ' response does not match its contract');
  return result.data as Output<K>;
}

export async function invite(host: Page, guests = ['010']) {
  await host.getByRole('tab', { name: 'Campus', exact: true }).click();
  await click(host, 'Visitors & parcels');
  await click(host, /^Visitors,/);
  await click(host, 'Paste list');
  await host.getByLabel('Guest list', { exact: true }).fill(guests.map(id => 'guest-' + id + ',WhatsApp').join('\n'));
  await click(host, 'Use guest list');
  await click(host, 'Meeting place · 2 hours, Tower A lobby');
  await click(host, 'Choose meeting place · 2 hours, Courtyard café');
  await click(host, 'Review invitation');
  const visit = await perform(host, 'createVisit', () => click(host, 'Create invitation'));
  expect(visit.members).toHaveLength(guests.length);
  return visit;
}

export async function issueLink(host: Page, id = '010') {
  await click(host, 'Guest link for Guest ' + id);
  const [result] = await Promise.all([
    host.waitForResponse(r => r.url().endsWith('/_pilot/customer/guest-link') && r.request().method() === 'POST'),
    click(host, 'Create one-use link'),
  ]);
  expect(result.status()).toBe(200);
  const link = parseGuestResult(await result.json(), new URL(host.url()).origin);
  await expect(button(host, 'Copy guest link')).toBeVisible();
  await click(host, 'Hide guest link');
  return link.url;
}

export async function redeem(world: MultiActorWorld, link: string) {
  const guest = await world.open('visitor', 'phone', link);
  expect(new URL(guest.url()).hash.length).toBe(0);
  await expect(guest.getByRole('heading', { name: 'Your campus invitation' })).toBeVisible();
  expect(await guest.evaluate(() => localStorage.length + sessionStorage.length)).toBe(0);
  const itinerary = await perform(guest, 'getVisitorItinerary', () => click(guest, 'Open my visit'));
  await expect(guest.getByText(/Waiting for reception check-in/)).toBeVisible();
  return { guest, itinerary };
}

export async function scan(guest: Page, reader: Page, name: string) {
  await click(guest, 'Campus pass');
  const buffer = await guest.getByRole('img', { name: 'Visitor QR for the Headrun test reader' }).screenshot();
  try {
    const [picker] = await Promise.all([reader.waitForEvent('filechooser'), click(reader, name)]);
    await picker.setFiles({ name: 'pass.png', mimeType: 'image/png', buffer });
  } finally { buffer.fill(0); }
}
