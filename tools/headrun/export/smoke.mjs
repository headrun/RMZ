// Run after building. The browser receives only this portal's inspected files
// and a synthetic expired session. No login, provider or network is required.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { chromium } from 'playwright';
import { loadSite } from '../assets/index.ts';
import { selectApps } from './build.mjs';

const output = fileURLToPath(new URL('../../../.local/waves/headrun/', import.meta.url));
const buttons = {
  security: 'Sign in for shift', 'parking-valet': 'Verify duty', 'delivery-runner': 'Sign in',
  facilities: 'Sign in for duty', 'front-office': 'Sign in', customer: 'Check access',
};

async function check(browser, slug) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(10_000);
  const origin = 'https://campus.invalid';
  const base = origin + '/' + slug;
  const errors = [];
  let denied = 0;
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const url = route.request().url();
    if (url === origin + '/_pilot/' + slug + '/context') {
      denied++;
      return route.fulfill({ status: 401, json: {} });
    }
    if (url === base || url.startsWith(base + '/')) {
      const response = await host.inject(url.slice(origin.length));
      if (response.statusCode === 200) return route.fulfill({
        headers: response.headers, body: response.rawPayload,
      });
    }
    errors.push('Unexpected resource ' + url);
    return route.abort();
  });

  const button = page.getByRole('button', { name: buttons[slug], exact: true });
  await page.goto(base);
  await button.waitFor();
  if (slug !== 'customer') {
    await button.click();
    await page.getByText('Session unavailable. Reload to sign in again.').waitFor();
  }
  assert.ok(denied > 0, 'No session check for ' + slug);
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.reload();
  await button.waitFor();
  assert.ok([base, base + '/'].includes(page.url()));
  assert.deepEqual(errors, []);
  await page.close();
  console.log(`Verified /${slug} on load, expired session and refresh`);
}

const targets = selectApps(process.argv.slice(2));
const site = await loadSite(output, targets);
const host = Fastify();
host.get('/:slug', (request, reply) => site.send(request.params.slug, '', reply));
host.get('/:slug/*', (request, reply) => site.send(request.params.slug, request.params['*'], reply));
const browser = await chromium.launch();
try {
  for (const slug of targets) await check(browser, slug);
} finally {
  await browser.close();
  await host.close();
}
