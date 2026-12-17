import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { operations } from '@rmz/contracts';
import { importReview } from '@rmz/contracts/identity-and-tenancy';
import { buildSync } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { createAdminPasswordVerifier } from '../../../services/identity-and-tenancy/src/index.ts';
import { loadSite } from '../assets/index.ts';
import { parseContext } from '../client/context.ts';
import { withPilotCluster } from '../database/fixture.ts';
import { createCampusRuntime } from '../runtime/index.ts';
import { createHost } from './host.ts';
import { authenticator, fillSecret } from './member-actions.ts';

const action = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const importPath = '/_pilot/tenant' + operations.importEmployees.path;
const hostName = '127.0.0.1';

// The auth fixture needs the exact loopback origin before Fastify starts.
async function loopbackPort() {
  const server = createServer();
  server.listen(0, hostName);
  await once(server, 'listening');
  const address = server.address();
  server.close();
  await once(server, 'close');
  assert(address && typeof address === 'object');
  return address.port;
}

async function evidence(page: Page, name: string) {
  const directory = process.env.PILOT_RECOVERY_EVIDENCE;
  if (!directory) return;
  await page.screenshot({
    path: join(directory, name + '.png'), fullPage: true,
    maskColor: 'slategray',
    mask: [page.getByText(/^Batch reference · /), page.locator('strong').filter({ hasText: /^[a-f0-9]{8}-/i })],
  });
}

async function review(page: Page, expectedBatch: string, reopened: boolean) {
  await page.getByRole('heading', { name: 'Review batch', exact: true }).waitFor();
  const batch = await page.getByText(/^Batch reference · /).innerText();
  assert(batch === 'Batch reference · ' + expectedBatch, 'Wrong review batch');
  for (const [name, value] of [['Ready', '1'], ['Issues', '0']]) {
    const metric = page.locator('dl > div').filter({ has: page.getByText(name, { exact: true }) });
    assert.equal(await metric.locator('dd').innerText(), value);
  }
  const stop = action(page, reopened ? 'Confirm batch (1)' : 'Queue 1 invitation');
  await stop.waitFor();
  assert(await stop.isEnabled());
  if (reopened) assert.equal(await action(page, 'Queue 1 invitation').count(), 0);
}

async function oneEmployee(page: Page) {
  await page.getByRole('link', { name: 'Onboarding', exact: true }).click();
  await action(page, 'One employee').click();
  const number = 'MIRA-' + randomBytes(6).toString('hex');
  await page.getByLabel('Employee number').fill(number);
  await page.getByLabel('Full name').fill('Mira Rao');
  await page.getByLabel('Work email').fill(number.toLowerCase() + '@example.invalid');
  await action(page, 'Review employee').click();
}

async function unconfirmed(page: Page, id: string) {
  await page.getByRole('heading', { name: 'Check the last submission', exact: true }).waitFor();
  const text = await page.locator('body').innerText();
  assert(id && !text.includes(id) && text.includes(id.slice(-8)));
  assert(!/Mira Rao|Campus team|One employee|Review employee/.test(text));
  assert.equal(await page.locator('form').count(), 0);
  assert(await action(page, 'Check original status').isEnabled());
}

// Use the actual browser's current session. A malformed or unauthorized
// escalation must never open a case, accept custody or return protected data.
async function negativeRoutes(page: Page, origin: string, id: string) {
  const response = await page.request.get(origin + '/_pilot/tenant/context');
  assert.equal(response.status(), 200);
  const context = parseContext('tenant', await response.json());
  const csrf = response.headers()['x-csrf-token'];
  const primary = context.authorities.find(a => a.resource === 'headrun');
  const secondary = context.authorities.find(a => a.resource === 'tower-a');
  assert(csrf && primary && secondary && context.mfaVerified);
  const request = { operation: 'importEmployees', id };
  const handover = { caseId: id };
  async function reject(status: number, data?: object, grant = primary!.grantId, token = csrf, portal = 'tenant') {
    const result = await page.request.fetch(origin + '/_pilot/' + portal + '/import-reviews', {
      method: data ? 'POST' : 'GET', maxRedirects: 0, data,
      headers: { origin, 'x-rmz-grant-id': grant, 'x-rmz-session-id': context.sessionId,
        ...(token && { 'x-csrf-token': token }) },
    }).catch(() => { throw new Error('Case route did not respond'); });
    assert.equal(result.status(), status);
    const body = await result.json();
    assert(body.ok === false && Object.keys(body).length === 1);
  }
  await reject(403);
  await reject(400, handover);
  await reject(401, handover, primary.grantId, csrf, 'admin');
  await reject(401, request, primary.grantId, '');
  await reject(403, request, secondary.grantId);
  await reject(403, request, 'stale-tenant-grant');
  await reject(400, { ...request, operation: 'confirmEmployeeImport' });
  await reject(400, { ...request, id: id.slice(-8) });
}

