import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, appendFile, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const output = join(root, '.local/waves/headrun');
const mobile = 'tools/headrun/mobile';
const apps = new Map([
  ['customer', 'employee'],
  ...['security', 'parking-valet', 'delivery-runner', 'facilities', 'front-office'].map(name => [name, name]),
]);

export function selectApps(args) {
  const targets = args.length ? args : [...apps.keys()];
  assert.ok(targets.every(slug => apps.has(slug)) && new Set(targets).size === targets.length,
    'Expected unique web app names from ' + [...apps.keys()].join(', '));
  return targets;
}

async function prepare(scratch, slug) {
  const app = 'apps/mobile/' + apps.get(slug);
  const cwd = join(scratch, app);
  const skip = new Set(['node_modules', 'android', 'ios', 'dist', 'coverage', 'tests']);
  const filter = path => !basename(path).startsWith('.') && !skip.has(basename(path)) &&
    (slug !== 'customer' || (path !== join(root, app, 'app') && path !== join(root, app, 'src/domain/fixtures.ts')));
  // Stage the explicit client dependency set only. The host, database modules
  // and privileged registries must never enter an Expo scratch project.
  for (const path of [app, mobile, 'tools/headrun/client', 'tools/headrun/native',
    'tools/headrun/staff/contracts.ts', 'tools/headrun/portals/admin/staff-api.ts',
    'tools/headrun/portals/admin/staff-journal.ts', 'tools/headrun/portals/tenant/scope.ts',
    'tools/headrun/visits/guest-client.ts',
    'tools/headrun/media/client.ts', 'tools/headrun/media/contracts.ts']) {
    await cp(join(root, path), join(scratch, path), { recursive: true, filter });
  }
  await symlink(join(root, 'packages'), join(scratch, 'packages'), 'dir');

  // Keep the route tree and the binding in the same copy. Relative imports of
  // a device context from both sides must refer to the same React provider.
  const binding = '../../../../' + mobile + '/' + slug;
  const layout = join(cwd, 'app/_layout.tsx');
  if (slug === 'customer') {
    // Browser authentication is hosted. Native entry and local demo routes
    // are excluded from the hosted Employee route tree.
    await mkdir(join(cwd, 'app'));
    await writeFile(layout, "export { Slot as default } from 'expo-router';\n");
    await writeFile(join(cwd, 'app/index.tsx'), `export { default } from '${binding}';\n`);
  } else {
    await mkdir(join(cwd, 'original'));
    await rename(layout, join(cwd, 'original/_layout.tsx'));
    await writeFile(layout, `import Binding from '${binding}';
import Layout from '../original/_layout';
export default function WebLayout() { return <Binding><Layout /></Binding>; }
`);
  }

  const config = join(cwd, 'app.json');
  const json = JSON.parse(await readFile(config, 'utf8'));
  assert.equal(json.expo.web.output, 'single');
  json.expo.experiments.baseUrl = '/' + slug;
  await writeFile(config, JSON.stringify(json));

  // Only the copied project needs these Web resolution rules. The web build
  // of Expo SQLite includes a lazy worker that imports its SQLite WASM asset.
  const packages = ['api-clients', 'contracts', 'design-tokens', 'employee-journeys',
    'mobile-auth-session', 'mobile-design-system', 'query-hooks'];
  const aliases = Object.fromEntries(packages.map(name => ['@rmz/' + name, join(root, 'packages', name)]));
  const modules = join(root, 'node_modules');
  const watch = [modules, ...Object.values(aliases), scratch];
  // Router bakes the relative path to app/ into its context. With a hoisted
  // Router this captures a random scratch directory that no longer exists on
  // the next cache hit. Place the installed context beside the copied app so
  // that path always resolves to ../../app, without clearing shared caches.
  const context = 'expo-router/_ctx';
  await cp(join(modules, context), join(cwd, context), { recursive: true });
  await appendFile(join(cwd, 'metro.config.js'), `
module.exports.watchFolders.push(...${JSON.stringify(watch)});
module.exports.resolver.nodeModulesPaths.push(${JSON.stringify(modules)});
module.exports.resolver.extraNodeModules = ${JSON.stringify(aliases)};
module.exports.resolver.assetExts.push('wasm');
module.exports.resolver.resolveRequest = (resolver, name, platform) =>
  name === '${context}' && platform === 'web'
    ? { type: 'sourceFile', filePath: require.resolve('./${context}') }
    : resolver.resolveRequest(resolver, name, platform);
`);
  return cwd;
}

