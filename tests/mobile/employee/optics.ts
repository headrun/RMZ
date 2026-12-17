// Browser regressions against the exported Employee demo. Hardware acceptance stays separate.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { chromium, type Locator, type Page } from 'playwright';
import { expect as playwrightExpect } from 'playwright/test';

import { campusTheme } from '../../../packages/design-tokens/src';

import { checkHomeMotion, checkHomeSurface, checkPassArtwork, checkOpenPass } from './home-design';

const preview = process.env.RMZ_URL || 'http://127.0.0.1:8081';
const expect = playwrightExpect.configure({ timeout: 15_000 });

async function home(t: TestContext, width: number, height: number, time?: Date) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height }, isMobile: true, hasTouch: true });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  t.after(() => assert.deepEqual(errors, []));
  if (time) await page.clock.install({ time });
  const response = await page.goto(preview);
  assert.ok(response?.ok(), `Employee preview returned ${response?.status()}`);
  await expect(page.getByRole('tab', { name: 'Today', selected: true })).toBeVisible();
  return page;
}

async function checkLayout(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    // Expo scrolls an inner panel, so checking just the document can miss clipped controls.
    const regions = document.querySelectorAll<HTMLElement>(
      'html, body, [role="tabpanel"], [role="tablist"], [role="dialog"], [role="region"], ' +
      'button, [role="button"], [role="tab"]',
    );
    return Array.from(regions)
      .filter((node) => node.scrollWidth > node.clientWidth)
      .map((node) => node.getAttribute('aria-label') || node.getAttribute('role') || node.tagName);
  }), { message: 'No horizontal overflow in the viewport, scrollers or controls' }).toEqual([]);
}

async function checkLabels(control: Locator, ...labels: string[]) {
  await expect(control).toBeEnabled();
  await expect(control).toBeInViewport({ ratio: 1 });
  for (const label of labels) {
    const text = control.getByText(label, { exact: true });
    await expect(text).toBeInViewport({ ratio: 1 });
    await expect.poll(() => text.evaluate((node) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      const hit = document.elementFromPoint(x + width / 2, y + height / 2);
      return node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
        !node.closest('[aria-hidden="true"]') && node.closest('button, [role="button"]')?.contains(hit);
    }), { message: `Visible and accessible label: ${label}` }).toBe(true);
  }
}

