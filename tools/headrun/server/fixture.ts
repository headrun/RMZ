import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { buildSync } from 'esbuild';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { createAdminPasswordVerifier } from '../../../services/identity-and-tenancy/src/index.ts';
import { loadSite } from '../assets/index.ts';
import { parseContext, type PilotContext } from '../client/context.ts';
import { withPilotCluster } from '../database/fixture.ts';
import { createCampusRuntime } from '../runtime/index.ts';
import { createHost, portals } from './host.ts';

type Portal = Exclude<keyof typeof portals, 'admin' | 'tenant'>;
const startDuty: Partial<Record<Portal, string>> = {
  security: 'Sign in for shift', 'front-office': 'Sign in', 'delivery-runner': 'Sign in',
  facilities: 'Sign in for duty', 'parking-valet': 'Verify duty',
};
const duties = {
  valet: { portal: 'parking-valet', label: 'Valet', role: 'valet' },
  'lobby-manager': { portal: 'front-office', label: 'Lobby manager', role: 'lobby-manager' },
  'runner-b': { portal: 'delivery-runner', label: 'Runner B', role: 'runner' },
} as const;
type Cluster = Parameters<Parameters<typeof withPilotCluster>[0]>[0];
type Fixture = {
  origin: string;
  db: Pick<Cluster, 'inspect'>;
  issues: readonly string[];
  httpErrors: readonly { slug: Portal; status: number; path: string }[];
  login(slug: Portal, profile?: BrowserContext, duty?: keyof typeof duties): Promise<{ page: Page; ctx: PilotContext }>;
};

/** Serve verified exports on loopback. Only the synthetic invitation mailbox is captured. */
export async function withPilotBrowser(
  { port, slugs }: { port: number; slugs: readonly Portal[] },
  run: (fixture: Fixture) => Promise<void>,
) {
  assert.equal(process.env.NODE_ENV, 'test');
  const site = await loadSite('.local/waves/headrun', slugs);
  const loginScript = buildSync({
    entryPoints: ['tools/headrun/entry/client.ts'], bundle: true, write: false, platform: 'browser',
  }).outputFiles[0];
  const origin = 'http://127.0.0.1:' + port;
  const email = 'invited@example.invalid';
  const key = randomBytes(32);
  await withPilotCluster(async db => {
    let host: ReturnType<typeof createHost> | undefined;
    let browser: Browser | undefined;
    const runtime = await createCampusRuntime({
      admin: { passwordVerifier: await createAdminPasswordVerifier(randomBytes(32).toString('base64url')),
        totpSecret: randomBytes(32) },
      pool: db.pool, key: domain => createHmac('sha256', key).update(domain).digest(),
      bindDuty: (s, grant, signal) => host ? host.auth.bindDuty(s, grant, signal) : Promise.resolve(false),
      current: (s, signal) => host ? host.auth.currentBySessionId(s.sessionId, signal, s) : Promise.resolve(false),
    });
    const codes = new Map<string, string>();
    try {
      host = createHost({
        site, campus: runtime, loginScript: Buffer.from(loginScript.contents),
        campusPhoto: readFileSync('packages/mobile-design-system/src/editorial/campus.png'),
        auth: { pool: db.auth, origin, secret: randomBytes(32).toString('hex'), email,
          sendCode: async entry => { assert.equal(entry.to, email); codes.set(entry.portal, entry.code); } },
      });
      await host.app.listen({ host: '127.0.0.1', port });
      browser = await chromium.launch({ headless: true });
      const issues: string[] = [];
      const httpErrors: { slug: Portal; status: number; path: string }[] = [];
      const profiles = new Set<BrowserContext>();
      const login: Fixture['login'] = async (slug, profile, duty = slug === 'parking-valet' ? 'valet' : undefined) => {
        assert(slugs.includes(slug));
        const selection = duty && duties[duty];
        if (selection) assert.equal(selection.portal, slug);
        // Sessions are isolated unless the scenario needs same-browser notifications.
        if (profile) assert(profiles.has(profile));
        else {
          assert(browser);
          profile = await browser.newContext({ serviceWorkers: 'block' });
          profiles.add(profile);
          await profile.route(url => url.origin !== origin, route => {
            issues.push('Unexpected non-local request');
            return route.abort();
          });
        }
        const page = await profile.newPage();
        page.setDefaultTimeout(20_000);
        await page.setViewportSize(slug === 'customer' || slug === 'visitor'
          ? { width: 390, height: 844 } : { width: 1280, height: 900 });
        page.on('pageerror', error => issues.push(slug + ' ' + error.name));
        page.on('response', response => {
          const status = response.status();
          if (status >= 400) httpErrors.push({ slug, status, path: new URL(response.url()).pathname });
        });
        await page.goto(origin + '/' + slug);
        await page.getByLabel('Work email').fill(email);
        await page.getByRole('button', { name: /Send (registration|sign-in) code/ }).click();
        const field = page.getByLabel('Email code');
        await field.waitFor();
        const code = codes.get(slug);
        codes.delete(slug);
        assert(code, slug + ' mailbox was empty');
        // Playwright includes the entered value in its fill failure diagnostics.
        await field.fill(code).catch(() => { throw new Error(slug + ' could not enter the invitation code'); });
        const [verified, loaded] = await Promise.all([
          page.waitForResponse(origin + '/_auth/' + slug + '/verify'),
          page.waitForResponse(origin + '/_pilot/' + slug + '/context'),
          page.getByRole('button', { name: /Verify and/ }).click().then(async () => {
            if (selection) await page.getByRole('button', { name: selection.label, exact: true }).click();
            const start = startDuty[slug];
            if (start) await page.getByRole('button', { name: start, exact: true }).click();
          }),
        ]);
        assert.equal(verified.status(), 200, slug + ' verification');
        assert.equal(loaded.status(), 200, slug + ' context');
        const ctx = parseContext(slug, await loaded.json());
        const role = selection?.role ?? portals[slug];
        assert(ctx.authorities.some(actor => actor.role === role && (!duty || actor.shiftId === 'shift-' + duty)),
          slug + ' missing expected role');
        return { page, ctx };
      };
      await run({ origin, login, db: { inspect: db.inspect }, issues, httpErrors });
      assert.deepEqual(issues, []);
    } finally {
      codes.clear();
      try { await browser?.close(); }
      finally {
        try { await host?.app.close(); }
        finally { await runtime.close(); }
      }
    }
  });
}
