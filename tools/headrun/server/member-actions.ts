import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { operations } from '@rmz/contracts';
import { request, type Locator, type Page } from 'playwright';
import { parseContext } from '../client/context.ts';
import type { Fixture } from './members-fixture.ts';

// Playwright's default fill diagnostics can include the input value.
export async function fillSecret(field: Locator, value: string) {
  await field.fill(value).catch(() => { throw new Error('Cannot fill the private sign-in field'); });
}

export function authenticator(key: Buffer) {
  let last = -1;
  return async (field: Locator) => {
    await field.waitFor();
    // All evaluator portals use one authenticator. A used time step cannot
    // authorise another sign-in or a step-up request.
    const now = Date.now();
    if (last === Math.floor(now / 30_000) || now % 30_000 > 25_000) await pause(30_100 - now % 30_000);
    last = Math.floor(Date.now() / 30_000);
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(last));
    const digest = createHmac('sha256', key).update(counter).digest();
    const otp = (digest.readUInt32BE(digest[31] & 15) & 0x7fffffff) % 100_000_000;
    await fillSecret(field, String(otp).padStart(8, '0'));
  };
}

async function approve(admin: Page, caseId: string) {
  await admin.bringToFront();
  await admin.getByRole('button', { name: 'Refresh reviews', exact: true }).click();
  const pending = admin.getByRole('group', { name: 'Case ' + caseId, exact: true });
  await pending.getByText('Unlisted employee · Pending', { exact: true }).waitFor();
  const { method, path, output } = operations.decideVerification;
  const decision = '/_pilot/admin' + path.replace('{id}', caseId);
  const [response] = await Promise.all([
    admin.waitForResponse(r => r.request().method() === method && new URL(r.url()).pathname === decision),
    pending.getByRole('button', { name: 'Approve ' + caseId, exact: true }).click(),
  ]);
  assert.equal(response.status(), 200, 'Site approval');
  const receipt = output.safeParse(await response.json());
  assert(receipt.success && receipt.data.caseId === caseId && receipt.data.state === 'APPROVED');
  await admin.getByText(caseId + ' · Approved. Level 1 employee access created.').waitFor();
  await pending.waitFor({ state: 'hidden' });
}

export async function register(admin: Page, email: string, { origin, open, requestCode }: Pick<Fixture, 'origin' | 'open' | 'requestCode'>) {
  const page = await open('customer');
  const contextUrl = origin + '/_pilot/customer/context';
  const verifyUrl = origin + '/_auth/customer/verify';
  const original = await requestCode(page, 'customer', email);
  // Keep a copy of the original, still valid challenge cookie in memory to
  // prove server-side consumption, independent of the browser clearing it.
  const replay = await request.newContext({ storageState: await page.context().storageState() });
  try {
    await fillSecret(page.getByLabel('Email code'), original);
    const [verified] = await Promise.all([
      page.waitForResponse(verifyUrl),
      page.getByRole('button', { name: 'Verify and register', exact: true }).click(),
    ]);
    assert.equal(verified.status(), 200);
    const { state, caseId } = await verified.json();
    assert(state === 'REVIEW' && typeof caseId === 'string' && /^[a-f0-9-]{36}$/.test(caseId));
    await page.getByRole('heading', { name: 'Waiting for approval' }).waitFor();
    await page.getByText(caseId, { exact: true }).waitFor();
    assert.equal((await page.request.get(contextUrl)).status(), 401, 'Review must not open Customer');
    await approve(admin, caseId);
    assert.equal((await page.request.get(contextUrl)).status(), 401, 'Approval alone must not sign in');
    const denied = await replay.post(verifyUrl, {
      headers: { origin }, data: { code: original }, maxRedirects: 0,
    }).catch(() => { throw new Error('Could not check the consumed challenge'); });
    assert.equal(denied.status(), 401, 'Consumed registration proof after approval');
  } finally {
    await replay.dispose();
  }

  await page.bringToFront();
  await page.getByRole('button', { name: 'Go to sign in', exact: true }).click();
  assert(await page.getByRole('radio', { name: 'Sign in', exact: true }).isChecked());
  const fresh = await requestCode(page, 'customer', email);
  await fillSecret(page.getByLabel('Email code'), fresh);
  const [verified, loaded] = await Promise.all([
    page.waitForResponse(verifyUrl), page.waitForResponse(contextUrl),
    page.getByRole('button', { name: 'Verify and sign in', exact: true }).click(),
  ]);
  assert.equal(verified.status(), 200, 'Employee sign-in');
  assert.equal(loaded.status(), 200);
  assert(parseContext('customer', await loaded.json()).member, 'Missing approved employee profile');
  await page.getByRole('button', { name: 'Send test SOS', exact: true }).waitFor();
  return page;
}
