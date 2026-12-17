import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildSync } from 'esbuild';
import { chromium, type BrowserContext, type Page, type Request, type Route } from 'playwright';

import { webTheme } from '../../../packages/web-ui/src/theme.ts';
import { entryCss, renderLaunchpad, renderSignIn } from './index.ts';

const origin = 'https://pilot.invalid';
const customer = origin + '/customer';
const invited = 'invited@example.invalid';
const slugs = ['customer', 'security', 'parking-valet', 'delivery-runner', 'facilities',
  'front-office', 'admin', 'tenant', 'partner', 'visitor'];
const bundle = buildSync({
  entryPoints: ['tools/headrun/entry/client.ts'], bundle: true, write: false, platform: 'browser',
}).outputFiles[0].text;
const campus = readFileSync('packages/mobile-design-system/src/editorial/campus.png');

function entryPage(route: Route, body: string) {
  return route.fulfill({ contentType: 'text/html', body, headers: {
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'self'",
  } });
}

function routeEntry(page: Page | BrowserContext, serve: (route: Route, path: string) => Promise<void>) {
  return page.route('**/*', async route => {
    const request = route.request();
    const { origin: host, pathname, search } = new URL(request.url());
    assert.equal(host, origin);
    assert.equal(search, '');
    if (pathname === '/_entry/style.css') return route.fulfill({ contentType: 'text/css', body: entryCss });
    if (pathname === '/_entry/campus.jpg') return route.fulfill({ contentType: 'image/png', body: campus });
    if (pathname === '/_entry/login.js') return route.fulfill({ contentType: 'application/javascript', body: bundle });
    return serve(route, pathname);
  });
}

test('the public assets contain no catalogue, invited address or inline programme', () => {
  for (const slug of slugs) {
    const html = renderSignIn(slug, ['admin', 'tenant'].includes(slug));
    assert.doesNotMatch(html, /<script(?! defer src="\/_entry\/login.js"><\/script>)| style=| on\w+=|@/);
    assert.doesNotMatch(html + bundle, /Delivery Runner|Campus administration|Front Office|@example|localStorage|sessionStorage/);
    assert.doesNotMatch(html + bundle + entryCss, /Synthetic personas|Evaluation workspace|Tower A technician|Repair a light|Lobby manager|Desk delivery/);
    assert.equal(html.includes('name="intent"'), slug === 'customer');
    assert.equal(html.includes('autocomplete="current-password"'), slug === 'admin' || slug === 'tenant');
  }
});

async function layout(page: Page, name: string) {
  for (const [width, height, scale] of [[1440, 900, 1], [1024, 768, 1], [390, 844, 1], [320, 700, 2]]) {
    await page.setViewportSize({ width, height });
    const overflow = await page.evaluate(zoom => {
      document.documentElement.style.fontSize = zoom * 100 + '%';
      const boxes = document.querySelectorAll('html, main, header, form, button, fieldset, nav, label, a, summary, details, section, aside, li, h1, h2, #reference');
      return Array.from(boxes).filter(node => node.scrollWidth > node.clientWidth + 1)
        .map(node => node.id || node.className || node.tagName);
    }, scale);
    assert.deepEqual(overflow, [], `${name} at ${width} CSS pixels, ${scale * 100}% type`);
    if (process.env.ENTRY_PREVIEW_DIR) {
      const filename = `${name}-${width}${scale === 1 ? '' : '-200pct'}.png`;
      await page.screenshot({ path: join(process.env.ENTRY_PREVIEW_DIR, filename), fullPage: true });
    }
  }
  await page.evaluate(() => document.documentElement.style.removeProperty('font-size'));
  await page.setViewportSize({ width: 390, height: 844 });
}

