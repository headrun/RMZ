import { randomBytes, randomUUID } from 'node:crypto';
import { operations, type Authority } from '@rmz/contracts';
import Fastify from 'fastify';
import { Pool } from 'pg';
import { chromium } from 'playwright';
import { expect, it, vi } from 'vitest';
import { entryCss } from '../entry/styles.ts';
import { createGuestLinkAccess } from './guest-client.ts';
import { registerGuestLinks } from './links.ts';

it('never exchanges a preview GET, strips the fragment and posts once on an explicit guest action', async () => {
  const app = Fastify({ logger: false });
  const pool = new Pool();
  const origin = 'https://local.invalid';
  registerGuestLinks(app, { pool, origin, secret: randomBytes(32).toString('hex'), campus: {}, authorize: async () => undefined });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 720 }, reducedMotion: 'reduce' });
    const marker = 'a'.repeat(123);
    const posts: string[] = [];
    const unexpected: string[] = [];
    await page.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin || url.search || url.hash || request.headers().referer?.includes(marker)) {
        unexpected.push('unexpected destination');
        return route.abort();
      }
      if (url.pathname === '/_entry/style.css') return route.fulfill({ contentType: 'text/css', body: entryCss });
      if (url.pathname === '/_entry/campus.jpg' || url.pathname === '/favicon.ico') return route.fulfill({ status: 204 });
      if (url.pathname === '/visitor') return route.fulfill({ contentType: 'text/html', body: '<h1>Visitor web</h1>' });
      if (url.pathname === '/_pilot/visitor/redeem' && request.method() === 'POST') {
        posts.push(request.postDataJSON().proof === marker ? 'valid' : 'wrong');
        return route.fulfill({ json: { ok: true } });
      }
      const response = await app.inject({ method: 'GET', url: url.pathname });
      return route.fulfill({ status: response.statusCode, contentType: String(response.headers['content-type']), body: response.body });
    });
    await page.goto(origin + '/invitation#' + marker);
    expect(page.url()).toBe(origin + '/invitation');
    expect(posts).toEqual([]);
    expect((await page.content()).includes(marker)).toBe(false);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
      sessionStorage.length + localStorage.length === 0)).toBe(true);
    const open = page.getByRole('button', { name: 'Open my visit' });
    await open.focus();
    await open.press('Enter');
    await page.getByRole('heading', { name: 'Visitor web' }).waitFor();
    expect(posts).toEqual(['valid']);
    expect(unexpected).toEqual([]);
  } finally {
    await browser.close();
    await app.close();
    await pool.end();
  }
}, 30_000);

it('rejects a substituted employee grant, duplicate issue and late guest URL after sign-out', async () => {
  const sessionId = randomUUID();
  const host: Authority = {
    principal: randomUUID(), sessionId, grantId: randomUUID(), grantVersion: 1,
    tenant: 'headrun', campus: 'headrun-pilot', role: 'employee', resource: 'tower-a',
    permissions: [operations.listExpectedVisitors.permission, operations.createVisit.permission],
  };
  const scope = { portal: 'customer', sessionId, mfaVerified: false, expiresAt: new Date(Date.now() + 60_000).toISOString(),
    authorities: [host] };
  const lifetime = new AbortController();
  const issue = createGuestLinkAccess(scope, 'test', lifetime.signal, () => {});
  expect(issue).toBeDefined();
  expect(createGuestLinkAccess({ ...scope, authorities: [{ ...host, principal: 'pilot-employee' }] },
    'test', lifetime.signal, () => {})).toBeUndefined();
  let resolve!: (value: Response) => void;
  const response = new Promise<Response>(done => { resolve = done; });
  const send = vi.fn(async () => response);
  vi.stubGlobal('fetch', send);
  try {
    const target = { id: randomUUID(), memberId: randomUUID() };
    const signal = new AbortController().signal;
    await expect(issue!({ ...host, grantId: randomUUID() }, target, signal)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const pending = issue!(host, target, signal);
    await expect(issue!(host, target, signal)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(send).toHaveBeenCalledOnce();
    lifetime.abort();
    resolve(Response.json({ expiresAt: scope.expiresAt, url: 'https://local.invalid/invitation#' + 'a'.repeat(123) }));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  } finally { vi.unstubAllGlobals(); }
});
