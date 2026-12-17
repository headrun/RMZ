import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadSite } from './index.ts';

const script = 'self.__next_f.push([1, "a & b"]);\n';
const hash = 'sha256-' + createHash('sha256').update(script).digest('base64');
const nextScript = '_next/static/chunks/main.js';
const expoScript = '_expo/static/js/web/entry-abc123.js';
const html = `<script src="/tenant/${nextScript}"></script><script>${script.replace('\n', '\r\n')}</script>`;
const customer = {
  'index.html': `<script src="/customer/${expoScript}"></script>`,
  [expoScript]: 'const entry = true;',
  'metadata.json': '{"version":0}',
  'assets/worker.wasm': Buffer.from([0, 97, 115, 109]),
  'assets/icon@3x.png': Buffer.from([137, 80, 78, 71]),
};
const tenant = {
  'index.html': html,
  [nextScript]: 'self.__next_f = [];',
  '_next/static/main.css': 'body {}',
  '_next/static/main.js.map': 'private',
  '404.html': 'missing',
  'index.txt': 'framework data',
};

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'rmz-pilot-assets-'));
  await mkdir(join(root, 'manifests'));
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function publish(slug: 'customer' | 'tenant', content: Record<string, string | Buffer>, overrides = {}) {
  const dir = join(root, 'site', slug);
  const files: Record<string, { bytes: number; sha256: string }> = {};
  for (const [path, value] of Object.entries(content)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), value);
    files[path] = { bytes: Buffer.byteLength(value), sha256: createHash('sha256').update(value).digest('hex') };
  }
  await writeFile(join(root, 'manifests', slug + '.json'), JSON.stringify({
    slug, basePath: '/' + slug, files,
    ...(slug === 'customer' ? { app: 'employee' } : { app: 'tenant-portal', inlineScriptHashes: [hash] }),
    ...overrides,
  }));
  return dir;
}

async function host() {
  await publish('customer', customer);
  await publish('tenant', tenant);
  const site = await loadSite(root, ['tenant', 'customer']);
  const app = Fastify();
  // Preserve already decoded test inputs without browser URL normalization.
  app.get<{ Querystring: { slug: string; path: string } }>('/', (request, reply) =>
    site.send(request.query.slug, request.query.path, reply));
  return {
    get: (slug: string, path: string) => app.inject('/?' + new URLSearchParams({ slug, path })),
    close: () => app.close(),
  };
}

it('serves verified bytes with a private policy and scopes hydration hashes to one portal', async ({ onTestFinished }) => {
  const { get, close } = await host();
  onTestFinished(close);
  // Later rollout or disk changes cannot change these responses.
  await rm(join(root, 'site'), { recursive: true });
  const home = await get('tenant', '');
  expect(home.statusCode).toBe(200);
  expect(home.body).toBe(html);
  expect(home.headers).toMatchObject({
    'cache-control': 'private, no-store',
    'content-type': 'text/html; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cross-origin-resource-policy': 'same-origin',
    'cross-origin-opener-policy': 'same-origin',
  });
  const csp = home.headers['content-security-policy'];
  expect(csp).toContain(`script-src 'self' '${hash}';`);
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("connect-src 'self'");
  expect(csp).not.toContain("'unsafe-eval'");
  const mobile = await get('customer', '');
  expect(mobile.headers['content-security-policy']).toContain("script-src 'self';");
  expect(mobile.headers['content-security-policy']).not.toContain(hash);
  expect(mobile.body).toBe(customer['index.html']);

  for (const [slug, path, mime] of [
    ['tenant', nextScript, 'text/javascript; charset=utf-8'],
    ['tenant', '_next/static/main.css', 'text/css; charset=utf-8'],
    ['customer', expoScript, 'text/javascript; charset=utf-8'],
    ['customer', 'assets/icon@3x.png', 'image/png'],
    ['customer', 'assets/worker.wasm', 'application/wasm'],
  ]) {
    const response = await get(slug, path);
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe(mime);
    expect(response.headers['cache-control']).toBe('private, no-store');
  }
});

it('rejects paths outside the scoped browser asset inventory without falling back to HTML', async ({ onTestFinished }) => {
  const { get, close } = await host();
  onTestFinished(close);
  for (const [slug, path] of [
    ['tenant', '../customer/index.html'], ['tenant', '/index.html'], ['tenant', '%2e%2e/customer/index.html'],
    ['tenant', '..\\customer\\index.html'], ['tenant', 'index.html\0'], ['tenant', '404.html'],
    ['tenant', 'index.txt'], ['tenant', '_next/static/main.js.map'], ['tenant', expoScript],
    ['customer', nextScript], ['customer', 'metadata.json'], ['customer', '_entry/login.js'],
    ['customer', '../manifests/customer.json'], ['customer', 'constructor'], ['visitor', ''], ['__proto__', ''],
  ]) {
    const response = await get(slug, path);
    expect(response.statusCode).toBe(404);
    expect(response.body).toBe('');
    expect(response.headers['cache-control']).toBe('private, no-store');
  }
});

it('requires exact file membership, size and digest at startup', async () => {
  const dir = await publish('customer', customer);
  const load = () => loadSite(root, ['customer']);
  await writeFile(join(dir, expoScript), customer[expoScript].replace('true', 'null'));
  await expect(load()).rejects.toThrow('manifest mismatch');
  await rm(join(dir, expoScript));
  await expect(load()).rejects.toThrow('manifest mismatch');
  await writeFile(join(dir, expoScript), customer[expoScript]);
  await writeFile(join(dir, 'extra.js'), 'not registered');
  await expect(load()).rejects.toThrow('manifest mismatch');
  await rm(join(dir, 'index.html'));
  await expect(load()).rejects.toThrow('Missing pilot index');
});

it('binds the manifest to the selected portal, app, base path and parsed script list', async () => {
  for (const overrides of [
    { app: 'visitor' }, { slug: 'visitor' }, { basePath: '/visitor' }, { extra: 'unexpected' },
    { inlineScriptHashes: [] }, { inlineScriptHashes: [hash, "x' 'unsafe-inline"] },
    { inlineScriptHashes: ['sha256-' + 'x'.repeat(43) + '='] },
  ]) {
    await publish('tenant', tenant, overrides);
    await expect(loadSite(root, ['tenant'])).rejects.toThrow('manifest mismatch');
  }
  await publish('customer', { ...customer, 'index.html': html });
  await expect(loadSite(root, ['customer'])).rejects.toThrow('manifest mismatch');
  await expect(loadSite(root, ['../other'])).rejects.toThrow('Unexpected pilot portal');
});

it.each(['site', 'site/customer', 'site/customer/assets', 'site/customer/index.html',
  'manifests', 'manifests/customer.json'])('rejects a symlink at %s, even to identical bytes', async path => {
  await publish('customer', customer);
  const target = join(root, path);
  await rename(target, join(root, 'elsewhere'));
  await symlink(join(root, 'elsewhere'), target);
  await expect(loadSite(root, ['customer'])).rejects.toThrow('pilot');
});

it('rejects files shared by hard link with another location', async () => {
  const dir = await publish('customer', customer);
  await link(join(dir, expoScript), join(root, 'external'));
  await expect(loadSite(root, ['customer'])).rejects.toThrow('Invalid pilot file');
});
