// Local only. Run with Node 24 and an existing Wrangler 4.173.1 installation:
// node tools/headrun/edge/check.mjs /absolute/path/to/wrangler/bin/wrangler.js
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const wrangler = realpathSync(process.argv[2] ?? createRequire(import.meta.url).resolve('wrangler/bin/wrangler.js'));
const { Log, LogLevel, Miniflare, Response, convertV4MiniflareOptions } = createRequire(wrangler)('miniflare');
process.chdir(import.meta.dirname);
const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
assert.equal(config.workers_dev, false);
assert.equal(config.preview_urls, false);
assert.deepEqual(config.routes, [{ pattern: 'rmz.headrun.ai', custom_domain: true }]);
assert.deepEqual(config.send_email, [{ name: 'EMAIL', allowed_sender_addresses: ['login@rmz-mail.headrun.ai'] }]);
assert.deepEqual(config.durable_objects.bindings, [{ name: 'OTP_NONCES', class_name: 'OtpNonces' }]);
assert.ok(config.migrations.some(m => m.new_sqlite_classes.includes('OtpNonces')));

mkdirSync('node_modules', { recursive: true });
const home = mkdtempSync(resolve('node_modules/edge-check-'));
try {
  const run = (...args) => execFileSync(process.execPath, args, {
    stdio: 'inherit', env: { HOME: home, PATH: process.env.PATH, CI: 'true', WRANGLER_SEND_METRICS: 'false' },
  });
  run(wrangler, 'types', 'node_modules/worker-configuration.d.ts');
  // Wrangler omits .mts in its generated imports. Give only the isolated
  // Worker TS project the extensionless alias so the pilot keeps DOM types.
  writeFileSync('node_modules/cloudflare.d.ts', "export { default, OtpNonces } from '../cloudflare.mts';\n");
  run(createRequire(import.meta.url).resolve('typescript/bin/tsc'), '-p', 'tsconfig.json');
  run(wrangler, 'deploy', '--dry-run', '--outdir', home + '/bundle');
  await smoke(home + '/bundle/cloudflare.js');
} finally {
  rmSync(home, { recursive: true, force: true });
}

