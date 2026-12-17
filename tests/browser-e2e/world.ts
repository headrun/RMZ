import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { operations, type OperationName } from '@rmz/contracts';
import { test as base, type Browser, type BrowserContext, type Page, type TestInfo } from 'playwright/test';
import { parseContext } from '../../tools/headrun/client/context.ts';
import { authenticator, fillSecret, register } from '../../tools/headrun/server/member-actions.ts';
import { Traces } from './traces.ts';
import { Sensors } from './sensors.ts';
import type { Slug } from './stack.ts';
import { launch, type Live, type StackOptions } from './host.ts';

export { expect } from 'playwright/test';
export { fillSecret };
export type { Slug };
const sizes = { phone: [390, 844], portrait: [820, 1180], landscape: [1180, 820], desktop: [1440, 900] } as const;
export type Device = keyof typeof sizes;
const dutyStart: Partial<Record<Slug, string>> = {
  security: 'Sign in for shift', 'front-office': 'Sign in', 'delivery-runner': 'Sign in',
  facilities: 'Sign in for duty', 'parking-valet': 'Verify duty',
};
type LoginOptions = { device?: Device; duty?: string; email?: string };
export class MultiActorWorld {
  readonly id = randomUUID();
  readonly traces = new Traces();
  readonly sensors = new Sensors();
  readonly profiles = new Set<BrowserContext>();
  readonly freshMfa;
  readonly freshTenantMfa;
  readonly scenario;
  readonly deliveries;
  readonly privacyInvitation;
  readonly publications;
  readonly finance;
  readonly organiser;
  readonly scopes;
  readonly db;
  readonly origin;
  readonly url;
  readonly expectHTTP = this.sensors.expectHTTP.bind(this.sensors);
  private registered = false;
  constructor(private browser: Browser, private stack: Live, readonly info: TestInfo) {
    this.freshMfa = authenticator(stack.totpSecret);
    this.freshTenantMfa = stack.nominee ? authenticator(stack.nominee.totpSecret) : this.freshMfa;
    this.scopes = stack.scopes;
    this.scenario = stack.scenario;
    this.deliveries = stack.deliveries;
    this.privacyInvitation = stack.privacyInvitation;
    this.publications = stack.publications;
    this.finance = stack.finance;
    this.organiser = stack.organiser;
    this.db = stack.db;
    this.origin = stack.origin;
    this.url = stack.url;
  }
  async open(slug: Slug, device?: Device, link?: string): Promise<Page> {
    const desktop = slug === 'admin' || slug === 'tenant' || slug === 'partner';
    const project = this.info.project.name;
    const chosen = device ?? (desktop ? 'desktop' : slug === 'front-office' ?
      (project.endsWith('landscape') ? 'landscape' : 'portrait') : 'phone');
    const [width, height] = sizes[chosen];
    const context = await this.browser.newContext({
      viewport: { width, height }, hasTouch: chosen !== 'desktop', serviceWorkers: 'block',
      timezoneId: 'Asia/Kolkata', locale: 'en-IN', permissions: [],
    });
    this.profiles.add(context);
    await this.sensors.install(context, slug + '#' + this.profiles.size);
    await this.traces.start(context, slug + '#' + this.profiles.size);
    const page = await context.newPage();
    page.setDefaultTimeout(16_000);
    if (link) assert(new URL(link).origin === new URL(this.url('customer')).origin &&
      new URL(link).pathname === '/invitation');
    await page.goto(link ?? this.url(slug));
    return page;
  }
  async requestCode(page: Page, slug: Slug, email: string) {
    await fillSecret(page.getByLabel('Work email'), email);
    const [result] = await Promise.all([
      page.waitForResponse(new URL('/_auth/' + slug + '/request', page.url()).href),
      page.getByRole('button', { name: /Send (registration|sign-in) code/ }).click(),
    ]);
    assert.equal(result.status(), 202);
    await page.getByLabel('Email code').waitFor();
    const code = await this.stack.code(slug, email);
    assert(/^\d{6}$/.test(code), 'Missing ' + slug + ' synthetic delivery');
    return code;
  }
  async context(page: Page, slug: Slug) {
    const r = await page.request.get(new URL('/_pilot/' + slug + '/context', page.url()).href);
    assert.equal(r.status(), 200, slug + ' context');
    return parseContext(slug, await r.json());
  }
  async fillPortalPassword(page: Page, slug: 'admin' | 'tenant') {
    const nominee = slug === 'tenant' ? this.stack.nominee : undefined;
    await fillSecret(page.getByLabel('Portal password'), nominee?.password ?? this.stack.password);
  }
  async login(slug: Slug, options: LoginOptions = {}) {
    if (!this.registered && slug !== 'customer') await this.login('customer');
    const page = await this.open(slug, options.device);
    const nominee = slug === 'tenant' ? this.stack.nominee : undefined;
    if (slug === 'customer' && this.registered) await page.getByRole('radio', { name: 'Sign in', exact: true }).check();
    const code = await this.requestCode(page, slug, options.email ?? nominee?.workEmail ?? this.stack.invited);
    await fillSecret(page.getByLabel('Email code'), code);
    if (slug === 'admin' || slug === 'tenant') {
      await this.fillPortalPassword(page, slug);
      await (nominee ? this.freshTenantMfa : this.freshMfa)(page.getByLabel('Authenticator code'));
    }
    const [verified, loaded] = await Promise.all([
      page.waitForResponse(new URL('/_auth/' + slug + '/verify', page.url()).href),
      page.waitForResponse(new URL('/_pilot/' + slug + '/context', page.url()).href),
      page.getByRole('button', { name: /Verify and/ }).click().then(async () => {
        if (options.duty) await page.getByRole('button', { name: options.duty, exact: true }).click();
        const start = dutyStart[slug];
        if (start) await page.getByRole('button', { name: start, exact: true }).click();
      }),
    ]);
    assert.equal(verified.status(), 200, slug + ' verification');
    assert.equal(loaded.status(), 200, slug + ' context');
    const ctx = parseContext(slug, await loaded.json());
    assert(ctx.authorities.length);
    if (slug === 'admin' || slug === 'tenant') assert(ctx.mfaVerified);
    if (slug === 'customer') this.registered = true;
    return { page, ctx };
  }
  async admin(device: Device = 'desktop') { return (await this.login('admin', { device })).page; }
  async tenant(device: Device = 'desktop') { return (await this.login('tenant', { device })).page; }
  async employee(admin: Page, email = 'qa-' + this.id.slice(0, 10) + '@headrun.com') {
    return register(admin, email, { origin: new URL(this.url('customer')).origin,
      open: this.open.bind(this), requestCode: this.requestCode.bind(this) });
  }
  async verifyActions(...pairs: [Slug, OperationName][]) {
    const events = await this.publications();
    assert.equal(new Set(events.map(e => e.eventId)).size, events.length);
    const observed: string[] = [];
    for (const event of events) {
      const validated = operations.recordClientInteraction.input.parse(event);
      assert.deepEqual(Object.keys(validated).sort(),
        ['catalogueId', 'client', 'eventId', 'occurredAt', 'outcome', 'release']);
      assert.equal(validated.release, 'synthetic-browser-1');
      assert.doesNotMatch(JSON.stringify(validated), /@|phone|employee|pilot-|visitorId|grantId|sessionId|[?]/i);
      if (validated.outcome === 'SUCCEEDED') observed.push(validated.client + '.' + validated.catalogueId);
    }
    for (const [client, operation] of pairs) {
      const expected = client + '.action.' + operation;
      assert(observed.includes(expected), 'Missing published action ' + expected + ' in ' + observed.join(', '));
    }
    await this.info.attach('published-actions', { body: JSON.stringify(observed.sort()), contentType: 'application/json' });
  }
  async close() {
    try {
      await this.info.attach('simulated-dispatch', { body: JSON.stringify(await this.deliveries()), contentType: 'application/json' });
      await this.sensors.finish(this.info);
    }
    finally {
      try { await this.traces.attach(this.info); }
      finally { await Promise.all([...this.profiles].map(profile => profile.close())); }
    }
  }
}

export const test = base.extend<StackOptions & { world: MultiActorWorld }>({
  lastClass: [false, { option: true }],
  analytics: [false, { option: true }],
  shortHolds: [false, { option: true }],
  campusDuty: [false, { option: true }],
  firstScan: [false, { option: true }],
  members: [false, { option: true }],
  privacyGuest: [false, { option: true }],
  world: async ({ browser, analytics, members, firstScan, campusDuty, shortHolds, lastClass, privacyGuest }, runTest, info) => {
    const port = Number(process.env.RMZ_PORT_BASE ?? 42100) + info.parallelIndex * 20;
    await launch(port, { analytics, members, firstScan, campusDuty, shortHolds, lastClass, privacyGuest }, async stack => {
      const world = new MultiActorWorld(browser, stack, info);
      await info.attach('health', { body: JSON.stringify(stack.health), contentType: 'application/json' });
      try { await runTest(world); } finally { await world.close(); }
    });
  },
});