// Expo's single-page web metadata has no fileMetadata.web. Verify the actual
// HTML and lazy chunk graph, including references that only run after sign-in.
export async function inspectBundle(dir, slug) {
  const files = {};
  const references = new Set();
  let routes = false;
  const prefix = '/' + slug + '/';
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    assert.ok(entry.isFile(), 'Unexpected non-file in web export');
    const path = relative(dir, join(entry.parentPath, entry.name));
    assert.match(path, /^(?:index\.html|favicon\.ico|metadata\.json|(?:assets|_expo)\/[\w@./-]+)$/);
    const bytes = await readFile(join(dir, path));
    assert.ok(bytes.length, 'Empty exported file ' + path);
    files[path] = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    if (!/\.(?:js|html)$/.test(path)) continue;
    const source = bytes.toString();
    assert.ok(!source.includes(root.slice(1)) && !source.includes('expo-stage-'), 'Local build path in ' + path);
    if (path === 'index.html') {
      const links = [...source.matchAll(/\b(?:src|href)=["']([^"']+)["']/g)].map(match => match[1]);
      assert.ok([...source.matchAll(/<script\b[^>]*?\bsrc=["']([^"']+)["']/g)]
        .some(([, url]) => url.startsWith(prefix + '_expo/static/js/web/entry-') && url.endsWith('.js')),
        'Missing Expo entry script for ' + slug);
      for (const url of links) references.add(url);
    } else {
      if (source.includes('"./index.tsx"') && source.includes('"./_layout.tsx"')) routes = true;
      for (const [, url] of source.matchAll(/["'](\/(?:[\w-]+\/)?(?:_expo\/static|assets)\/[\w@./-]+)["']/g)) {
        references.add(url);
      }
    }
  }
  assert.ok(files['index.html'], 'Missing index for ' + slug);
  for (const url of references) {
    assert.ok(url.startsWith(prefix) && Object.hasOwn(files, url.slice(prefix.length)), 'Missing or unscoped asset ' + url);
  }
  assert.ok(routes, 'Missing Expo Router index or layout for ' + slug);
  return { slug, app: apps.get(slug), basePath: '/' + slug, files };
}

async function build(slug) {
  const scratch = await mkdtemp(join(output, 'expo-stage-'));
  try {
    const cwd = await prepare(scratch, slug);
    const bundle = join(scratch, 'out');
    execFileSync(join(root, 'node_modules/.bin/expo'),
      ['export', '--platform', 'web', '--max-workers', '1', '--output-dir', bundle], {
        cwd, stdio: 'inherit',
        env: {
          PATH: process.env.PATH, HOME: process.env.HOME, CI: '1',
          EXPO_OFFLINE: '1', EXPO_NO_DOTENV: '1', EXPO_NO_TELEMETRY: '1', EXPO_NO_METRO_WORKSPACE_ROOT: '1',
        },
      });
    const report = await inspectBundle(bundle, slug);
    await publish(scratch, slug, bundle, report);
    console.log(`Verified /${slug} with ${Object.keys(report.files).length} files`);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// Both builders stage on the same filesystem. Swap only this verified app,
// preserving sibling sites and restoring the previous app if publishing fails.
export async function publish(scratch, slug, bundle, report, destination = output) {
  assert.match(slug, /^[a-z][a-z-]*$/);
  assert.equal(report.slug, slug);
  for (const name of ['site', 'manifests']) await mkdir(join(destination, name), { recursive: true });
  const manifest = join(scratch, slug + '.json');
  await writeFile(manifest, JSON.stringify(report, null, 2) + '\n');
  const target = join(destination, 'site', slug);
  const previous = join(scratch, 'previous-' + slug);
  let replaced = true;
  try {
    await rename(target, previous);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    replaced = false;
  }
  let installed = false;
  try {
    await rename(bundle, target);
    installed = true;
    await rename(manifest, join(destination, 'manifests', slug + '.json'));
  } catch (error) {
    if (installed) await rename(target, bundle);
    if (replaced) await rename(previous, target);
    throw error;
  }
}

if (import.meta.main) {
  const targets = selectApps(process.argv.slice(2));
  for (const slug of targets) await access(join(root, mobile, slug + '.tsx'));
  await access(join(root, 'tools/headrun/client/index.ts'));
  await mkdir(output, { recursive: true });
  for (const slug of targets) await build(slug);
}