async function companyRegistration(page: Page, posts: Request[]) {
  const start = posts.length;
  const email = page.getByLabel('Work email');
  const company = page.getByLabel('Company ID', { exact: true });
  const toggle = page.getByRole('button', { name: 'Add company ID' });
  const send = page.getByRole('button', { name: 'Send registration code' });
  const code = page.getByLabel('Email code');
  const review = page.getByText('Access review & support', { exact: true });
  const privacy = page.getByText('Read privacy notice', { exact: true });
  await email.clear();
  await privacy.press('Enter');
  await page.getByText('Me → Privacy & data').waitFor();
  await review.press('Space');
  await page.getByText(/we can’t show your approval status here/).waitFor();
  await page.getByText(/It cannot open physical gates/).waitFor();
  await layout(page, 'support');
  await review.click();
  await privacy.click();
  await toggle.press('Enter');
  assert.equal(await company.evaluate(el => el === document.activeElement), true);
  assert.equal(await page.locator('#company-toggle').getAttribute('aria-expanded'), 'true');
  await layout(page, 'company');
  for (const invalid of ['  ', 'a'.repeat(33)]) {
    await company.fill(invalid);
    await company.press('Enter');
    assert.equal(await company.getAttribute('aria-invalid'), 'true');
    assert.match(await page.getByRole('alert').innerText(), /company ID/);
  }
  await company.fill('sample');
  await send.click();
  assert.equal(await email.getAttribute('aria-invalid'), 'true');
  assert.equal(posts.length, start);
  await email.fill(invited);
  await page.getByRole('button', { name: 'Remove company ID' }).click();
  assert.equal(await company.isDisabled(), true);
  assert.equal(await company.inputValue(), '');
  assert.equal(await email.evaluate(el => el === document.activeElement), true);
  await toggle.click();
  await company.fill('  HeadRun  ');
  await company.press('Enter');
  await code.waitFor();
  const request = { email: invited, intent: 'register', companyCode: 'HeadRun' };
  assert.equal(posts.length, start + 1);
  assert.equal(posts.at(-1)?.url(), origin + '/_auth/customer/request');
  assert.deepEqual(posts.at(-1)?.postDataJSON(), request);
  const delivery = await page.locator('#delivery').innerText();
  assert.doesNotMatch(await page.locator('form').innerText(), /invited@example|HeadRun|account found|approval pending/);
  await review.click();
  await page.getByText(/we can’t show your approval status here/).waitFor();
  await review.click();
  await company.evaluate(field => { (field as HTMLInputElement).value = 'changed-by-autofill'; });
  await page.clock.fastForward(61_000);
  assert.equal(posts.length, start + 1);
  await page.getByRole('button', { name: 'Resend code' }).click();
  await page.getByText(/New code requested/).waitFor();
  assert.deepEqual(posts.at(-1)?.postDataJSON(), request);
  assert.equal(posts.length, start + 2);
  await code.fill('654321');
  await code.press('Enter');
  await page.getByText(/incorrect or expired/).waitFor();
  assert.deepEqual(posts.at(-1)?.postDataJSON(), { code: '654321' });
  await page.getByRole('button', { name: 'Go back' }).click();
  assert.equal(await company.evaluate(el => el === document.activeElement), true);
  await company.fill('unrecognised');
  await send.click();
  await code.waitFor();
  assert.deepEqual(posts.at(-1)?.postDataJSON(), { ...request, companyCode: 'unrecognised' });
  assert.equal(await page.locator('#delivery').innerText(), delivery);
  assert.equal(posts.length, start + 4);
  await page.getByRole('button', { name: 'Go back' }).click();
}