test('Employee Home keeps actions accessible as motion and transparency preferences change', async (t) => {
  const page = await home(t, 393, 852);
  const pass = page.getByRole('button', { name: 'Show campus pass', exact: true });
  const visitors = page.getByRole('button', { name: 'Invite', exact: true });
  const order = page.getByRole('button', { name: /^Order #284, Flat white from Café Indigo, / });
  // Chromium exposes reduced transparency through CDP. Change both preferences without reloading.
  const session = await page.context().newCDPSession(page);
  const preferences = async (reduceMotion: boolean, reduceTransparency: boolean) => {
    await session.send('Emulation.setEmulatedMedia', { features: [
      { name: 'prefers-reduced-motion', value: reduceMotion ? 'reduce' : 'no-preference' },
      { name: 'prefers-reduced-transparency', value: reduceTransparency ? 'reduce' : 'no-preference' },
    ] });
    await checkHomeMotion(page, reduceMotion);
    // The pass must be available immediately. Secondary actions can move down the page.
    await checkLabels(pass, 'Campus pass', 'Active');
    await checkPassArtwork(pass, reduceTransparency);
    await visitors.scrollIntoViewIfNeeded();
    await checkLabels(visitors, 'Invite');
    await checkHomeSurface(visitors, 'shortcut');
    await order.scrollIntoViewIfNeeded();
    await checkLabels(order, 'Flat white', 'Café Indigo');
    await checkHomeSurface(order, 'activity');
    await checkLayout(page);
    await page.getByRole('tabpanel').evaluate((panel) => panel.scrollTo({ top: 0, behavior: 'instant' }));
  };

  await preferences(false, false);
  await preferences(true, false);
  await preferences(true, true);
  await preferences(false, true);
  await preferences(false, false);
});

test('Press feedback requests one light impact per press and respects reduced motion', async (t) => {
  const page = await home(t, 393, 852);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const homeTab = page.getByRole('tab', { name: 'Today' });
  // Expo Haptics maps Light to one 40 ms pulse on web. Intercept the request before pressing.
  const impacts = await page.evaluateHandle(() => {
    const calls: number[][] = [];
    navigator.vibrate = (pattern) => {
      calls.push(typeof pattern === 'number' ? [pattern] : Array.from(pattern));
      return true;
    };
    return calls;
  });
  const scale = () => homeTab.evaluate((node) => new DOMMatrixReadOnly(getComputedStyle(node).transform).a);
  await homeTab.hover();
  await page.mouse.down();
  await expect.poll(scale).toBeCloseTo(campusTheme.interaction.pressScale, 3);
  await expect.poll(() => impacts.jsonValue()).toEqual([[40]]);
  await page.mouse.up();
  await expect.poll(scale).toBeCloseTo(1, 3);
  assert.deepEqual(await impacts.jsonValue(), [[40]]);

  // Changing the preference during a press must clear the scale before release.
  await page.mouse.down();
  await expect.poll(scale).toBeCloseTo(campusTheme.interaction.pressScale, 3);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(scale).toBeCloseTo(1, 3);
  await page.mouse.up();
  assert.deepEqual(await impacts.jsonValue(), [[40], [40]]);

  // A new press under Reduce Motion still requests feedback without scaling.
  await page.mouse.down();
  await expect.poll(() => impacts.jsonValue()).toEqual([[40], [40], [40]]);
  await expect.poll(scale).toBeCloseTo(1, 3);
  await page.mouse.up();
  assert.deepEqual(await impacts.jsonValue(), [[40], [40], [40]]);
});

test('Campus pass keeps keyboard focus inside the dialog and returns it on Escape at 320 px', async (t) => {
  const page = await home(t, 320, 568);
  const opener = page.getByRole('button', { name: 'Show campus pass' });
  await expect(opener).toBeInViewport({ ratio: 1 });
  await checkLayout(page);
  await opener.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Campus pass' });
  await expect(dialog).toHaveAttribute('aria-modal', 'true');
  await expect(page.getByRole('tablist')).toHaveCount(0);
  const close = dialog.getByRole('button', { name: 'Close' });
  await expect(close).toBeFocused();
  await checkOpenPass(dialog.getByTestId('campus-pass-qr'));
  await expect(close).toBeInViewport({ ratio: 1 });
  await expect(close).not.toHaveCSS('outline-style', 'none');
  await page.keyboard.press('Shift+Tab');
  await expect(dialog.getByRole('region', { name: 'Campus pass details' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  await page.keyboard.press('Tab');
  const sos = dialog.getByRole('button', { name: 'SOS demo' });
  await expect(sos).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'SOS demo' })).toContainText('contacts no responders');
  await expect(page.getByRole('img', { name: /Demo QR code/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(sos).toBeFocused();
  await expect(dialog.getByTestId('campus-pass-qr')).toBeVisible();
  await checkLayout(page);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test('Scrolled Today and an unfinished booking keep one-tap pass access', async (t) => {
  const page = await home(t, 320, 568);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const dialog = page.getByRole('dialog');
  const header = page.getByRole('button', { name: 'Show campus pass in header' });
  // Wait for Expo's initial scroll restoration before asserting the sticky action.
  await expect(async () => {
    await page.getByRole('tabpanel').evaluate((panel) => { panel.scrollTop = panel.scrollHeight; });
    await expect(header).toBeInViewport({ ratio: 1, timeout: 750 });
  }).toPass({ timeout: 7000 });
  await header.tap();
  await expect(dialog.getByTestId('campus-pass-qr')).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: 'Book', exact: true }).tap();
  const room = dialog.getByRole('button', { name: /^Gulmohar,/ });
  await room.tap();
  const pass = dialog.getByRole('button', { name: 'Show campus pass' });
  await pass.press('Enter');
  await expect(dialog.getByTestId('campus-pass-qr')).toBeVisible();
  await dialog.getByRole('button', { name: 'SOS demo' }).press('Enter');
  await expect(dialog.getByTestId('campus-pass-qr')).toHaveCount(0);
  await expect(dialog).toContainText('contacts no responders');
  await page.keyboard.press('Escape');
  await expect(dialog.getByTestId('campus-pass-qr')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(pass).toBeFocused();
  await expect(room).toHaveAttribute('aria-pressed', 'true');
  await checkLayout(page);
});

test('A reserved slot stays disabled and silent under touch', async (t) => {
  const page = await home(t, 393, 852, new Date('2026-12-15T08:15:00+05:30'));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const dialog = page.getByRole('dialog');
  const book = page.getByRole('button', { name: 'Book', exact: true });
  await book.tap();
  await dialog.getByRole('button', { name: 'Book demo room' }).tap();
  await dialog.getByRole('button', { name: 'Done' }).tap();
  await book.tap();
  const taken = dialog.getByRole('button', { name: /already booked$/ });
  await expect(taken).toBeDisabled();
  await taken.scrollIntoViewIfNeeded();
  const box = await taken.boundingBox();
  assert.ok(box);
  const impacts = await page.evaluateHandle(() => {
    const calls: (number | number[])[] = [];
    navigator.vibrate = (pattern) => {
      calls.push(typeof pattern === 'number' ? pattern : Array.from(pattern));
      return true;
    };
    return calls;
  });
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await expect(taken).toBeDisabled();
  await expect(taken).toHaveAttribute('aria-pressed', 'false');
  assert.deepEqual(await impacts.jsonValue(), []);
});
