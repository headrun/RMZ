import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, copyFile, mkdir, mkdtempDisposable, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { publish } from '../export/build.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const work = join(root, '.local/waves/headrun');
const portals = {
  admin: 'rmz-portal',
  partner: 'partner-portal',
  tenant: 'tenant-portal',
  visitor: 'visitor',
};

export function selectPortals(args) {
  const slugs = args.length ? args : Object.keys(portals);
  assert.ok(new Set(slugs).size === slugs.length && slugs.every(slug => Object.hasOwn(portals, slug)),
    `Expected unique portal names from ${Object.keys(portals).join(', ')}`);
  return slugs;
}

// Build a single route. Reuse the product layout, styles and compiler config but
// keep the development /preview tree and Next's generated files out of the app.
async function build(slug) {
  await using temporary = await mkdtempDisposable(join(work, 'next-'));
  const scratch = temporary.path;
  const cwd = await buildPortal(slug, scratch, true);
  const out = join(cwd, 'out');
  const report = await inspectBundle(out, slug);
  await publish(scratch, slug, out, report);
  console.log(`Verified /${slug} with ${Object.keys(report.files).length} files`);
}

// Browser UAT uses this same authenticated entry under next start.
export async function buildPortal(slug, scratch, staticExport = false) {
  selectPortals([slug]);
  const app = join(root, 'apps/web', portals[slug]);
  const cwd = join(scratch, 'apps/web', portals[slug]);
  const routes = join(cwd, 'app');
  const entry = join(root, 'tools/headrun/portals', slug);
  await mkdir(routes, { recursive: true });
  await copyFile(join(root, 'tsconfig.base.json'), join(scratch, 'tsconfig.base.json'));
  await symlink(join(app, 'node_modules'), join(cwd, 'node_modules'), 'dir');
  for (const file of ['package.json', 'tsconfig.json']) await copyFile(join(app, file), join(cwd, file));
  await copyFile(join(app, 'next.config.ts'), join(cwd, 'product.config.ts'));
  await writeFile(join(cwd, 'next.config.ts'), `
    import product from './product.config';
    import type { NextConfig } from 'next';
    export default {
      ...product,
      basePath: '/${slug}',
      ${staticExport ? "output: 'export'," : ''}
      experimental: { ...product.experimental, cpus: 1 },
    } satisfies NextConfig;
  `);
  await writeFile(join(routes, 'layout.tsx'),
    `export { default, metadata } from '${relative(routes, join(app, 'app/layout'))}';\n`);
  await writeFile(join(routes, 'page.tsx'),
    `export { default } from '${relative(routes, entry)}';\n`);
  console.log(`Exporting ${portals[slug]} at /${slug}`);
  execFileSync(process.execPath, [join(root, 'node_modules/next/dist/bin/next'), 'build', '--webpack'], {
    cwd, stdio: 'inherit',
    env: { PATH: process.env.PATH, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1', CI: '1' },
  });
  return cwd;
}

export async function inspectBundle(out, slug) {
  const files = {};
  for (const entry of await readdir(out, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    assert.ok(entry.isFile(), 'Unexpected non-file in Next export');
    const path = relative(out, join(entry.parentPath, entry.name));
    // Only the root route, its framework error page and the Next runtime.
    assert.match(path, /^(?:index\.(?:html|txt)|404\.html|_not-found\.(?:html|txt)|(?:_not-found\/)?__next\.[\w.-]+\.txt|_next\/static\/[\w./-]+)$/);
    const bytes = await readFile(join(out, path));
    assert.ok(bytes.length, `Empty file: ${path}`);
    assert.ok(!bytes.includes(root), `Local workspace path in ${path}`);
    files[path] = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  }
  const { document } = new JSDOM(await readFile(join(out, 'index.html'), 'utf8')).window;
  assert.ok(document.querySelector('script[src]') && document.querySelector('link[rel="stylesheet"][href]'),
    `Missing scripts or styles on /${slug}`);
  const prefix = `/${slug}/`;
  for (const node of document.querySelectorAll('[src],link[href]')) {
    const url = node.getAttribute('src') ?? node.getAttribute('href');
    const path = new URL(url, 'https://localhost').pathname;
    assert.ok(url.split(/[?#]/, 1)[0] === path && path.startsWith(prefix + '_next/static/') &&
      Object.hasOwn(files, path.slice(prefix.length)), `Missing or unscoped asset: ${url}`);
  }
  assert.ok(!document.querySelector('a[href*="/preview"]'), `Preview link on /${slug}`);
  // The host can allow just these inline hydration scripts without unsafe-inline.
  const inlineScriptHashes = [...document.querySelectorAll('script:not([src])')].map(node =>
    'sha256-' + createHash('sha256').update(node.textContent).digest('base64'));
  return { slug, app: portals[slug], basePath: '/' + slug, files, inlineScriptHashes };
}

if (import.meta.main) {
  const slugs = selectPortals(process.argv.slice(2));
  for (const slug of slugs) await access(join(root, 'tools/headrun/portals', `${slug}.tsx`));
  await mkdir(work, { recursive: true });
  for (const slug of slugs) await build(slug);
}
