// Run after build.mjs. Exercise real exported pages under a hash-based CSP.
// Fulfil every request locally, with no cookies and a denied pilot session.
import assert from 'node:assert/strict';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { chromium } from 'playwright';
import { loadSite } from '../assets/index.ts';
import { selectPortals } from './build.mjs';

const work = fileURLToPath(new URL('../../../.local/waves/headrun/', import.meta.url));
const origin = 'https://pilot.invalid';

async function check(browser, site, slug) {
  const app = Fastify();
  app.get('/' + slug, (_, reply) => site.send(slug, '', reply));
  app.get('/' + slug + '/*', (request, reply) => site.send(slug, request.params['*'], reply));
  const errors = [];
  const loaded = new Set();
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' && !message.text().includes('401 (Unauthorized)')) errors.push(message.text());
  });
  const context = `${origin}/_pilot/${slug}/context`;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.href === context && route.request().method() === 'GET') {
      return route.fulfill({ status: 401, json: {} });
    }
    if (url.origin !== origin || route.request().method() !== 'GET') {
      errors.push('Unexpected request: ' + url.href);
      return route.abort();
    }
    const { statusCode, headers, rawPayload } = await app.inject({ url: url.pathname });
    if (statusCode !== 200) errors.push(`${statusCode} ${url.href}`);
    loaded.add(url.pathname === '/' + slug ? '.html' : extname(url.pathname));
    await route.fulfill({ status: statusCode, headers, body: rawPayload });
  });
  try {
    assert.equal((await app.inject({ url: `/${slug}/preview` })).statusCode, 404);
    const [session] = await Promise.all([
      page.waitForResponse(context),
      page.goto(origin + '/' + slug),
    ]);
    assert.equal(session.status(), 401);
    await page.getByRole('alert').first().waitFor({ timeout: 5_000 });
    assert.equal(await page.getByRole('link', { name: 'Sign in', exact: true }).getAttribute('href'), '/' + slug);
    assert.equal(await page.getByRole('link', { name: 'All portals' }).getAttribute('href'), '/');
    assert.deepEqual(loaded, new Set(['.html', '.js', '.css']));
    assert.equal(await page.locator('a[href*="/preview"]').count(), 0);
    assert.deepEqual(errors, []);
    console.log(`/${slug} hydrated, requested its own context and showed a denied session`);
  } catch (error) {
    throw new AggregateError([error, ...errors], `Browser check failed at /${slug}`);
  } finally {
    await page.close();
    await app.close();
  }
}

const slugs = selectPortals(process.argv.slice(2));
const site = await loadSite(work, slugs);
const browser = await chromium.launch();
try {
  for (const slug of slugs) await check(browser, site, slug);
} finally {
  await browser.close();
}