test('employer code needs no contact data and cannot be resent after an uncertain result', { timeout: 45_000 }, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: 'reduce', serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  const issued = () => randomBytes(32).toString('base64url');
  const tokens = new Set<string>();
  const useCode = page.getByRole('button', { name: 'Use an employer code', exact: true });
  const credential = page.getByLabel('Employer code', { exact: true });
  const submit = page.getByRole('button', { name: 'Continue' });
  const check = page.getByRole('link', { name: 'Check access' });
  const email = page.getByLabel('Work email', { exact: true });
  const company = page.getByLabel('Company ID', { exact: true });
  let outcome = 'denied';
  let authorized = false;
  let token = issued();
  let release = () => {};
  const pause = new Promise<void>(resolve => { release = resolve; });
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.text().includes('Content Security Policy') || message.text().includes(token)) errors.push('Unsafe content');
  });
  await routeEntry(page, async (route, path) => {
    const request = route.request();
    if (request.method() === 'GET') {
      assert.equal(path, '/customer');
      return entryPage(route, authorized ? '<h1>Verified</h1>' : renderSignIn('customer'));
    }
    assert.equal(path, '/_auth/customer/employer-code');
    assert.equal(request.method(), 'POST');
    assert.equal(request.headers().origin, origin);
    assert.equal(request.headers()['content-type'], 'application/json');
    assert.deepEqual(Object.keys(request.postDataJSON()), ['code']);
    assert.ok(request.postDataJSON().code === token);
    assert.equal(tokens.has(token), false);
    tokens.add(token);
    if (outcome === 'denied') {
      await pause;
      return route.fulfill({ status: 401, json: { ok: false } });
    }
    if (outcome === 'lost') return route.abort();
    if (outcome === 'unavailable') return route.fulfill({ status: 503, json: { ok: false } });
    if (outcome === 'unconfirmed') return route.fulfill({ status: 200, json: { ok: false } });
    assert.equal(outcome, 'verified');
    authorized = true;
    return route.fulfill({ status: 200, json: { ok: true } });
  });
  await page.goto(customer);
  await email.fill(invited);
  await page.getByRole('button', { name: 'Add company ID' }).click();
  await company.fill('example');
  await useCode.press('Enter');
  assert.equal(await credential.evaluate(el => el === document.activeElement), true);
  assert.equal(await email.inputValue(), '');
  assert.equal(await company.inputValue(), '');
  assert.equal(await email.isDisabled(), true);
  assert.equal(await page.locator('input:visible').count(), 1);
  await layout(page, 'employer-access');
  await credential.fill(token);
  assert.equal(await page.locator('#character-count').innerText(), '43 / 43');
  await page.getByRole('button', { name: 'Use work email' }).click();
  assert.equal(await credential.inputValue(), '');
  assert.equal(await page.locator('#character-count').textContent(), '0 / 43');
  assert.equal(await email.evaluate(el => el === document.activeElement), true);
  await page.getByRole('radio', { name: 'Sign in' }).click();
  await useCode.click();
  for (const invalid of ['', 'headrun', '001234', 'A'.repeat(42), 'B'.repeat(44), '/'.repeat(43)]) {
    await credential.fill(invalid);
    await submit.click();
    assert.equal(await credential.getAttribute('aria-invalid'), 'true');
    assert.match(await page.getByRole('alert').innerText(), /43-character/);
  }
  await page.context().setOffline(true);
  await credential.fill(token);
  await submit.click();
  assert.match(await page.getByRole('alert').innerText(), /offline/);
  await page.context().setOffline(false);
  assert.equal(tokens.size, 0);
  await credential.fill('  ' + token + '  ');
  await credential.press('Enter');
  assert.equal(await credential.isDisabled(), true);
  assert.equal(await credential.inputValue(), '');
  await page.keyboard.press('Enter');
  release();
  await page.getByText(/couldn’t verify this employer code/).waitFor();
  assert.equal(tokens.size, 1);
  assert.equal(await credential.evaluate(el => el === document.activeElement), true);
  assert.equal(await check.isVisible(), false);
  for (const response of ['lost', 'unavailable', 'unconfirmed']) {
    outcome = response;
    token = issued();
    const before: number = tokens.size;
    await credential.fill(token);
    await submit.click();
    await check.waitFor();
    assert.equal(await check.evaluate(el => el === document.activeElement), true);
    assert.equal(await submit.isDisabled(), true);
    assert.equal(await credential.inputValue(), '');
    assert.equal((await page.content()).includes(token), false);
    await check.click();
    await email.waitFor();
    assert.equal(tokens.size, before + 1);
    await useCode.click();
  }
  outcome = 'verified';
  token = issued();
  await credential.fill(token);
  await submit.click();
  await page.getByRole('heading', { name: 'Verified' }).waitFor();
  assert.equal(page.url(), customer);
  assert.equal(tokens.size, 5);
  assert.deepEqual(errors, []);
});

