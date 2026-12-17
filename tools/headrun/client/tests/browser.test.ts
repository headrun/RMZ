import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type BrowserContext, type Route } from 'playwright';
import { tenantContext } from '../../portals/tenant/assignment.ts';
import { grants } from '../../runtime/grants.ts';
import { activeVisit, checkedOut } from './visits.ts';

const origin = 'https://pilot.invalid';

async function serve(context: BrowserContext, handle: (route: Route, path: URL) => Promise<void>) {
  const bundle = await build({
    entryPoints: ['tools/headrun/client/tests/browser.tsx'], bundle: true, platform: 'browser',
    jsx: 'automatic', write: false, define: { 'process.env.NODE_ENV': '"production"' },
  });
  await context.route('**/*', route => {
    const path = new URL(route.request().url());
    if (path.origin !== origin) return route.abort();
    if (path.pathname === '/') return route.fulfill({
      contentType: 'text/html', body: '<!doctype html><div id="root"></div><script src="/bundle.js"></script>',
    });
    if (path.pathname === '/bundle.js') return route.fulfill({
      contentType: 'application/javascript', body: bundle.outputFiles[0].text,
    });
    return handle(route, path);
  });
}

async function tab(browser: BrowserContext) {
  const page = await browser.newPage();
  page.setDefaultTimeout(30_000);
  await page.goto(origin);
  return page;
}

