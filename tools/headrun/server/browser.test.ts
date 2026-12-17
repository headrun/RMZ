import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';
import { operations } from '@rmz/contracts';
import { buildSync } from 'esbuild';
import { chromium } from 'playwright';
import { createAdminPasswordVerifier } from '../../../services/identity-and-tenancy/src/index.ts';
import { loadSite } from '../assets/index.ts';
import { withPilotCluster } from '../database/fixture.ts';
import { createCampusRuntime } from '../runtime/index.ts';
import { createHost, portals } from './host.ts';
import './tenant-recovery.browser.ts';

function otp(key: Buffer) {
  const step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = createHmac('sha256', key).update(step).digest();
  return String((digest.readUInt32BE(digest[31]! & 15) & 0x7fffffff) % 100000000).padStart(8, '0');
}

test('registered employee and nine portal sessions against the isolated SQL campus and exported apps', {timeout: 420000}, async () => {
  const chosen = process.env.PILOT_TEST_SLUGS?.split(',') ?? Object.keys(portals);
  assert.equal(chosen[0], 'customer');
  assert(chosen.every(p => Object.hasOwn(portals, p)));
  const directory = '.local/waves/headrun';
  const site = await loadSite(directory, chosen);
  const email = 'invited@example.invalid';
  const password = randomBytes(32).toString('base64url');
  const key = randomBytes(32);
  const token = randomBytes(32);
  const origin = 'http://127.0.0.1:38192';
  const script = buildSync({entryPoints:['tools/headrun/entry/client.ts'], bundle:true, write:false, platform:'browser'}).outputFiles[0];
  await withPilotCluster(async db => {
    let host: ReturnType<typeof createHost> | undefined;
    const runtime = await createCampusRuntime({
      admin:{ passwordVerifier: await createAdminPasswordVerifier(password), totpSecret:key },
      pool: db.pool, key: domain => createHmac('sha256', token).update(domain).digest(),
      bindDuty: (session, grantId, signal) => host ? host.auth.bindDuty(session, grantId, signal) : Promise.resolve(false),
      current: (s, signal) => host ? host.auth.currentBySessionId(s.sessionId, signal, s) : Promise.resolve(false),
    });
    const codes = new Map<string, string>();
    host = createHost({
      site, campus: runtime, loginScript: Buffer.from(script.contents), campusPhoto:readFileSync('packages/mobile-design-system/src/editorial/campus.png'),
      auth: {pool:db.auth, origin, secret:randomBytes(32).toString('hex'), email,
        sendCode:async entry => { assert.equal(entry.to, email); codes.set(entry.portal, entry.code); }},
    });
    const browser = await chromium.launch({headless:true});
    try {
      await host.app.listen({host:'127.0.0.1',port:38192});
      const profile = await browser.newContext({viewport:{width:1240,height:850},serviceWorkers:'block'});
      await profile.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const page = await profile.newPage();
      page.setDefaultTimeout(20_000);
      let lastStep = -1;
      let accessCase: string | undefined;
      let employeeCode: string | undefined;
      const bad: string[] = [];
      const issues = new Set<string>();
      page.on('pageerror', error => issues.add('runtime ' + error.message.slice(0,120)));
      page.on('response', response => {
        if (response.status() >= 400) issues.add(String(response.status()) + ' ' + new URL(response.url()).pathname.slice(0,100));
      });
      for (const slug of chosen) {
        issues.clear();
        const elevated = slug === 'admin' || slug === 'tenant';
        if (elevated && lastStep === Math.floor(Date.now() / 30_000)) await pause(30_100 - Date.now() % 30_000);
        await page.setViewportSize(slug === 'customer' || slug === 'visitor' ? {width:390,height:850} : {width:1240,height:850});
        await page.goto(origin + '/' + slug);
        await page.getByLabel('Work email').fill(email);
        await page.getByRole('button', {name:/Send (registration|sign-in) code/}).click();
        const code = page.getByLabel('Email code');
        await code.waitFor();
        assert(codes.has(slug), slug + ' missing test email');
        await code.fill(codes.get(slug)!);
        if (elevated) {
          await page.getByLabel('Portal password').fill(password);
          if (Date.now() % 30_000 > 26000) await pause(4100);
          await page.getByLabel('Authenticator code').fill(otp(key));
          lastStep = Math.floor(Date.now() / 30_000);
        }
        const start: Record<string, string> = {
          security: 'Sign in for shift', 'front-office': 'Sign in', 'delivery-runner': 'Sign in',
          facilities: 'Sign in for duty', 'parking-valet': 'Verify duty',
        };
        const verified = page.waitForResponse(r => r.url().endsWith('/' + slug + '/verify'));
        const loaded = page.waitForResponse(r => r.url().endsWith('/' + slug + '/context')).catch(() => null);
        await page.getByRole('button', {name:/Verify and/}).click();
        assert.equal((await verified).status(), 200, slug + ' rejected');
        if (start[slug]) await page.getByRole('button',{ name: start[slug], exact: true }).click();
        const session = await loaded;
        if (!session || session.status() !== 200) bad.push(slug + ' context');
        await page.waitForLoadState('networkidle', {timeout: 9000}).catch(() => {});
        await pause(600);
        const body = (await page.locator('body').innerText()).trim();
        const summary = body.replace(/\s+/g,' ').replace(/[0-9]{6,}/g,'…').slice(0,116);
        console.log(slug, session?.status(), summary, [...issues]);
        if (body.length < 25 || await page.locator('form#access').count() || /^something went wrong|application error|^unmatched route|session expired/i.test(body)
            || [...issues].some(i=>/^(runtime |5\d\d |404 )/.test(i))) bad.push(slug + ' rendered');
        await page.screenshot({path:directory + '/browser-' + slug + '.png'});
        if (slug === 'customer') {
          const action = (name: string) => page.getByRole('button', {name, exact: true});
          const dialog = page.getByRole('dialog');
          const closePanel = async () => {
            await page.keyboard.press('Escape');
            await dialog.waitFor({state: 'detached'});
          };
          const perform = async (label: string, operation: keyof typeof operations, id?: string) => {
            const route = operations[operation];
            const path = '/_pilot/customer' + (id ? route.path.replace('{id}', encodeURIComponent(id)) : route.path);
            const [response] = await Promise.all([
              page.waitForResponse(r => r.request().method() === route.method && new URL(r.url()).pathname === path), action(label).click(),
            ]);
            assert(response.ok(), operation + ' returned ' + response.status());
          };
          await action('Review privacy choices').click();
          await action('Indoor location, No choice yet · Notice 1').click();
          await perform('Decline', 'setConsentChoice', 'indoor-location');
          await dialog.getByText('Choice saved', { exact: true }).waitFor();
          await action('Back to choices').click();
          await action('Indoor location, Declined · Notice 1').waitFor();
          await closePanel();
          await page.reload();
          await action('Review privacy choices').click();
          await action('Indoor location, Declined · Notice 1').waitFor();
          await closePanel();
          await action('Notifications').click();
          await action('Alert settings').click();
          await action('Safety, Required').click();
          assert(await page.getByRole('switch', { name: 'Safety, In app' }).isDisabled());
          await action('All topics').click();
          await page.getByRole('button', { name: /^Order updates,/ }).click();
          await page.getByRole('switch', { name: 'Order updates, Email' }).click();
          await perform('Save changes', 'updateNotificationPreferences');
          await dialog.getByText('Alert settings saved').waitFor();
          await action('All topics').click();
          await action('Back').click();
          await action('Alert settings').waitFor();
          await closePanel();
          await perform('Show pass', 'issueCampusCredential');
          const symbol = page.getByTestId('campus-pass-qr').locator('path');
          await symbol.waitFor();
          assert(await symbol.getAttribute('d'));
          await closePanel();
          assert.equal(await symbol.count(), 0);
          for (const [label,operation] of [
            ['Map','listWayfindingLocations'], ['Book','listBookingSlots'], ['Food','listCampusOutlets'],
          ] as const) {
            await perform(label, operation);
            await closePanel();
          }
          await action('Invite').click();
          await action('Review invitation').click();
          await perform('Create invitation', 'createVisit');
          await closePanel();
          await page.getByRole('tab', {name:'Me', exact:true}).click();
          await page.getByRole('button', {name:/^Access review,/}).click();
          await perform('Request employer review', 'requestAccessReview');
          await dialog.getByText('Waiting for administrator review', {exact:true}).waitFor();
          const reference = await dialog.getByText(/^Reference /).innerText();
          accessCase = reference.replace(/^Reference /, '');
          assert(accessCase);
          await closePanel();
          assert.deepEqual([...issues], []);
        }
        if (slug === 'admin') {
          assert(accessCase);
          await page.getByRole('button', {name:'Approve ' + accessCase, exact:true}).click();
          await page.getByText(/The employee can check this decision in Customer/).waitFor();
          await page.goto(origin + '/customer');
          await page.getByRole('tab', {name:'Me', exact:true}).click();
          await page.getByRole('button', {name:/^Access review,/}).click();
          await page.getByText('Review approved', {exact:true}).waitFor();
          await page.getByText('Reference ' + accessCase, {exact:true}).waitFor();
          assert.deepEqual([...issues], []);
        }
        if (slug === 'tenant') {
          await page.getByRole('button', {name:'Issue employee code', exact:true}).click();
          if (lastStep === Math.floor(Date.now() / 30_000)) await pause(30_100 - Date.now() % 30_000);
          if (Date.now() % 30_000 > 26000) await pause(4100);
          await page.getByLabel('Fresh authenticator code').fill(otp(key));
          lastStep = Math.floor(Date.now() / 30_000);
          const [issued] = await Promise.all([
            page.waitForResponse(r => r.url().endsWith('/_auth/tenant/employer-code')),
            page.getByRole('button', {name:'Generate one-use code', exact:true}).click(),
          ]);
          assert.equal(issued.status(), 200);
          await page.getByRole('button', {name:'Reveal once', exact:true}).click();
          const display = page.getByRole('dialog').locator('code');
          await display.waitFor();
          employeeCode = await display.innerText();
          assert(/^[A-Za-z0-9_-]{43}$/.test(employeeCode), 'missing single-use code');
          await page.getByRole('button', {name:'Hide and finish', exact:true}).click();
          await display.waitFor({state:'hidden'});
          assert(!((await page.locator('body').innerText()).includes(employeeCode)));
          assert.deepEqual([...issues], []);
        }
      }
      await page.goto(origin);
      assert.equal(await page.locator('a[href^="/"]').count(), 10);
      await page.getByRole('button',{name:'Sign out of all portals'}).click();
      await page.getByLabel('Work email').waitFor();
      for (const slug of chosen) assert.equal((await profile.request.get(origin + '/_pilot/' + slug + '/context')).status(), 401);
      if (chosen.includes('tenant')) {
        assert(employeeCode);
        await page.goto(origin + '/customer');
        await page.getByRole('button', {name:'Use an employer code', exact:true}).click();
        await page.getByLabel('Employer code', {exact:true}).fill(employeeCode);
        const [grant] = await Promise.all([
          page.waitForResponse(r => r.url().endsWith('/_auth/customer/employer-code')),
          page.getByRole('button', {name:'Continue', exact:true}).click(),
        ]);
        assert.equal(grant.status(), 200);
        employeeCode = undefined;
        await page.getByRole('button', {name:'Show pass', exact:true}).waitFor();
        assert.equal((await profile.request.get(origin + '/_pilot/tenant/context')).status(), 401);
        await page.goto(origin);
        await page.getByRole('button',{name:'Sign out of all portals'}).click();
        await page.getByLabel('Work email').waitFor();
        assert.equal((await profile.request.get(origin + '/_pilot/customer/context')).status(), 401);
      }
      assert.deepEqual(bad, []);
    } finally {
      await browser.close();
      await host.app.close();
      await runtime.close();
    }
  });
});