test('email access, MFA, protected navigation and fail-closed logout in Chromium', { timeout: 60_000 }, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: 'reduce', serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  const posts: Request[] = [];
  let authorized = false;
  let approved = false;
  let confirmLogout = false;
  let hasSession = true;
  let stopRequest = false;
  let open = () => {};
  const pause = new Promise<void>(resolve => { open = resolve; });
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.text().includes('Content Security Policy')) errors.push(message.text());
  });
  await routeEntry(page, async (route, pathname) => {
    const request = route.request();
    if (pathname === '/_auth/session') {
      if (!hasSession) authorized = false;
      return route.fulfill({ json: {
        authenticated: hasSession, portals: slugs, expiresAtMs: Date.now() + 60 * 60_000,
      } });
    }
    if (request.method() === 'POST') {
      posts.push(request);
      assert.equal(request.headers()['content-type'], 'application/json');
      assert.equal(request.headers().origin, origin);
      if (pathname.endsWith('/request')) {
        if (stopRequest) await pause;
        return route.fulfill({ status: 202, json: { ok: true } });
      }
      if (pathname.endsWith('/verify')) {
        authorized = approved;
        return route.fulfill({ status: approved ? 200 : 401, json: { ok: approved } });
      }
      assert.equal(pathname, '/_auth/logout');
      if (!confirmLogout) return route.abort();
      authorized = false;
      return route.fulfill({ json: { ok: true } });
    }
    const slug = pathname.slice(1) || 'customer';
    const body = authorized ? pathname === '/' ? renderLaunchpad(slugs) : '<h1>Verified</h1>'
      : renderSignIn(slug, ['admin', 'tenant'].includes(slug));
    return entryPage(route, body);
  });
  await page.goto(customer);
  const email = page.getByLabel('Work email');
  const code = page.getByLabel('Email code');
  const alert = page.getByRole('alert');
  const send = page.getByRole('button', { name: /Send (registration|sign-in) code/ });
  const verify = page.getByRole('button', { name: /Verify and/ });
  await layout(page, 'register');
  assert.equal(posts.length, 0);
  await page.keyboard.press('Tab');
  assert.equal(await page.getByRole('radio', { name: 'Register' }).evaluate(el =>
    el === document.activeElement && getComputedStyle(el.nextElementSibling!).outlineStyle !== 'none'), true);
  await page.keyboard.press('ArrowRight');
  assert.equal(await send.textContent(), 'Send sign-in code');
  if (process.env.ENTRY_PREVIEW_DIR) {
    await page.screenshot({ path: join(process.env.ENTRY_PREVIEW_DIR, 'sign-in-390.png'), fullPage: true });
  }
  await page.keyboard.press('ArrowLeft');
  assert.equal(await send.evaluate((button, tokens) => {
    const probe = document.createElement('span');
    document.body.append(probe);
    const style = getComputedStyle(button);
    return style.transitionDuration === '0s' && [
      [getComputedStyle(document.documentElement).backgroundColor, tokens['--rmz-canvas']],
      [getComputedStyle(document.querySelector('h1')!).color, tokens['--rmz-text']],
      [style.backgroundColor, tokens['--rmz-primary-action']],
      [style.color, tokens['--rmz-action-text']],
      [getComputedStyle(button.querySelector('svg')!).color, tokens['--rmz-highlight']],
    ].every(([actual, expected]) => {
      probe.style.color = expected;
      return getComputedStyle(probe).color === actual;
    });
  }, webTheme), true);
  await send.click();
  assert.match(await alert.innerText(), /valid work email/);
  assert.equal(await email.getAttribute('aria-invalid'), 'true');
  await email.fill(invited);
  await page.context().setOffline(true);
  await send.click();
  assert.match(await alert.innerText(), /offline/);
  await page.context().setOffline(false);
  assert.equal(posts.length, 0);
  await page.clock.install();
  stopRequest = true;
  await send.click();
  await page.waitForFunction(() => document.querySelector('#request')?.matches(':disabled'));
  await page.keyboard.press('Enter');
  open();
  await code.waitFor();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url(), origin + '/_auth/customer/request');
  assert.deepEqual(posts[0].postDataJSON(), { email: invited, intent: 'register' });
  assert.equal(await code.evaluate(el => el === document.activeElement), true);
  assert.equal(await page.locator('#resend').isDisabled(), true);
  await layout(page, 'verify');
  await code.fill('012345');
  const slots = page.locator('.digits [aria-hidden] span:visible');
  assert.equal(await slots.count(), 6);
  assert.equal(await code.evaluate(field => field.scrollLeft), 0);
  if (process.env.ENTRY_PREVIEW_DIR) {
    await page.screenshot({ path: join(process.env.ENTRY_PREVIEW_DIR, 'digits-390.png'), fullPage: true });
  }
  await page.emulateMedia({ forcedColors: 'active' });
  assert.equal(await slots.count(), 0);
  assert.equal(await code.inputValue(), '012345');
  if (process.env.ENTRY_PREVIEW_DIR) {
    await page.screenshot({ path: join(process.env.ENTRY_PREVIEW_DIR, 'high-contrast-390.png'), fullPage: true });
  }
  await page.emulateMedia({ forcedColors: 'none' });
  await code.fill('0123456');
  assert.equal(await slots.count(), 0);
  assert.equal(await code.inputValue(), '0123456');
  await code.fill('');
  await page.clock.fastForward(61_000);
  assert.equal(posts.length, 1);
  await page.getByRole('button', { name: 'Resend code' }).click();
  await page.getByText('New code requested.', { exact: false }).waitFor();
  assert.equal(posts.length, 2);
  await code.fill('12');
  await verify.click();
  assert.match(await alert.innerText(), /six digits/);
  await code.fill('001 234');
  await code.press('Enter');
  await page.getByText(/incorrect or expired/).waitFor();
  assert.deepEqual(posts.at(-1)?.postDataJSON(), { code: '001234' });
  assert.equal(await code.inputValue(), '');
  await page.getByRole('button', { name: 'Go back' }).click();
  await companyRegistration(page, posts);
  await page.getByRole('radio', { name: 'Sign in' }).click();
  assert.equal(await page.locator('#company').inputValue(), '');
  assert.equal(await page.locator('#company-toggle').isVisible(), false);
  await send.click();
  await code.waitFor();
  assert.deepEqual(posts.at(-1)?.postDataJSON(), { email: invited, intent: 'login' });
  await code.fill('045125');
  approved = true;
  await verify.click();
  await page.getByRole('heading', { name: 'Verified' }).waitFor();
  assert.equal(page.url(), customer);

  // A company ID alone never opens campus. Only a verified email challenge
  // followed by server confirmation permits navigation.
  authorized = false;
  await page.goto(customer);
  await page.getByRole('button', { name: 'Add company ID' }).click();
  await page.getByLabel('Company ID', { exact: true }).fill('headrun');
  await email.fill(invited);
  const before = posts.length;
  await send.click();
  await code.waitFor();
  assert.equal(posts.length, before + 1);
  assert.deepEqual(posts.at(-1)?.postDataJSON(), { email: invited, intent: 'register', companyCode: 'headrun' });
  await code.fill('012345');
  await page.getByRole('button', { name: 'Verify and register' }).click();
  await page.getByRole('heading', { name: 'Verified' }).waitFor();
  assert.equal(page.url(), customer);
  assert.equal(posts.length, before + 2);
  assert.equal(posts.at(-1)?.url(), origin + '/_auth/customer/verify');
  assert.deepEqual(posts.at(-1)?.postDataJSON(), { code: '012345' });

  authorized = false;
  await page.goto(origin + '/admin');
  assert.equal(await page.getByRole('radio').count(), 0);
  await email.fill(invited);
  await send.click();
  await code.waitFor();
  await layout(page, 'additional-proof');
  await code.fill('045125');
  await verify.click();
  assert.match(await alert.innerText(), /password/);
  await page.getByLabel('Portal password').fill('synthetic-input');
  await page.getByLabel('Authenticator code').fill('123');
  await verify.click();
  assert.match(await alert.innerText(), /eight digits/);
  await page.getByLabel('Authenticator code').fill('01020304');
  await verify.click();
  await page.getByRole('heading', { name: 'Verified' }).waitFor();
  assert.equal(page.url(), origin + '/admin');
  assert.equal(posts.at(-1)?.url(), origin + '/_auth/admin/verify');
  assert.deepEqual(posts.at(-1)?.postDataJSON(),
    { password: 'synthetic-input', totp: '01020304', code: '045125' });

  await page.goto(origin);
  const links = page.getByRole('navigation').getByRole('link');
  await links.first().waitFor();
  assert.deepEqual(await links.evaluateAll(nodes => nodes.map(node => node.getAttribute('href'))),
    slugs.map(slug => '/' + slug));
  await layout(page, 'portals');
  await page.context().setOffline(true);
  await page.getByText(/Reconnect to check your session/).waitFor();
  assert.equal(await links.count(), 0);
  await page.context().setOffline(false);
  await links.first().waitFor();
  await page.evaluate(() => {
    const receiver = new BroadcastChannel('rmz.pilot.all');
    receiver.onmessage = event => {
      document.documentElement.dataset.notice = event.data;
      receiver.close();
    };
  });
  const logout = page.getByRole('button', { name: 'Sign out of all portals' });
  await logout.click();
  await page.getByText(/Sign-out is unconfirmed/).waitFor();
  await page.waitForFunction(() => document.documentElement.dataset.notice === 'lock');
  assert.equal(await links.count(), 0);
  confirmLogout = true;
  await logout.click();
  await email.waitFor();
  assert.deepEqual(posts.at(-1)?.postDataJSON(), {});
  assert.equal(page.url(), origin + '/');

  authorized = true;
  await page.goto(origin);
  await links.first().waitFor();
  await page.evaluate(() => {
    const sender = new BroadcastChannel('rmz.pilot.all');
    sender.postMessage('lock');
    sender.close();
  });
  await page.getByText(/Sign-out started in another tab/).waitFor();
  assert.equal(await links.count(), 0);
  assert.equal(await logout.isDisabled(), true);
  hasSession = false;
  await page.goto(origin);
  await email.waitFor();
  assert.equal(await links.count(), 0);
  assert.deepEqual(errors, []);
});