test('encrypted pilot references survive Chromium restart and require matching status evidence', async t => {
  const profile = mkdtempDisposableSync(join(tmpdir(), 'rmz-client-'));
  t.after(() => profile.remove());
  let sessionId = 'partner-a';
  let outcome = 'PENDING';
  let expected = '';
  let operation = 'createPublication';
  let logoutOk = false;
  const signOuts: string[] = [];
  const scans: string[] = [];
  const requests: string[] = [];
  const expiresAtMs = Date.now() + 3_600_000;

  async function start() {
    const context = await chromium.launchPersistentContext(profile.path, { headless: true, serviceWorkers: 'block' });
    await serve(context, (route, path) => {
      const req = route.request();
      const headers = req.headers();
      if (path.pathname === '/partner') return route.fulfill({ contentType: 'text/html', body: 'Sign in' });
      requests.push(req.method() + ' ' + path.pathname);
      const scope = { portal: 'partner', sessionId, mfaVerified: false, expiresAtMs };
      const authorities = grants(scope).map(row => row.authority);
      if (path.pathname === '/_pilot/partner/context') return route.fulfill({
        json: { ...scope, authorities, expiresAt: new Date(expiresAtMs).toISOString() },
        headers: { 'x-csrf-token': 'synthetic-token' },
      });
      if (path.pathname.startsWith('/_pilot/partner/api/v1/') && req.method() === 'POST') {
        scans.push(headers['idempotency-key']);
        return route.abort('connectionreset');
      }
      const index = operation === 'validateEventTicket' ? 1 : 0;
      if (path.pathname === '/_pilot/partner/outcome' && headers['x-rmz-session-id'] === sessionId &&
          headers['x-rmz-grant-id'] === authorities[index].grantId && path.searchParams.get('id') === expected &&
          path.searchParams.get('operation') === operation) {
        return route.fulfill({ json: {
          id: outcome === 'MISMATCH' ? 'different' : expected, operation,
          status: outcome === 'MISMATCH' ? 'CONFIRMED' : outcome,
        } });
      }
      if (path.pathname === '/_auth/partner/logout' && req.method() === 'POST' && req.postData() === '{}') {
        signOuts.push(headers['x-rmz-session-id']);
        return route.fulfill({ status: logoutOk ? 200 : 409, json: { ok: logoutOk } });
      }
      return route.abort();
    });
    return context;
  }

  const first = await start();
  try {
    const page = await tab(first);
    const second = await tab(first);
    const keys = await Promise.all([page, second].map(page => page.evaluate(async () => {
      const { installationId, key } = await window.recoveryKey('partner');
      return { installationId, exportable: key.extractable };
    })));
    assert.deepEqual(keys[0], keys[1]);
    assert.equal(keys[0].exportable, false);
    expected = await page.evaluate(async () => {
      const { journal, session } = await window.openPilot();
      const id = await journal.portal.reserve('createPublication');
      session.close();
      return id;
    });
  } finally {
    await first.close();
  }

  sessionId = 'partner-b';
  const browser = await start();
  try {
    const page = await tab(browser);
    const pending = await page.evaluate(async () => {
      const { journal } = await window.openPilot();
      return { entry: await journal.pending(), status: await journal.review() };
    });
    assert.equal(pending.entry?.id, expected);
    assert.equal(pending.status, 'PENDING');
    outcome = 'MISMATCH';
    await assert.rejects(page.evaluate(async () => (await window.openPilot()).journal.review()));
    outcome = 'CONFIRMED';
    assert.equal(await page.evaluate(async () => (await window.openPilot()).journal.review()), 'RESOLVED');
    assert.equal(await page.evaluate(async () => (await window.openPilot()).journal.pending()), undefined);
    assert.ok(requests.every(request => request.startsWith('GET ')));

    const pickup = await page.evaluate(() => window.scan('redeemFoodPickup'));
    const ticket = await page.evaluate(() => window.scan('validateEventTicket'));
    const sibling = await tab(browser);
    await sibling.evaluate(async () => { window.mountedSession = (await window.openPilot()).session; });
    await page.evaluate(() => window.mountPilot());
    const field = page.getByRole('textbox', { name: 'Private form' });
    await field.fill('unsaved');
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
    await field.waitFor({ state: 'hidden' });
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    assert.equal(await field.inputValue(), sessionId);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await sibling.waitForFunction(() => window.mountedSession.signal.aborted);
    await page.getByRole('button', { name: 'Retry sign-out' }).waitFor();
    assert.equal(await field.count(), 0);
    logoutOk = true;
    await page.getByRole('button', { name: 'Retry sign-out' }).click();
    await page.waitForURL(origin + '/partner');
    assert.deepEqual(signOuts, [sessionId, sessionId]);
    // After a fresh login the two assignments recover independently. A lost
    // response cannot cause a second scan or clear a different grant.
    sessionId = 'partner-c';
    const fresh = await tab(browser);
    expected = pickup;
    operation = 'redeemFoodPickup';
    outcome = 'PENDING';
    assert.equal(await fresh.evaluate(async () => (await window.openPilot()).journal.review()), 'PENDING');
    outcome = 'REJECTED';
    assert.equal(await fresh.evaluate(async () => {
      const port = await (await window.openPilot()).journal.partner();
      return port.acknowledgeRefusal!(port.pending!);
    }), true);
    expected = ticket;
    operation = 'validateEventTicket';
    outcome = 'CONFIRMED';
    assert.deepEqual(await fresh.evaluate(async () => {
      const { journal } = await window.openPilot('partner', 1);
      const port = await journal.partner();
      await port.resolve(port.pending!);
      return port.pending;
    }), { id: ticket, operation });
    assert.equal(await fresh.evaluate(async () => (await window.openPilot('partner', 1)).journal.pending()), undefined);
    assert.deepEqual(scans, [pickup, ticket]);
    assert.equal(await fresh.evaluate(() => localStorage.length + sessionStorage.length), 0);
  } finally {
    await browser.close();
  }
});