test('Tenant import across fresh MFA, audited handover, one-employee review and lost reply', { timeout: 180_000 }, async t => {
  assert.equal(process.env.NODE_ENV, 'test');
  const directory = process.env.PILOT_RECOVERY_DIRECTORY ?? '.local/waves/headrun';
  const site = await loadSite(directory, ['customer', 'tenant', 'admin']);
  const script = buildSync({
    entryPoints: ['tools/headrun/entry/client.ts'], bundle: true, write: false, platform: 'browser',
  }).outputFiles[0];
  const email = 'invited@example.invalid';
  const password = randomBytes(32).toString('base64url');
  const totpSecret = randomBytes(32);
  const freshMfa = authenticator(totpSecret);
  const token = randomBytes(32);
  await withPilotCluster(async db => {
    let host: ReturnType<typeof createHost> | undefined;
    let browser: Browser | undefined;
    const campus = await createCampusRuntime({
      admin: { passwordVerifier: await createAdminPasswordVerifier(password), totpSecret },
      pool: db.pool, key: domain => createHmac('sha256', token).update(domain).digest(),
      bindDuty: (s, grant, signal) => host ? host.auth.bindDuty(s, grant, signal) : Promise.resolve(false),
      current: (s, signal) => host ? host.auth.currentBySessionId(s.sessionId, signal, s) : Promise.resolve(false),
    });
    const codes = new Map<string, string>();
    try {
      const port = await loopbackPort();
      const origin = 'http://' + hostName + ':' + port;
      host = createHost({
        site, campus, loginScript: Buffer.from(script.contents),
        campusPhoto: readFileSync('packages/mobile-design-system/src/editorial/campus.png'),
        auth: { pool: db.auth, origin, secret: randomBytes(32).toString('hex'), email,
          sendCode: async entry => { assert(entry.to === email); codes.set(entry.portal, entry.code); } },
      });
      await host.app.listen({ host: hostName, port });
      browser = await chromium.launch({ headless: true });
      const profile = await browser.newContext({ serviceWorkers: 'block' });
      profile.setDefaultTimeout(15_000);
      const errors: string[] = [];
      profile.on('weberror', event => errors.push(event.error().name));
      let attempts = 0;
      let refused = '';
      let next: 'review' | 'refuse' | 'lose' | undefined;
      const ids = new Set<string>();
      let lostBatch = '';
      let lostId = '';
      let unavailableRead = false;
      await profile.route('**/*', async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin !== origin) {
          errors.push('Non-local request');
          return route.abort();
        }
        if (request.method() === 'GET' && lostBatch && !unavailableRead &&
            url.pathname === '/_pilot/tenant' + operations.getEmployeeImport.path.replace('{id}', lostBatch)) {
          unavailableRead = true;
          return route.fulfill({ status: 503, json: { ok: false } });
        }
        if (request.method() === 'POST' && url.pathname === importPath) {
          attempts++;
          const id = request.headers()['idempotency-key'];
          const mode = next;
          next = undefined;
          if (!mode || !id || ids.has(id)) {
            errors.push('Unexpected import or replay');
            return route.abort();
          }
          ids.add(id);
          if (mode === 'refuse') {
            refused = id;
            return route.fulfill({ status: 403, json: { ok: false } });
          }
          if (mode === 'lose') {
            // Let the real service commit, then drop the reply before the browser receives it.
            lostId = id;
            const saved = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
            const output = operations.importEmployees.output.safeParse(await saved.json());
            if (saved.ok() && output.success) lostBatch = output.data.importId;
            else errors.push('No committed review to recover');
            return route.abort('connectionreset');
          }
        }
        if (request.method() === 'POST' && url.pathname.endsWith('/confirm')) {
          errors.push('Unexpected invitation confirmation');
          return route.abort();
        }
        return route.continue();
      });
      const page = await profile.newPage();
      async function prepare(slug: 'customer' | 'tenant' | 'admin') {
        await page.goto(origin + '/' + slug);
        await fillSecret(page.getByLabel('Work email'), email);
        await page.getByRole('button', { name: /Send (registration|sign-in) code/ }).click();
        await page.getByLabel('Email code').waitFor();
        const code = codes.get(slug);
        codes.delete(slug);
        assert(code, slug + ' mailbox was empty');
        await fillSecret(page.getByLabel('Email code'), code);
        if (slug !== 'customer') {
          await fillSecret(page.getByLabel('Portal password'), password);
          await freshMfa(page.getByLabel('Authenticator code'));
        }
      }
      async function verify(slug: 'customer' | 'tenant' | 'admin') {
        const [verified, loaded] = await Promise.all([
          page.waitForResponse(origin + '/_auth/' + slug + '/verify'),
          page.waitForResponse(origin + '/_pilot/' + slug + '/context'),
          page.getByRole('button', { name: /Verify and/ }).click(),
        ]);
        assert.equal(verified.status(), 200);
        assert.equal(loaded.status(), 200);
        const context = parseContext(slug, await loaded.json());
        if (slug === 'tenant') assert(context.mfaVerified && context.authorities.some(a =>
          a.role === 'tenant-admin' && a.tenant === 'headrun' && a.campus === 'headrun-pilot' && a.resource === 'headrun'));
        if (slug === 'admin') assert(context.mfaVerified && context.authorities.some(a =>
          a.role === 'site-admin' && a.tenant === 'headrun' && a.campus === 'headrun-pilot'));
        return context.sessionId;
      }
      const sql = db.inspect('identity-and-tenancy');
      async function effects(expected: number) {
        const { rows: [counts] } = await sql.query(`
          SELECT count(*) FILTER (WHERE collection='batches')::int AS batches,
                 count(*) FILTER (WHERE collection='importRows')::int AS entries,
                 count(*) FILTER (WHERE collection='invitations')::int AS invitations,
                 (SELECT count(*)::int FROM idempotency WHERE operation='importEmployees') AS receipts,
                 (SELECT count(*)::int FROM idempotency WHERE operation='confirmEmployeeImport') AS confirmations
          FROM rmz_records WHERE tenant_id='headrun' AND campus_id='headrun-pilot'`);
        assert.deepEqual(counts, { batches: expected, entries: expected, receipts: expected, invitations: 0, confirmations: 0 });
        assert.deepEqual(errors, []);
      }
      async function missingReceipt() {
        assert(refused);
        const result = await sql.query("SELECT 1 FROM idempotency WHERE operation='importEmployees' AND operation_id=$1", [refused]);
        assert.equal(result.rowCount, 0);
      }
      async function outcome(tab: Page, id: string, navigate: () => Promise<unknown>) {
        const [lookup] = await Promise.all([
          tab.waitForResponse(r => new URL(r.url()).pathname === '/_pilot/tenant/outcome'),
          navigate(),
        ]);
        const url = new URL(lookup.url());
        assert.equal(lookup.status(), 200);
        assert(url.searchParams.get('id') === id && url.searchParams.get('operation') === 'importEmployees');
        const proof = importReview.outcome.safeParse(await lookup.json());
        assert(proof.success && proof.data.id === id);
        return proof.data;
      }
      async function pending(tab: Page, navigate: () => Promise<unknown>, caseId?: string) {
        const proof = await outcome(tab, refused, navigate);
        assert(proof.status === 'PENDING' && proof.caseId === caseId);
        await tab.getByRole('heading', { name: 'Check pending submissions', exact: true }).waitFor();
        await tab.getByRole('heading', { name: 'Employee import', exact: true }).waitFor();
        const status = tab.getByRole('status').filter({ hasText: /Reference ending in/ });
        await status.waitFor();
        const description = await status.innerText();
        assert(description.includes(refused.slice(-8)) && (!caseId || description.includes(caseId)));
        const body = await tab.locator('body').innerText();
        assert(!body.includes(refused) && !/Mira Rao|@example.invalid|Campus team|Review employee/.test(body));
        const check = action(tab, 'Check original status');
        const statusId = await status.getAttribute('id');
        assert(statusId && await check.isEnabled() && await check.getAttribute('aria-describedby') === statusId);
        assert.equal(await action(tab, 'Request support').count(), caseId ? 0 : 1);
        assert.equal(await tab.getByRole('link', { name: 'Onboarding' }).count(), 0);
        assert.equal(await action(tab, 'One employee').count(), 0);
        assert.equal(attempts, 1);
        await missingReceipt();
        await effects(0);
      }
      async function audit(caseId: string, accepted: boolean) {
        const result = await sql.query(`
          SELECT action, after_state FROM audit WHERE request_id=$1 AND outcome='ALLOWED'
            AND reason='PENDING' AND tenant_id='headrun' AND campus_id='headrun-pilot' ORDER BY action`, [caseId]);
        const request = { action: 'identity-and-tenancy.requestImportReview', after_state: 'REQUESTED' };
        const transfer = { action: 'identity-and-tenancy.acceptImportReview', after_state: 'TRANSFERRED' };
        assert.deepEqual(result.rows, accepted ? [transfer, request] : [request]);
        const cases = await sql.query(`SELECT 1 FROM rmz_records WHERE collection='importReviewCases'
          AND tenant_id='headrun' AND campus_id='headrun-pilot'`);
        assert.equal(cases.rowCount, 1);
      }
      await prepare('customer');
      await verify('customer');
      await prepare('tenant');
      const initial = await verify('tenant');
      next = 'refuse';
      const [denied] = await Promise.all([page.waitForResponse(origin + importPath), oneEmployee(page)]);
      assert.equal(denied.status(), 403);
      await unconfirmed(page, refused);
      await missingReceipt();
      await pending(page, () => page.reload());
      await evidence(page, 'tenant-pending');
      await pending(page, () => action(page, 'Check original status').click());
      await page.locator('button:focus').filter({ hasText: 'Check original status' }).waitFor();
      t.diagnostic('Import refused before dispatch. Reload and retry returned PENDING for the same reference, no receipt.');
      await page.goto(origin);
      await action(page, 'Sign out of all portals').click();
      await page.getByLabel('Work email').waitFor();
      assert.equal((await page.request.get(origin + '/_pilot/tenant/context')).status(), 401);
      await prepare('tenant');
      await pending(page, async () => { assert(await verify('tenant') !== initial); });
      const tab = await profile.newPage();
      await pending(tab, () => tab.goto(origin + '/tenant'));
      t.diagnostic('Fresh MFA and a second tab returned PENDING. One import attempt, no repeat effects.');

      await negativeRoutes(tab, origin, refused);
      assert.equal((await sql.query("SELECT 1 FROM rmz_records WHERE collection='importReviewCases'")).rowCount, 0);
      const allowed = await sql.query(`SELECT 1 FROM audit WHERE outcome='ALLOWED'
        AND action IN ('identity-and-tenancy.requestImportReview', 'identity-and-tenancy.acceptImportReview')`);
      assert.equal(allowed.rowCount, 0);
      await effects(0);
      t.diagnostic('Tenant list and handover, missing CSRF, stale or secondary grants and invalid case inputs denied.');
      const [opened] = await Promise.all([
        tab.waitForResponse(origin + '/_pilot/tenant/import-reviews'), action(tab, 'Request support').click(),
      ]);
      assert.equal(opened.status(), 200);
      const requested = importReview.requested.safeParse(await opened.json());
      assert(requested.success && requested.data.id === refused);
      const { caseId } = requested.data;
      assert(caseId !== refused);
      await tab.getByRole('status').filter({ hasText: 'Support case' }).waitFor();
      await audit(caseId, false);
      await pending(tab, () => tab.reload(), caseId);
      await evidence(tab, 'tenant-case-open');

      await prepare('admin');
      await verify('admin');
      const adminCases = origin + '/_pilot/admin/import-reviews';
      const [listed] = await Promise.all([
        page.waitForResponse(adminCases), action(page, 'Review import cases').click(),
      ]);
      assert.equal(listed.status(), 200);
      const queue = importReview.queue.safeParse(await listed.json());
      assert(queue.success && queue.data.cases.length === 1);
      const [entry] = queue.data.cases;
      assert(entry.caseId === caseId && entry.suffix === refused.slice(-8) && entry.receipt === 'PENDING');
      const group = page.getByRole('group', { name: /^Import case / });
      await group.waitFor();
      await page.getByText(/responsibility for the review only/).waitFor();
      assert(await group.getAttribute('aria-label') === 'Import case ' + caseId);
      assert(!(await group.innerText()).includes(refused));
      const [accepted] = await Promise.all([
        page.waitForResponse(adminCases), group.getByRole('button', { name: 'Accept handover', exact: true }).click(),
      ]);
      assert.equal(accepted.status(), 200);
      const handover = importReview.handover.safeParse(await accepted.json());
      assert(handover.success && handover.data.caseId === caseId);
      await page.getByText(/^Handover accepted\./).waitFor();
      await audit(caseId, true);
      await tab.bringToFront();
      const proof = await outcome(tab, refused, () => action(tab, 'Check original status').click());
      assert(proof.status === 'TRANSFERRED' && proof.caseId === caseId);
      const notice = tab.getByRole('status').filter({ hasText: /transferred to campus support/ });
      await notice.waitFor();
      assert((await notice.innerText()).includes(caseId));
      await action(tab, 'One employee').waitFor();
      await evidence(tab, 'tenant-transferred');
      await missingReceipt();
      await effects(0);
      assert.equal(attempts, 1);
      t.diagnostic('One durable case, two audited decisions. Only accepted handover unlocked the workspace.');

      next = 'review';
      const [saved] = await Promise.all([tab.waitForResponse(origin + importPath), oneEmployee(tab)]);
      assert.equal(saved.status(), 200);
      const batch = operations.importEmployees.output.safeParse(await saved.json());
      assert(batch.success && batch.data.state === 'REVIEW' && batch.data.ready === 1 && batch.data.issues === 0);
      await review(tab, batch.data.importId, false);
      await evidence(tab, 'tenant-review');
      await tab.reload();
      await action(tab, 'One employee').waitFor();
      assert.equal(attempts, 2);
      await effects(1);
      t.diagnostic('One employee, 1 ready and 0 issues. Reload kept one batch and zero invitations.');

      next = 'lose';
      await Promise.all([
        tab.waitForEvent('requestfailed', r => r.method() === 'POST' && new URL(r.url()).pathname === importPath),
        oneEmployee(tab),
      ]);
      await unconfirmed(tab, lostId);
      assert(lostId && lostBatch && lostBatch !== batch.data.importId);
      await effects(2);
      const confirmed = await outcome(tab, lostId, () => tab.reload());
      assert(confirmed.status === 'CONFIRMED' && confirmed.importRef === lostBatch);
      const warning = tab.getByRole('alert').filter({ hasText: 'Do not submit another import' });
      await warning.waitFor();
      assert(unavailableRead);
      await tab.locator('button:focus').filter({ hasText: 'Reload batch' }).waitFor();
      const reload = action(tab, 'Reload batch');
      const warningId = await warning.getAttribute('id');
      assert(warningId && await reload.isEnabled() && await reload.getAttribute('aria-describedby') === warningId);
      assert(!/Mira Rao|Campus team|One employee|Queue 1 invitation/.test(await tab.locator('body').innerText()));
      await evidence(tab, 'tenant-interrupted-read');
      await effects(2);
      const retried = await outcome(tab, lostId, () => tab.reload());
      assert(retried.status === 'CONFIRMED' && retried.importRef === lostBatch);
      await review(tab, lostBatch, true);
      await evidence(tab, 'tenant-recovered');
      await tab.reload();
      await action(tab, 'One employee').waitFor();
      await missingReceipt();
      await audit(caseId, true);
      await effects(2);
      assert.equal(attempts, 3);
      t.diagnostic('Dropped a committed reply and failed the first read. Reload reopened the exact batch without replay.');
    } finally {
      codes.clear();
      try { await browser?.close(); }
      finally {
        try { await host?.app.close(); }
        finally { await campus.close(); }
      }
    }
  });
});