async function smoke(scriptPath) {
  const relay = 'https://rmz.headrun.ai/_relay/otp';
  const email = 'tester@example.invalid', secret = randomBytes(32).toString('hex'), edge = randomBytes(32).toString('hex');
  const member = randomUUID() + '@headrun.com', tenant = randomUUID() + '@headrun.com';
  let requests = 0;
  const options = {
    name: config.name, modules: true, scriptPath, log: new Log(LogLevel.WARN),
    compatibilityDate: config.compatibility_date, cf: false, unsafeInspectDurableObjects: true,
    email: { send_email: config.send_email },
    durableObjects: { OTP_NONCES: { className: 'OtpNonces', useSQLite: true } },
    bindings: {
      ORIGIN_URL: 'https://example-region.a.run.app', ORIGIN_SECRET: edge, RELAY_SECRET: secret, TESTER_EMAIL: email,
      COMPANY_DOMAIN: 'headrun.com', STAFF_OTP: 'enabled', FIRST_ADMIN_EMAIL: tenant,
    },
    outboundService: async request => {
      requests++;
      assert.equal(request.url, 'https://example-region.a.run.app/_auth/customer/verify');
      assert.equal(request.headers.get('x-rmz-origin-secret'), edge);
      assert.equal(request.headers.get('x-rmz-client-ip'), '192.0.2.25');
      assert.equal(request.headers.get('x-rmz-delegation'), null);
      assert.equal(await request.text(), '{}');
      const reply = new Response('{}', { headers: { 'content-type': 'application/json' } });
      const flags = '; Path=/; HttpOnly; SameSite=Strict; Max-Age=';
      reply.headers.append('set-cookie', '__Host-rmz-session-customer=' + 'x'.repeat(43) + flags + '28800; Secure');
      reply.headers.append('set-cookie', '__Host-rmz-challenge-customer=' + flags + '0; Secure');
      return reply;
    },
  };
  const mf = new Miniflare(convertV4MiniflareOptions(options));
  try {
    await mf.ready;
    const nonce = randomUUID(), issued = Date.now();
    const body = JSON.stringify({ portal: 'customer', code: '000123', expiresInMinutes: 5, issued, nonce });
    const mac = createHmac('sha256', secret).update(['rmz-headrun-otp-v1', 'POST', relay, email, body].join('\n')).digest('hex');
    const post = async () => (await mf.dispatchFetch(relay, {
      method: 'POST', body, headers: { 'content-type': 'application/json', 'x-rmz-otp-signature': mac },
    })).status;
    assert.deepEqual((await Promise.all([post(), post(), post()])).sort(), [204, 409, 409]);
    const key = { name: 'headrun-pilot' };
    const db = await mf.unsafeGetDurableObjectStorage(config.name, 'OtpNonces', key);
    assert.deepEqual(await db.exec('SELECT * FROM seen'), [{ nonce, issued }]);
    await mf.unsafeEvictDurableObject(config.name, 'OtpNonces', key);
    assert.equal(await post(), 409);
    const expected = [{ nonce, issued }];
    const replay = [];
    for (const kind of ['customer', 'staff', 'tenant']) {
      const url = 'https://rmz.headrun.ai/_relay/' + kind + '-otp';
      const item = { nonce: randomUUID(), issued: Date.now() };
      expected.push(item);
      const portal = kind === 'staff' ? 'security' : kind;
      const payload = JSON.stringify(kind === 'staff'
        ? [portal, '000123', 5, item.issued, item.nonce, member, 'staff-' + randomBytes(32).toString('hex')]
        : { portal, code: '000123', expiresInMinutes: 5, issued: item.issued, nonce: item.nonce,
          ...(kind === 'customer' && { to: member }) });
      const signature = createHmac('sha256', secret).update([
        'rmz-headrun-otp-v2', 'POST', url, 'headrun', 'headrun-pilot', kind, 'headrun.com',
        ...(kind === 'tenant' ? [tenant] : []), email, payload,
      ].join('\n')).digest('hex');
      const attempt = async () => (await mf.dispatchFetch(url, {
        method: 'POST', body: payload, headers: { 'content-type': 'application/json', 'x-rmz-otp-signature': signature },
      })).status;
      assert.deepEqual((await Promise.all([attempt(), attempt()])).sort(), [204, 409]);
      replay.push(attempt);
    }
    const stored = await mf.unsafeGetDurableObjectStorage(config.name, 'OtpNonces', key);
    assert.deepEqual(await stored.exec('SELECT * FROM seen ORDER BY rowid'), expected);
    await mf.unsafeEvictDurableObject(config.name, 'OtpNonces', key);
    for (const again of replay) assert.equal(await again(), 409);
    assert.equal(requests, 0);
    const verify = () => mf.dispatchFetch('https://rmz.headrun.ai/_auth/customer/verify', {
      method: 'POST', body: '{}',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.25', 'x-rmz-delegation': 'forged' },
    });
    const response = await verify();
    assert.equal(response.status, 200);
    assert.equal(response.headers.getSetCookie().length, 2);
    assert.equal(await response.text(), '{}');
    assert.equal(requests, 1);
    await mf.setOptions(convertV4MiniflareOptions({
      ...options, bindings: { ...options.bindings, AUTH_MAINTENANCE: 'enabled' },
    }));
    const paused = await verify();
    assert.equal(paused.status, 503);
    assert.equal(paused.headers.get('retry-after'), '30');
    assert.deepEqual(await paused.json(), { ok: false });
    assert.equal(requests, 1);
    await mf.setOptions(convertV4MiniflareOptions(options));
    assert.equal((await verify()).status, 200);
    assert.equal(requests, 2);
    console.log('Local invitation, Customer, duty and Tenant delivery, replay after eviction, nonce-only storage, origin, cookies and maintenance passed.');
  } finally {
    await mf.dispose();
  }
}
