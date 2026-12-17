import type { Page } from 'playwright/test';
import { expect, fillSecret, test, type MultiActorWorld, type Slug } from '../world.ts';
import { button, click, perform } from './invitation.ts';
import { apps } from './screens.ts';
import { layout } from './layout.ts';

async function entry(world: MultiActorWorld, page: Page, app: Slug) {
  if (app === 'customer') await page.getByRole('radio', { name: 'Sign in', exact: true }).check();
  const email = page.getByLabel('Work email');
  const alert = page.getByRole('alert');
  const send = button(page, 'Send sign-in code');
  await expect(email).toHaveValue('');
  await send.click();
  await expect(alert).toHaveText('Enter a valid work email address.');
  await expect(email).toBeFocused();
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await layout(world, page, app, 'invalid');
  await email.fill('no-assignment-' + app + '@example.invalid');
  await expect(alert).toBeEmpty();
  await page.context().setOffline(true);
  try {
    await send.click();
    await expect(alert).toHaveText('You’re offline. Reconnect and try again.');
    await expect(send).toBeEnabled();
    await layout(world, page, app, 'offline');
  } finally { await page.context().setOffline(false); }

  // Observe the actual live status, including for quick local replies. No
  // response interception, injected delay or artificial loading transition.
  const busy = page.evaluate(() => new Promise<boolean>(resolve => {
    const status = document.getElementById('status')!;
    const watcher = new MutationObserver(() => {
      if (status.textContent === 'Requesting your code…') {
        const submit = document.querySelector('#request button[type="submit"]')!;
        const visible = status.checkVisibility({ checkVisibilityCSS: true });
        watcher.disconnect();
        clearTimeout(deadline);
        resolve(visible && submit.matches(':disabled'));
      }
    });
    const deadline = setTimeout(() => { watcher.disconnect(); resolve(false); }, 10_000);
    watcher.observe(status, { childList: true, subtree: true, characterData: true });
  }));
  const [loaded, sent] = await Promise.all([
    busy, page.waitForResponse(r => r.url().endsWith('/_auth/' + app + '/request')), send.click(),
  ]);
  expect(loaded, app + ' disabled during request').toBe(true);
  expect(sent.status()).toBe(202);
  const code = page.getByLabel('Email code');
  await expect(code).toBeFocused();
  await expect(alert).toBeEmpty();
  await fillSecret(code, '000000');
  await layout(world, page, app, 'verify');

  // Unassigned synthetic addresses receive no code. A rejected sign-in
  // must clear even the dummy factors, without revealing account membership.
  if (app === 'admin' || app === 'tenant') {
    await fillSecret(page.getByLabel('Portal password'), 'invalid-synthetic-factor');
    await fillSecret(page.getByLabel('Authenticator code'), '00000000');
  }
  const path = '/_auth/' + app + '/verify';
  world.expectHTTP(page, 401, new RegExp('^' + path + '$'));
  const [rejected] = await Promise.all([page.waitForResponse(r => r.url().endsWith(path)), click(page, 'Verify and sign in')]);
  expect(rejected.status()).toBe(401);
  await expect(alert).toContainText(/incorrect or expired|Check your password and both codes/);
  await expect(code).toBeFocused();
  await expect(code).toHaveValue('');
  if (app === 'admin' || app === 'tenant') {
    await expect(page.getByLabel('Portal password')).toHaveValue('');
    await expect(page.getByLabel('Authenticator code')).toHaveValue('');
  }
  await layout(world, page, app, 'rejected');
  await click(page, 'Go back');
  await expect(email).toBeFocused();
  await expect(alert).toBeEmpty();
  if (app !== 'customer') {
    await page.getByRole('link', { name: 'Register first' }).click();
    await expect(page.getByRole('heading', { name: 'Welcome to campus' })).toBeVisible();
  }
}

test('All ten entry points handle validation, offline retry, loading and refused sign-in at four widths @phone', async ({ world }) => {
  // The same real browser server also registers a customer and dispatches
  // a scoped call. The unassigned profiles below cannot see either workspace.
  const { page: caller } = await world.login('customer');
  const { page: guard } = await world.login('security');
  const opened = await perform(caller, 'createIncident', () => click(caller, 'Send test SOS'));
  await expect(guard.getByText('Incident ' + opened.incidentId, { exact: true })).toBeVisible();
  await perform(guard, 'acceptIncident', () => click(guard, 'Accept SOS'));
  await expect(caller.getByRole('dialog').getByText('Acknowledged', { exact: true })).toBeVisible();
  for (const app of apps) {
    const page = await world.open(app, 'phone');
    await test.step(app, () => entry(world, page, app));
    await expect(page.getByText(opened.incidentId, { exact: false })).toHaveCount(0);
    await page.close();
  }
});
