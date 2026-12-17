// Run pnpm employee:journeys against an already running Employee web preview.
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import { expect } from 'playwright/test';

import { checkHomeMotion } from './home-design';

const preview = process.env.RMZ_URL || 'http://127.0.0.1:8081';

async function employeeJourney(page: Page, reduceMotion: boolean) {
  const sheet = page.getByRole('dialog');
  const button = (name: string | RegExp) => page.getByRole('button', { name, exact: true });
  const action = (name: string | RegExp) => sheet.getByRole('button', { name, exact: true });
  const close = async (name = 'Close') => {
    await action(name).tap();
    await expect(sheet).toHaveCount(0);
  };
  const tab = (name: string) => page.getByRole('tab', { name, exact: true });
  const select = async (name: string) => {
    await tab(name).tap();
    await expect(tab(name)).toHaveAttribute('aria-selected', 'true');
  };

  // Install before navigation so the app's initial pickup deadline and timers share a clock.
  await page.clock.install({ time: new Date('2026-12-15T08:15:00+05:30') });
  const response = await page.goto(preview);
  assert.ok(response?.ok(), `Employee preview returned ${response?.status()}`);
  await expect(tab('Today')).toHaveAttribute('aria-selected', 'true');
  await expect(button('Notifications, 2 unread')).toBeVisible();
  await checkHomeMotion(page, reduceMotion);
  const preparing = button('Order #284, Flat white from Café Indigo, Preparing');
  await expect(preparing).toBeVisible();

  // PRD 5. One tap from Today. Compare the actual QR drawing across a rotation.
  await expect(button('Show campus pass')).toBeInViewport({ ratio: 1 });
  await button('Show campus pass').tap();
  await expect(sheet).toContainText('Priya Sharma');
  await expect(sheet).toContainText('Microsoft · Tower B');
  await expect(sheet).toContainText('RMZ Ecoworld · Bengaluru');
  await expect(sheet).toContainText('Demo only · No gate access');
  const code = sheet.getByTestId('campus-pass-qr');
  await expect(code).toHaveAccessibleName(/Demo QR code.*30 seconds.*No gate access/);
  await expect(code).toBeInViewport({ ratio: 1 });
  const path = code.locator('path');
  const first = await path.getAttribute('d');
  assert.ok(first);
  await page.clock.fastForward(30_000);
  await expect(path).not.toHaveAttribute('d', first);
  await expect(path).toHaveAttribute('d', /^M.+L/);
  await close();

  // PRD 13. Wait for the live Today row to change without navigating or reloading.
  await expect(preparing).toBeVisible();
  await page.clock.fastForward(30_000);
  await button('Order #284, Flat white from Café Indigo, Ready for pickup').tap();
  await action('Mark as collected').tap();
  await expect(sheet).toContainText('Order #284 collected');
  await action(/^Paneer toastie,/).tap();
  await action('Place demo order · ₹220').tap();
  await expect(sheet).toContainText('Order #285');
  await close('Done');
  await expect(button('Order #285, Paneer toastie from Café Indigo, Preparing')).toBeVisible();

  // PRD 10 and 20. Change both defaults and confirm duplicate slots remain unavailable.
  await button('Invite').tap();
  await action(/^Vikram Rao/).tap();
  await action('Today · 9:30 AM').tap();
  await action('Create demo invite').tap();
  await expect(sheet).toContainText('Demo invite created');
  await close('Done');
  await button('Invite').tap();
  await action(/^Vikram Rao/).tap();
  await expect(action('Today · 9:30 AM, already invited')).toBeDisabled();
  await close();

  await button('Book').tap();
  await action(/^Gulmohar/).tap();
  await action('Today · 10:00 AM').tap();
  await action('Book demo room').tap();
  await expect(sheet).toContainText('Demo room booked');
  await close('Done');
  await button('Book').tap();
  await expect(action('Today · 10:00 AM, already booked')).toBeDisabled();
  await close();

  await select('Activity');
  await expect(page.getByText('Upcoming', { exact: true })).toBeVisible();
  for (const title of ['Visit with Vikram Rao', 'Gulmohar']) {
    const entry = page.getByText(title, { exact: true });
    await entry.scrollIntoViewIfNeeded();
    await expect(entry).toBeInViewport({ ratio: 1 });
  }
  await select('Past');
  for (const entry of ['Visit with Vikram Rao', 'Gulmohar booked', 'Order #284 collected', 'Order #285 confirmed']) {
    await expect(page.getByText(entry, { exact: true })).toBeVisible();
  }

  // PRD 6. Campus drills into the same synthetic parking session. Escape dismisses the sheet.
  await select('Campus');
  const search = page.getByLabel('Find a place or service');
  await search.fill('not listed');
  await expect(page.getByText('No places or services found.')).toBeVisible();
  await button('Clear search').tap();
  await button('Open map').tap();
  await expect(sheet).toContainText('Your parking · Bay 118');
  await close();
  await search.fill('parking');
  await expect(button(/^Meeting rooms,/)).toHaveCount(0);
  await button(/^Parking,/).tap();
  await expect(sheet).toContainText('KA 05 MN 4821');
  await expect(sheet).toContainText('Bay 118');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await select('Today');

  // PRD 37 and 30. Read one notification, then clear the rest. Dismissal keeps SOS active.
  await button('Notifications, 7 unread').tap();
  await action('Mark as read: Gulmohar booked').tap();
  await expect(sheet).toContainText('6 unread');
  await action('Mark all as read').tap();
  await expect(sheet).toContainText('All caught up');
  await close();
  await expect(button('Notifications')).toBeVisible();
  await button('SOS demo').tap();
  await expect(sheet).toContainText('contacts no responders');
  await action('Start SOS demo').tap();
  await expect(sheet).toContainText('Simulation running');
  await close();
  await button('SOS demo active').tap();
  await action('End SOS demo').tap();
  await expect(sheet).toContainText('Simulation ended');
  await close();
  await expect(button('Notifications, 2 unread')).toBeVisible();

  // Leave the first slot selected past 9 AM. A stale choice must not silently move.
  await button('Book').tap();
  await expect(action('Today · 9:00 AM')).toBeVisible();
  await page.clock.fastForward(45 * 60_000);
  await expect(sheet).toContainText('That time has passed');
  await expect(action('Book demo room')).toBeDisabled();
  await close();

  // Cancel preserves the current session. Confirming and returning restores only the initial fixtures.
  const openSignOut = async () => {
    await button('Sign out').tap();
    // The dialog overlay appears before its sliding content reaches the viewport.
    await expect(sheet.getByRole('region', { name: 'Sign out details', exact: true }))
      .toBeInViewport({ ratio: 1 });
  };
  await select('Me');
  await openSignOut();
  await close('Cancel');
  await select('Activity');
  await select('Past');
  await expect(page.getByText('SOS demo started', { exact: true })).toBeVisible();
  await expect(page.getByText('SOS demo ended', { exact: true })).toBeVisible();
  await select('Me');
  await openSignOut();
  await close('Sign out');
  await expect(button('Open demo')).toBeVisible();
  await expect(tab('Today')).toHaveCount(0);
  await button('Open demo').tap();
  await expect(tab('Today')).toHaveAttribute('aria-selected', 'true');
  await expect(preparing).toBeVisible();
  await expect(button('Notifications, 2 unread')).toBeVisible();
  await select('Activity');
  await expect(page.getByText('No visits or meetings scheduled.')).toBeVisible();
  await select('Past');
  await expect(page.getByText('Order #284 confirmed', { exact: true })).toBeVisible();
  await expect(page.getByText(/Vikram Rao|Gulmohar booked|#285|#284 collected|SOS demo (started|ended)/)).toHaveCount(0);
}

for (const { width, height, reducedMotion } of [
  { width: 320, height: 568, reducedMotion: 'reduce' },
  { width: 430, height: 932, reducedMotion: 'no-preference' },
] as const) {
  test(`Ecoworld employee demo, ${width}×${height}, motion ${reducedMotion}`, async (t) => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width, height }, isMobile: true, hasTouch: true, reducedMotion,
    });
    page.setDefaultTimeout(7_000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await page.route('**/*', (route) => {
      const { origin } = new URL(route.request().url());
      if (origin === preview) return route.continue();
      errors.push(`Unexpected external request to ${origin}`);
      return route.abort();
    });
    try {
      await employeeJourney(page, reducedMotion === 'reduce');
      assert.deepEqual(errors, []);
    } catch (error) {
      for (const message of errors) t.diagnostic(message);
      throw error;
    }
  });
}