test('a verified unlisted member sees a private reference, then signs in with a fresh challenge after approval',
  { timeout: 45_000 }, async t => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ reducedMotion: 'reduce', serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const member = 'synthetic-member@headrun.com';
    const caseId = '4229bc88-4bd6-4085-a1e1-1a363693490b';
    const posts: string[] = [];
    let signedIn = false;
    let reviewed = false;
    let checks = 0;
    await routeEntry(page, async (route, path) => {
      const request = route.request();
      if (path === '/') return entryPage(route, signedIn ? renderLaunchpad(['customer']) : renderSignIn('customer'));
      if (path === '/_auth/session') {
        checks++;
        assert(signedIn);
        return route.fulfill({ json: { authenticated: true, portals: ['customer'], expiresAtMs: Date.now() + 300_000 } });
      }
      assert.equal(request.method(), 'POST');
      posts.push(path);
      if (path === '/_auth/customer/request') {
        assert.deepEqual(request.postDataJSON(), { email: member, intent: reviewed ? 'login' : 'register' });
        return route.fulfill({ status: 202, json: { ok: true } });
      }
      assert.equal(path, '/_auth/customer/verify');
      assert.deepEqual(request.postDataJSON(), { code: reviewed ? '121212' : '654321' });
      if (!reviewed) {
        reviewed = true;
        return route.fulfill({ json: { state: 'REVIEW', caseId } });
      }
      signedIn = true;
      return route.fulfill({ json: { ok: true } });
    });
    const email = page.getByLabel('Work email');
    const code = page.getByLabel('Email code');
    const pending = page.getByRole('heading', { name: 'Waiting for approval' });
    await page.goto(origin);
    await email.fill(member);
    await email.press('Enter');
    await code.waitFor();
    assert.equal(await pending.count(), 0);
    assert.doesNotMatch(await page.locator('body').innerText(), /synthetic-member|Review reference|Waiting for approval/);
    await code.fill('654321');
    await code.press('Enter');
    await pending.waitFor();
    assert.equal(await pending.evaluate(el => el === document.activeElement), true);
    assert.equal(await page.locator('#reference').innerText(), caseId);
    assert.equal(await page.locator('#email').inputValue(), '');
    assert.equal(await page.locator('#code').inputValue(), '');
    assert.equal(await page.locator('input:visible, nav, #resend:visible').count(), 0);
    assert.doesNotMatch(await page.content(), /synthetic-member|654321|Evaluation workspace|Delivery Runner/);
    assert.equal(page.url(), origin + '/');
    await page.keyboard.press('Enter');
    await layout(page, 'review');
    assert.deepEqual(posts, ['/_auth/customer/request', '/_auth/customer/verify']);
    assert.equal(checks, 0);
    await page.getByRole('button', { name: 'Go to sign in' }).click();
    assert(await page.getByRole('radio', { name: 'Sign in' }).isChecked());
    assert.equal(await page.locator('#reference').textContent(), '');
    assert.equal(await email.evaluate(el => el === document.activeElement), true);
    assert.equal(posts.length, 2);
    await email.fill(member);
    await page.getByRole('button', { name: 'Send sign-in code' }).click();
    await code.fill('121212');
    await page.getByRole('button', { name: 'Verify and sign in' }).click();
    const link = page.getByRole('link', { name: /Customer/ });
    await link.waitFor();
    assert.equal(await link.getAttribute('href'), '/customer');
    assert.equal(await link.getAttribute('target'), null);
    assert.equal(await page.getByRole('link').count(), 1);
    assert.doesNotMatch(await page.content(), /synthetic-member|4229bc88|Evaluation workspace|Delivery Runner|Valet|admin/);
    assert.equal(checks, 1);
    assert.deepEqual(posts, ['/_auth/customer/request', '/_auth/customer/verify',
      '/_auth/customer/request', '/_auth/customer/verify']);
  });

