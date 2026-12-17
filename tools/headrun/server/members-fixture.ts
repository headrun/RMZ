import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { authenticator, fillSecret, register } from './member-actions.ts';
import { buildSync } from 'esbuild';
import { chromium, type Browser, type Locator, type Page } from 'playwright';
import { createAdminPasswordVerifier } from '../../../services/identity-and-tenancy/src/index.ts';
import { loadSite } from '../assets/index.ts';
import { parseContext, type PilotContext } from '../client/context.ts';
import { withPilotCluster } from '../database/fixture.ts';
import { createCampusRuntime } from '../runtime/index.ts';
import { staffDirectory } from '../staff/index.ts';
import { createHost, portals } from './host.ts';

type Slug = keyof typeof portals;
type Cluster = Parameters<Parameters<typeof withPilotCluster>[0]>[0];
export type Fixture = {
  origin: string;
  db: Pick<Cluster, 'inspect'>;
  open(slug: Slug): Promise<Page>;
  admin(): Promise<Page>;
  tenant(): Promise<Page>;
  employee(admin: Page, email?: string): Promise<Page>;
  context(page: Page, slug: Slug): Promise<PilotContext>;
  requestCode(page: Page, slug: Slug, email: string): Promise<string>;
  fillSecret(field: Locator, value: string): Promise<void>;
  freshMfa(field: Locator): Promise<void>;
};

