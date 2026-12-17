import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyReply } from 'fastify';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';

const portals = new Map([
  ['admin', 'rmz-portal'], ['partner', 'partner-portal'], ['tenant', 'tenant-portal'], ['visitor', 'visitor'],
]);
const mobile = new Map([
  ['customer', 'employee'], ['security', 'security'], ['parking-valet', 'parking-valet'],
  ['delivery-runner', 'delivery-runner'], ['facilities', 'facilities'], ['front-office', 'front-office'],
]);

const media = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'],
  ['.woff', 'font/woff'], ['.woff2', 'font/woff2'], ['.ttf', 'font/ttf'], ['.wasm', 'application/wasm'],
]);

// Build metadata, error pages and Next's server component data are verified
// along with the site, but never registered as routes.
function contentType(path: string, next: boolean) {
  if (path === 'index.html') return 'text/html; charset=utf-8';
  if (!next && path === 'favicon.ico') return 'image/x-icon';
  const ext = extname(path);
  if (!next && path.startsWith('assets/')) return media.get(ext);
  if (!path.startsWith(next ? '_next/static/' : '_expo/static/')) return;
  if (ext === '.js') return 'text/javascript; charset=utf-8';
  if (ext === '.css') return 'text/css; charset=utf-8';
  return media.get(ext);
}

export function scriptHashes(index: Buffer) {
  const hashes: string[] = [];
  function visit(parent: DefaultTreeAdapterTypes.ParentNode) {
    for (const child of parent.childNodes) {
      if (!('tagName' in child)) continue;
      if (child.tagName === 'script' && !child.attrs.some(attr => attr.name === 'src')) {
        const text = child.childNodes.map(node => 'value' in node ? node.value : '').join('');
        hashes.push('sha256-' + createHash('sha256').update(text).digest('base64'));
      }
      visit(child);
    }
  }
  visit(parse(new TextDecoder('utf-8', { fatal: true }).decode(index)));
  return hashes;
}

export function policy(hashes: string[]) {
  // React Native Web creates styles at runtime. Only scripts in the verified
  // document receive an inline exception, derived from the bytes we serve.
  const scripts = ["'self'", ...new Set(hashes.map(hash => `'${hash}'`))].join(' ');
  return [
    "default-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'",
    `script-src ${scripts}`, "script-src-attr 'none'", "style-src 'self' 'unsafe-inline'",
    "connect-src 'self'", "font-src 'self'", "img-src 'self' data: blob:", "worker-src 'self'",
  ].join('; ');
}

async function directory(path: string) {
  if (!(await lstat(path)).isDirectory()) throw new Error('Invalid pilot site directory');
}

async function readRegular(path: string, limit: number) {
  if (await realpath(path) !== path) throw new Error('Unexpected pilot site link');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > limit) throw new Error('Invalid pilot file');
    const bytes = await file.readFile();
    if (bytes.length !== stat.size) throw new Error('Pilot file changed during startup');
    return bytes;
  } finally {
    await file.close();
  }
}

type Asset = { body: Buffer; type: string };
type Site = { assets: Map<string, Asset>; csp: string };

/** Load an immutable snapshot. The host must check the portal session before every send. */
export async function loadSite(baseDir: string, slugs: readonly string[]) {
  const sites = new Map<string, Site>();
  let remaining = 128 * 1024 * 1024;
  await directory(baseDir);
  const base = await realpath(baseDir);
  await directory(join(base, 'site'));
  await directory(join(base, 'manifests'));

  for (const slug of slugs) {
    const app = portals.get(slug) ?? mobile.get(slug);
    if (!app || sites.has(slug)) throw new Error('Unexpected pilot portal');
    const next = portals.has(slug);
    const dir = join(base, 'site', slug);
    await directory(dir);
    const raw = await readRegular(join(base, 'manifests', slug + '.json'), 1024 * 1024);
    const manifest: unknown = JSON.parse(raw.toString('utf8'));
    const files: Record<string, { bytes: number; sha256: string }> = {};
    const assets = new Map<string, Asset>();
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
      if (!/^[\w@-][\w@.-]*$/.test(entry.name)) throw new Error('Invalid pilot file name');
      if (entry.isDirectory()) continue;
      if (!entry.isFile()) throw new Error('Unexpected pilot site entry');
      const path = join(entry.parentPath, entry.name);
      const key = path.slice(dir.length + 1);
      const body = await readRegular(path, remaining);
      remaining -= body.length;
      files[key] = { bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') };
      const type = contentType(key, next);
      if (type) assets.set(key, { body, type });
    }
    const index = assets.get('index.html');
    if (!index) throw new Error('Missing pilot index for ' + slug);
    const inlineScriptHashes = scriptHashes(index.body);
    const expected = { slug, app, basePath: '/' + slug, files, ...(next && { inlineScriptHashes }) };
    if ((!next && inlineScriptHashes.length) || !isDeepStrictEqual(manifest, expected)) {
      throw new Error('Pilot manifest mismatch for ' + slug);
    }
    sites.set(slug, { assets, csp: policy(inlineScriptHashes) });
  }

  return {
    async send(slug: string, relativePath: string, reply: FastifyReply): Promise<void> {
      const site = sites.get(slug);
      const asset = site?.assets.get(relativePath === '' ? 'index.html' : relativePath);
      reply.headers({
        'cache-control': 'private, no-store',
        'content-security-policy': asset && site ? site.csp : "default-src 'none'; frame-ancestors 'none'",
        'cross-origin-opener-policy': 'same-origin',
        'cross-origin-resource-policy': 'same-origin',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'x-robots-tag': 'noindex, nofollow, noarchive',
      });
      if (asset) await reply.type(asset.type).send(asset.body);
      else await reply.code(404).send();
    },
  };
}