test('ambiguous or misplaced review responses cannot open a portal or expose a reference',
  { timeout: 30_000 }, async t => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const review = { state: 'REVIEW', caseId: '1ff37d54-f0e0-4b85-9b26-8c3c0db9f65e' };
    let reply: object = {};
    let visits = 0;
    await routeEntry(page, async (route, path) => {
      if (path.endsWith('/request')) return route.fulfill({ status: 202, json: { ok: true } });
      if (path.endsWith('/verify')) return route.fulfill({ json: reply });
      visits++;
      return entryPage(route, renderSignIn(path.slice(1)));
    });
    for (const [slug, result] of [
      ['customer', { ...review, caseId: 'not-a-reference' }],
      ['customer', { ...review, ok: true }],
      ['security', review],
    ] as const) {
      reply = result;
      await page.goto(origin + '/' + slug);
      await page.getByLabel('Work email').fill(invited);
      await page.getByRole('button', { name: /Send (registration|sign-in) code/ }).click();
      const code = page.getByLabel('Email code');
      await code.fill('654321');
      await code.press('Enter');
      await page.getByText(/couldn’t confirm sign-in/).waitFor();
      assert.equal(await code.inputValue(), '');
      assert.equal(await page.locator('#review:visible, nav').count(), 0);
      assert.doesNotMatch(await page.content(), /1ff37d54|not-a-reference/);
    }
    assert.equal(visits, 3);
  });