/** Use verified local exports, an isolated PostgreSQL cluster and in-memory mailboxes only. */
export async function withMemberBrowser(
  { port, slugs }: { port: number; slugs: readonly Slug[] },
  run: (fixture: Fixture) => Promise<void>,
) {
  assert.equal(process.env.NODE_ENV, 'test');
  const site = await loadSite('.local/waves/headrun', slugs);
  const loginScript = buildSync({
    entryPoints: ['tools/headrun/entry/client.ts'], bundle: true, write: false, platform: 'browser',
  }).outputFiles[0];
  const origin = 'http://127.0.0.1:' + port;
  const invited = 'invited@example.invalid';
  const password = randomBytes(32).toString('base64url');
  const totpSecret = randomBytes(32);
  const freshMfa = authenticator(totpSecret);
  const tenantPassword = randomBytes(32).toString('base64url');
  const firstAdministrator = slugs.includes('tenant') ? {
    uid: randomUUID(), grantId: randomUUID(), workEmail: 'synthetic-nominee@headrun.com',
    registrationRef: randomUUID(), firstAdminRef: randomUUID(),
    totpSecret: randomBytes(32), passwordVerifier: await createAdminPasswordVerifier(tenantPassword),
  } : undefined;
  const key = randomBytes(32);
  await withPilotCluster(async db => {
    let host: ReturnType<typeof createHost> | undefined;
    let browser: Browser | undefined;
    const campus = await createCampusRuntime({
      firstAdministrator, memberDomain: 'headrun.com',
      staffDirectory: (rows, signal) => staffDirectory(db.auth, rows, signal),
      admin: { passwordVerifier: await createAdminPasswordVerifier(password), totpSecret },
      pool: db.pool, key: domain => createHmac('sha256', key).update(domain).digest(),
      bindDuty: (s, grant, signal) => host ? host.auth.bindDuty(s, grant, signal) : Promise.resolve(false),
      current: (s, signal) => host ? host.auth.currentBySessionId(s.sessionId, signal, s) : Promise.resolve(false),
    });
    const codes = new Map<string, string>();
    const issues: string[] = [];
    try {
      host = createHost({
        site, campus, loginScript: Buffer.from(loginScript.contents),
        campusPhoto: readFileSync('packages/mobile-design-system/src/editorial/campus.png'),
        auth: {
          pool: db.auth, origin, secret: randomBytes(32).toString('hex'), email: invited,
          memberDomain: 'headrun.com', staffEnabled: true, firstAdministratorEmail: firstAdministrator?.workEmail,
          sendCode: async ({ portal, to, code }) => {
            const mailbox = portal + '/' + to;
            if (codes.has(mailbox)) issues.push('Duplicate delivery');
            codes.set(mailbox, code);
          },
        },
      });
      await host.app.listen({ host: '127.0.0.1', port });
      browser = await chromium.launch({ headless: true });
      const open: Fixture['open'] = async slug => {
        assert(browser && slugs.includes(slug));
        const profile = await browser.newContext({
          serviceWorkers: 'block',
          viewport: slug === 'customer' ? { width: 390, height: 844 } : { width: 1280, height: 900 },
        });
        await profile.route(url => url.origin !== origin, route => {
          issues.push('Unexpected non-local request');
          return route.abort();
        });
        const page = await profile.newPage();
        page.setDefaultTimeout(20_000);
        page.on('pageerror', error => issues.push(slug + ' ' + error.name));
        page.on('response', r => {
          if (r.status() >= 500) issues.push(slug + ' HTTP ' + r.status());
        });
        await page.goto(origin + '/' + slug);
        return page;
      };
      const requestCode: Fixture['requestCode'] = async (page, slug, address) => {
        const mailbox = slug + '/' + address;
        assert(!codes.has(mailbox), 'Unexpected prior delivery');
        await fillSecret(page.getByLabel('Work email'), address);
        const [accepted] = await Promise.all([
          page.waitForResponse(origin + '/_auth/' + slug + '/request'),
          page.getByRole('button', { name: /Send (registration|sign-in) code/ }).click(),
        ]);
        assert.equal(accepted.status(), 202);
        await page.getByLabel('Email code').waitFor();
        const code = codes.get(mailbox);
        codes.delete(mailbox);
        assert(code, slug + ' mailbox was empty');
        return code;
      };
      // The invitation must be registered once before it can enter an MFA
      // portal. Retire the Customer session and never share its cookies.
      const invitation = await open('customer');
      await fillSecret(invitation.getByLabel('Email code'), await requestCode(invitation, 'customer', invited));
      const [registered] = await Promise.all([
        invitation.waitForResponse(origin + '/_pilot/customer/context'),
        invitation.getByRole('button', { name: 'Verify and register', exact: true }).click(),
      ]);
      assert.equal(registered.status(), 200);
      assert(!parseContext('customer', await registered.json()).member);
      await invitation.goto(origin);
      await invitation.getByRole('button', { name: 'Sign out of all portals', exact: true }).click();
      await invitation.getByLabel('Work email').waitFor();
      assert.equal((await invitation.request.get(origin + '/_pilot/customer/context')).status(), 401);
      await invitation.context().close();
      const elevated = async (slug: 'admin' | 'tenant') => {
        const page = await open(slug);
        const nominee = slug === 'tenant' ? firstAdministrator : undefined;
        const code = await requestCode(page, slug, nominee?.workEmail ?? invited);
        await fillSecret(page.getByLabel('Email code'), code);
        await fillSecret(page.getByLabel('Portal password'), nominee ? tenantPassword : password);
        const mfa = nominee ? authenticator(nominee.totpSecret) : freshMfa;
        await mfa(page.getByLabel('Authenticator code'));
        const [verified, loaded] = await Promise.all([
          page.waitForResponse(origin + '/_auth/' + slug + '/verify'),
          page.waitForResponse(origin + '/_pilot/' + slug + '/context'),
          page.getByRole('button', { name: 'Verify and sign in', exact: true }).click(),
        ]);
        assert.equal(verified.status(), 200, slug + ' MFA');
        assert.equal(loaded.status(), 200);
        const ctx = parseContext(slug, await loaded.json());
        assert(ctx.mfaVerified && ctx.authorities.some(a => a.role === portals[slug]));
        if (nominee) assert(ctx.authorities.every(a => a.principal === nominee.uid));
        return page;
      };
      await run({
        origin, db: { inspect: db.inspect }, open, requestCode, fillSecret, freshMfa,
        admin: () => elevated('admin'), tenant: () => elevated('tenant'),
        employee: (admin, email = 'member@headrun.com') => register(admin, email, { origin, open, requestCode }),
        async context(page, slug) {
          const response = await page.request.get(origin + '/_pilot/' + slug + '/context');
          assert.equal(response.status(), 200, slug + ' context');
          return parseContext(slug, await response.json());
        },
      });
      assert.equal(codes.size, 0, 'Unexpected delivery');
      assert.deepEqual(issues, []);
    } finally {
      codes.clear();
      try { await browser?.close(); }
      finally {
        try { await host?.app.close(); }
        finally { await campus.close(); }
      }
    }
  });
}
