import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { operations } from '@rmz/contracts';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { grants } from '../../runtime/grants.ts';

function member() {
  const principal = randomUUID();
  const employment = randomUUID();
  const login = { portal: 'customer', sessionId: randomUUID(), mfaVerified: false, expiresAtMs: Date.now() + 300_000 };
  const authorities = grants(login).map(({ authority }, index) => ({
    ...authority, principal, grantId: randomUUID(), resource: index === 0 ? employment : authority.resource,
  }));
  const member = { displayName: 'Employee ' + employment.slice(0, 8).toUpperCase() };
  const expiresAt = new Date(login.expiresAtMs).toISOString();
  return {
    context: { ...login, authorities, expiresAt, member },
    identity: { uid: principal, sessionId: login.sessionId, version: 1, expiresAt,
      grants: authorities.map(actor => ({ grantId: actor.grantId, version: actor.grantVersion,
        role: 'employee', level: 1, resourceId: actor.resource, startsAt: new Date(Date.now() - 60_000).toISOString() })) },
  };
}

test('a covered employee tab rechecks its original login and never adopts a replacement cookie on reconnect', async t => {
  // Exercise the real host observer and employee controller with an isolated
  // DOM probe. No exported application, accounts or network are needed.
  const bundle = await build({ bundle: true, platform: 'browser', write: false,
    define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: process.cwd(), contents: `
      import { observePilot } from './tools/headrun/client/observe.ts';
      import { bindCustomer } from './tools/headrun/mobile/customer/session.ts';
      observePilot('customer', async view => {
        document.body.replaceChildren();
        document.body.dataset.state = view.state;
        if (view.state !== 'ready') return;
        const {session, signOut} = view;
        const customer = await bindCustomer(session, session.close);
        if (session.signal.aborted || customer.employee.signal.aborted) return;
        const field = document.createElement('input');
        field.value = customer.member.displayName;
        document.body.append(field);
        window.oldSignOut ??= signOut;
      }, () => document.body.replaceChildren());
    ` },
  });
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const first = member();
  let active = first;
  const contexts: (string | undefined)[] = [];
  const lookups: string[] = [];
  const errors: string[] = [];
  const origin = 'https://probe.invalid';
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const request = route.request();
    const { pathname, origin: source } = new URL(request.url());
    const headers = request.headers();
    const sessionId = headers['x-rmz-session-id'];
    if (source !== origin || request.method() !== 'GET') {
      errors.push('Unexpected request');
      return route.abort();
    }
    if (pathname === '/') return route.fulfill({
      contentType: 'text/html', body: '<!doctype html><body><script src="/probe.js"></script></body>',
    });
    if (pathname === '/probe.js') return route.fulfill({ contentType: 'application/javascript', body: bundle.outputFiles[0].text });
    if (pathname === '/favicon.ico') return route.fulfill({ status: 204 });
    if (pathname === '/_pilot/customer/context') {
      contexts.push(sessionId);
      // Deliberately ignore the old precondition here. The client must also
      // compare the response login against the original owner.
      return route.fulfill({ json: active.context, headers: { 'x-csrf-token': 'synthetic-token' } });
    }
    if (pathname === '/_pilot/customer' + operations.getIdentitySession.path &&
        sessionId === active.context.sessionId && headers['x-rmz-grant-id'] === active.context.authorities[0].grantId) {
      lookups.push(sessionId);
      return route.fulfill({ json: active.identity, headers: { 'x-correlation-id': headers['x-correlation-id'] } });
    }
    errors.push('Unexpected path ' + pathname);
    return route.abort();
  });
  await page.goto(origin, { waitUntil: 'commit' });
  const input = page.getByRole('textbox');
  assert.equal(await input.inputValue(), first.context.member.displayName);
  await input.fill('private draft');
  assert.equal(await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
    return document.querySelector('input') === null;
  }), true);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  assert.equal(await input.inputValue(), first.context.member.displayName);
  await page.context().setOffline(true);
  await page.locator('body[data-state="offline"]').waitFor({ state: 'attached' });
  assert.equal(await input.count(), 0);
  active = member();
  await page.context().setOffline(false);
  await page.locator('body[data-state="locked"]').waitFor({ state: 'attached' });
  assert.equal(await input.count(), 0);
  await page.evaluate(() => (window as Window & typeof globalThis & { oldSignOut: () => Promise<void> }).oldSignOut());
  assert.deepEqual(contexts, [undefined, first.context.sessionId, first.context.sessionId]);
  assert.deepEqual(lookups, [first.context.sessionId, first.context.sessionId]);
  await page.reload({ waitUntil: 'commit' });
  assert.equal(await input.inputValue(), active.context.member.displayName);
  assert.equal(lookups.at(-1), active.context.sessionId);
  assert.deepEqual(errors, []);
});