test('conflicting accounts require explicit global sign-out and never replay a credential',
  { timeout: 30_000 }, async t => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const posts: string[] = [];
    let logoutConfirmed = false;
    await routeEntry(page, async (route, path) => {
      if (path === '/customer') return entryPage(route, renderSignIn('customer'));
      const request = route.request();
      assert.equal(request.method(), 'POST');
      posts.push(path);
      if (path === '/_auth/customer/request') return route.fulfill({ status: 202, json: { ok: true } });
      if (path === '/_auth/logout') {
        assert.deepEqual(request.postDataJSON(), {});
        return route.fulfill({ status: logoutConfirmed ? 200 : 503, json: { ok: logoutConfirmed } });
      }
      assert(['/_auth/customer/verify', '/_auth/customer/employer-code'].includes(path));
      return route.fulfill({ status: 409, json: { ok: false } });
    });
    await page.goto(customer);
    for (const method of ['email', 'employer']) {
      logoutConfirmed = false;
      const start = posts.length;
      if (method === 'email') {
        await page.getByLabel('Work email').fill(invited);
        await page.getByRole('button', { name: 'Send registration code' }).click();
        await page.getByLabel('Email code').fill('123456');
        await page.getByRole('button', { name: 'Verify and register' }).click();
      } else {
        await page.getByRole('button', { name: 'Use an employer code' }).click();
        await page.getByLabel('Employer code', { exact: true }).fill(randomBytes(32).toString('base64url'));
        await page.getByRole('button', { name: 'Continue' }).click();
      }
      const conflict = page.getByRole('heading', { name: 'Another account is signed in' });
      await conflict.waitFor();
      assert.equal(await conflict.evaluate(el => el === document.activeElement), true);
      assert.equal(await page.locator('input:visible').count(), 0);
      for (const field of ['#email', '#company', '#employer-code', '#code']) {
        assert.equal(await page.locator(field).inputValue(), '');
      }
      const submitted = method === 'email' ? ['/_auth/customer/request', '/_auth/customer/verify']
        : ['/_auth/customer/employer-code'];
      assert.deepEqual(posts.slice(start), submitted);
      assert(await page.getByRole('link', { name: 'Keep current account' }).isVisible());
      const logout = page.getByRole('button', { name: 'Sign out of all portals' });
      await logout.click();
      await page.getByText(/Sign-out is unconfirmed/).waitFor();
      assert.equal(await page.getByRole('link', { name: 'Keep current account' }).count(), 0);
      logoutConfirmed = true;
      await logout.click();
      await page.getByLabel('Work email').waitFor();
      assert.equal(page.url(), customer);
      assert.deepEqual(posts.slice(start), [...submitted, '/_auth/logout', '/_auth/logout']);
    }
  });