test('visitor refresh, confirmed revision and reconnect discard old input without adopting another login', async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  let current: ReturnType<typeof activeVisit> | ReturnType<typeof checkedOut> = activeVisit();
  let denied = false;
  const owner = current.sessionId;
  const checks: string[] = [];
  await serve(context, (route, path) => {
    if (path.pathname !== '/_pilot/visitor/context' || route.request().method() !== 'GET') return route.abort();
    checks.push(route.request().headers()['x-rmz-session-id']);
    if (denied) return route.fulfill({ status: 403 });
    return route.fulfill({ json: current, headers: { 'x-csrf-token': 'synthetic-token' } });
  });
  const page = await tab(context);
  await page.evaluate(() => window.mountPilot('visitor'));
  const field = page.getByRole('textbox', { name: 'Private form' });
  assert.equal(await field.inputValue(), 'EXPECTED');
  await field.fill('private draft');
  current = activeVisit(owner, 2);
  await page.evaluate(() => {
    const channel = new BroadcastChannel('rmz-visitor-access');
    channel.postMessage('refresh');
    channel.close();
  });
  await page.waitForFunction(() => document.querySelector('input')?.value === 'ARRIVED');
  await field.fill('second draft');
  assert.equal(await page.evaluate(() => {
    const previous = window.mountedSession;
    window.dispatchEvent(new Event('rmz-visitor-refresh'));
    return previous.signal.aborted;
  }), true);
  await page.waitForFunction(() => document.querySelector('input')?.value === 'ARRIVED');
  current = checkedOut(owner);
  assert.equal(await page.evaluate(() => window.mountedSession.revalidate()), false);
  await page.waitForFunction(() => document.querySelector('input')?.value === 'ORDER');
  await field.fill('discard on reconnect');
  await context.setOffline(true);
  await page.getByText(/You’re offline/).waitFor();
  assert.equal(await field.count(), 0);
  await context.setOffline(false);
  assert.equal(await field.inputValue(), 'ORDER');
  denied = true;
  assert.equal(await page.evaluate(() => window.mountedSession.revalidate()), false);
  await page.getByText(/Entry and visitor services are unavailable/).waitFor();
  assert.equal(await field.count(), 0);
  denied = false;
  current = activeVisit('replacement-guest');
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByText(/Your workspace is locked/).waitFor();
  assert.equal(await field.count(), 0);
  assert.ok(checks.length >= 8 && checks.slice(1).every(id => id === owner));
});

test('tenant code step-up uses one private POST and leaves no browser credential cache', async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const login = { portal: 'tenant', sessionId: 'tenant-session', mfaVerified: true, expiresAtMs: Date.now() + 600_000 };
  const rows = grants(login);
  const tenant = tenantContext(rows[0].authority, rows[0]);
  const authorities = rows.map(row => row.authority);
  const code = 'A'.repeat(43);
  const totp = '01234567';
  const privateValue = (text: string) => text.includes(totp) || text.includes(code);
  let posts = 0;
  let leaked = false;
  await serve(context, (route, path) => {
    const request = route.request();
    const headers = request.headers();
    leaked ||= privateValue(request.url()) || privateValue(JSON.stringify(headers));
    if (path.pathname === '/_pilot/tenant/context') return route.fulfill({
      json: { ...login, tenant, authorities, expiresAt: new Date(login.expiresAtMs).toISOString() },
      headers: { 'x-csrf-token': 'synthetic-csrf' },
    });
    if (path.pathname !== '/_auth/tenant/employer-code' || request.method() !== 'POST' ||
        headers['x-rmz-session-id'] !== login.sessionId || headers['x-csrf-token'] !== 'synthetic-csrf' ||
        request.postDataJSON().totp !== totp) return route.abort();
    posts++;
    return route.fulfill({ json: { code, version: 2, expiresAt: new Date(Date.now() + 60_000).toISOString() },
      headers: { 'cache-control': 'private, no-store' } });
  });
  const page = await tab(context);
  page.on('console', message => { leaked ||= privateValue(message.text()); });
  await page.evaluate(() => window.mountPilot('tenant'));
  await page.waitForFunction(() => !!window.mountedSession?.issueEmployerCode);
  const result = await page.evaluate(async totp => {
    const { issueEmployerCode, signal } = window.mountedSession;
    const input = { operationId: crypto.randomUUID(), totp };
    const issued = await issueEmployerCode!(input, signal);
    const refused = await issueEmployerCode!(input, signal).then(() => false, () => true);
    const rendered = document.body.innerText + JSON.stringify(window.mountedSession);
    return {
      received: issued.code === 'A'.repeat(43), refused,
      exposed: rendered.includes(totp) || rendered.includes(issued.code),
      stored: sessionStorage.length + localStorage.length + (await indexedDB.databases()).length + (await caches.keys()).length,
    };
  }, totp);
  assert.deepEqual(result, { received: true, refused: true, exposed: false, stored: 0 });
  assert.equal(posts, 1);
  assert.equal(leaked, false);
});