test('the evaluator can follow a handoff using ordinary portal sign-ins, then loses the workspace on account change',
  { timeout: 45_000 }, async t => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ reducedMotion: 'reduce', serviceWorkers: 'block' });
    const page = await context.newPage();
    context.setDefaultTimeout(5000);
    let evaluator = true;
    let loads = 0;
    const opened: string[] = [];
    await routeEntry(context, async (route, path) => {
      assert.equal(route.request().method(), 'GET');
      if (path === '/') {
        loads++;
        return entryPage(route, evaluator ? renderLaunchpad(slugs, true) : renderLaunchpad(['customer']));
      }
      if (path === '/_auth/session') return route.fulfill({ json: {
        authenticated: true, ...(evaluator && { evaluator: true }), portals: evaluator || loads === 1 ? slugs : ['customer'],
        expiresAtMs: Date.now() + 300_000,
      } });
      const slug = path.slice(1);
      assert(slugs.includes(slug));
      opened.push(slug);
      return entryPage(route, renderSignIn(slug, ['admin', 'tenant'].includes(slug)));
    });
    await page.goto(origin);
    await page.getByRole('heading', { name: 'Evaluation workspace' }).waitFor();
    const personas = page.getByRole('navigation', { name: 'Synthetic personas' });
    const links = personas.getByRole('link');
    assert.deepEqual(await links.evaluateAll(nodes => nodes.map(node => node.getAttribute('href'))), slugs.map(slug => '/' + slug));
    assert.equal(await links.evaluateAll(nodes => nodes.every(node => node.getAttribute('target') === '_blank'
      && node.getAttribute('rel') === 'noopener noreferrer' && node.getAttribute('aria-describedby') === 'opening')), true);
    await page.getByText(/Choose Lobby manager/).waitFor();
    assert.equal(await page.locator('#exercises').evaluate((guide, tokens) => {
      const probe = document.createElement('span');
      document.body.append(probe);
      const matches = [
        [getComputedStyle(guide).backgroundColor, tokens['--rmz-feature']],
        [getComputedStyle(guide.querySelector('h2')!).color, tokens['--rmz-highlight']],
        [getComputedStyle(guide.querySelector('li')!).color, tokens['--rmz-feature-muted']],
      ].every(([actual, expected]) => {
        probe.style.color = expected;
        return getComputedStyle(probe).color === actual;
      });
      probe.remove();
      return matches;
    }, webTheme), true);
    await layout(page, 'workspace');
    await page.getByRole('link', { name: 'Go to guided exercises' }).press('Enter');
    assert.equal(await page.locator('#exercises').evaluate(el => el === document.activeElement), true);
    await page.getByText('Deliver a desk order', { exact: true }).press('Space');
    await page.getByText(/Simulate payment/).waitFor();
    await page.getByText('Return a valet vehicle', { exact: true }).press('Enter');
    await page.getByText(/Verify the PIN/).waitFor();
    await layout(page, 'workspace-valet');
    await page.getByRole('link', { name: 'Back to personas' }).press('Enter');
    assert.equal(await page.locator('#personas').evaluate(el => el === document.activeElement), true);
    await page.keyboard.press('Tab');
    assert.equal(await links.first().evaluate(el => el === document.activeElement), true);
    await context.setOffline(true);
    await page.getByText(/Reconnect to check/).waitFor();
    await context.setOffline(false);
    await links.first().waitFor();
    assert.equal(await links.first().evaluate(el => el === document.activeElement), true);
    for (const slug of ['front-office', 'facilities', 'admin']) {
      const link = personas.locator('a[href="/' + slug + '"]');
      const [next] = await Promise.all([context.waitForEvent('page'), link.press('Enter')]);
      await next.getByLabel('Work email').waitFor();
      assert.equal(next.url(), origin + '/' + slug);
      assert.equal(await next.evaluate(() => window.opener), null);
      assert.equal(await next.locator('#password').count(), slug === 'admin' ? 1 : 0);
      await next.close();
      await page.bringToFront();
      await link.waitFor();
    }
    assert.deepEqual(opened, ['front-office', 'facilities', 'admin']);
    await context.setOffline(true);
    await page.getByText(/Reconnect to check/).waitFor();
    assert.equal(await links.count(), 0);
    assert.equal(await page.getByRole('heading', { name: 'Evaluation workspace' }).count(), 0);
    evaluator = false;
    await context.setOffline(false);
    await page.getByRole('heading', { name: 'Your portals' }).waitFor();
    assert.equal(loads, 2);
    assert.equal(await page.getByRole('link').count(), 1);
    assert.doesNotMatch(await page.content(), /Evaluation workspace|Synthetic personas|Lobby manager|Delivery Runner/);
  });