test('Tenant uses only its own encrypted slots and retains expired imports until matching support acceptance', async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const profile = await browser.newContext({ serviceWorkers: 'block' });
  const caseId = crypto.randomUUID();
  const lookups: string[] = [];
  let proof: object = { status: 'REJECTED' };
  let owner = 'pilot-administrator';
  const expiresAtMs = Date.now() + 600_000;
  await serve(profile, (route, path) => {
    const portal = path.pathname.split('/')[2];
    if (route.request().method() !== 'GET') return route.abort();
    if (path.pathname === '/_pilot/' + portal + '/context') {
      const login = { portal, expiresAtMs, sessionId: portal + '-session', mfaVerified: ['admin', 'tenant'].includes(portal) };
      const rows = grants(login);
      const tenant = portal === 'tenant' ? tenantContext(rows[0].authority, rows[0]) : undefined;
      const authorities = rows.map(row => portal === 'tenant' ? { ...row.authority, principal: owner } : row.authority);
      return route.fulfill({ json: { ...login, tenant, authorities, expiresAt: new Date(expiresAtMs).toISOString() },
        headers: { 'x-csrf-token': 'synthetic-csrf' } });
    }
    if (path.pathname !== '/_pilot/tenant/outcome') return route.abort();
    const operation = path.searchParams.get('operation');
    lookups.push(operation!);
    return route.fulfill({ json: { operation, id: path.searchParams.get('id'), ...proof } });
  });
  const page = await tab(profile);
  await page.evaluate(async () => {
    for (const [portal, operation] of [['customer', 'setConsentChoice'], ['partner', 'createPublication'],
      ['admin', 'decideVerification']] as const) {
      const { journal, session } = await window.openPilot(portal);
      await journal.portal.reserve(operation);
      session.close();
    }
    const { session } = await window.openPilot('tenant');
    for (const grant of session.authorities) {
      const { journal } = await session.tenant(grant);
      if (await journal.review() !== 'RESOLVED') throw new Error('Cross-portal submission');
      if (grant.resource === 'tower-a') await journal.portal.reserve('createServiceRequest');
    }
    session.close();
  });
  assert.deepEqual(lookups, []);
  await page.reload();
  proof = { status: 'PENDING' };
  assert.equal(await page.evaluate(async () => (await window.openPilot('tenant', 2)).journal.review()), 'PENDING');
  assert.deepEqual(lookups, ['createServiceRequest']);
  await page.evaluate(async () => {
    const { session, journal } = await window.openPilot('tenant');
    const now = Date.now;
    try {
      Date.now = () => now() - 86_400_001;
      await journal.portal.reserve('importEmployees');
    } finally { Date.now = now; session.close(); }
  });
  await page.reload();
  const check = () => page.evaluate(async () => {
    const { session, journal } = await window.openPilot('tenant');
    try { return await journal.review(); }
    catch { return 'INVALID'; }
    finally { session.close(); }
  });
  owner = 'another-principal';
  assert.equal(await check(), 'RESOLVED');
  assert.deepEqual(lookups, ['createServiceRequest']);
  owner = 'pilot-administrator';
  proof = { status: 'CONFIRMED' };
  assert.equal(await check(), 'INVALID');
  proof = { status: 'REJECTED' };
  assert.equal(await check(), 'PENDING');
  proof = { status: 'TRANSFERRED', caseId: 'invalid-case' };
  assert.equal(await check(), 'INVALID');
  proof = { status: 'PENDING', caseId };
  assert.equal(await check(), 'PENDING');
  proof = { status: 'TRANSFERRED', caseId };
  assert.equal(await check(), 'RESOLVED');
  assert.equal(await check(), 'RESOLVED');
  assert.deepEqual(lookups, ['createServiceRequest', ...Array(5).fill('importEmployees')]);
  assert.equal(await page.evaluate(async () => (await window.openPilot('tenant', 2)).journal.pending()
    .then(row => row?.operation)), 'createServiceRequest');
});
