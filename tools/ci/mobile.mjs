import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, cp, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRequiredSuite } from './required-suite.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const bin = (name) => join(root, 'node_modules/.bin', name);
const temp = await mkdtemp(join(tmpdir(), 'rmz-ci-'));

async function run(cwd, tool, args, env = {}) {
  console.log(`[${basename(cwd)}] ${basename(tool)} ${args.join(' ')}`);
  const child = spawn(tool, args, { cwd, stdio: 'inherit',
    env: { ...process.env, CI: '1', EXPO_NO_TELEMETRY: '1', ...env } });
  const [code, signal] = await once(child, 'close');
  if (code !== 0) throw new Error(`${basename(tool)} failed (${signal ?? code})`);
}

// Generate both projects in a disposable copy. Prebuild may edit the copy's
// manifest. Never clean a developer's native projects or install CocoaPods here.
async function prebuild(app, scratch) {
  const generated = new Set(['ios', 'android', 'dist', 'node_modules', '.expo', '.turbo']);
  await cp(app, scratch, { recursive: true, filter: (file) =>
    file === app || !generated.has(file.slice(app.length + 1)) });
  if (existsSync(join(app, 'node_modules'))) {
    await symlink(join(app, 'node_modules'), join(scratch, 'node_modules'), 'dir');
  }
  await run(scratch, bin('expo'), ['prebuild', '--no-install', '--platform', 'all',
    '--template', join(root, 'node_modules/expo/template.tgz')]);
  await access(join(scratch, 'android/app/src/main/AndroidManifest.xml'));
  const project = (await readdir(join(scratch, 'ios'))).find((name) => name.endsWith('.xcodeproj'));
  assert.ok(project, 'Prebuild did not generate an Xcode project');
  await access(join(scratch, 'ios', project, 'project.pbxproj'));
}

// Only serve the fresh export on an ephemeral loopback port. Never reuse a
// preview that might belong to another checkout or contain yesterday's build.
async function browserTests(output) {
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.json': 'application/json' };
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const file = resolve(output, decodeURIComponent(url.pathname.slice(1)) || 'index.html');
      if (!file.startsWith(output + sep)) throw new Error('Outside export');
      const bytes = await readFile(file);
      res.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream' });
      res.end(bytes);
    } catch {
      res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const RMZ_URL = `http://127.0.0.1:${server.address().port}`;
    // A redesign may replace presentation assertions. Both suites must still run.
    for (const [suite, purpose] of [
      ['flows', 'verify critical Employee tasks and session reset'],
      ['optics', 'verify the selected design, accessibility and press feedback'],
    ]) {
      const file = `tests/mobile/employee/${suite}.ts`;
      console.log(`[employee] ${file}`);
      process.stdout.write(await runRequiredSuite(root, file, purpose, {
        env: { RMZ_URL, CI: '1', EXPO_NO_TELEMETRY: '1' }, timeout: 180_000,
      }));
    }
  } finally {
    server.close();
  }
}

try {
  await symlink(join(root, 'node_modules'), join(temp, 'node_modules'), 'dir');
  const mobile = join(root, 'apps/mobile');
  const apps = (await readdir(mobile, { withFileTypes: true }))
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules');
  assert.ok(apps.some(({ name }) => name === 'employee'), 'Employee app missing');
  for (const { name } of apps) {
    const app = join(mobile, name);
    await run(app, bin('expo'), ['install', '--check']);
    await run(app, bin('expo-doctor'), []);
    await prebuild(app, join(temp, name));
    const output = join(temp, 'export-' + name);
    for (const platform of name === 'employee' ? ['all'] : ['ios', 'android']) {
      const dest = platform === 'all' ? output : join(output, platform);
      await run(app, bin('expo'), ['export', '--platform', platform, '--max-workers', '2', '--output-dir', dest]);
      const { fileMetadata } = JSON.parse(await readFile(join(dest, 'metadata.json'), 'utf8'));
      for (const key of platform === 'all' ? ['ios', 'android'] : [platform]) {
        const { bundle, assets } = fileMetadata[key];
        await access(join(dest, bundle));
        for (const asset of assets) await access(join(dest, asset.path));
      }
    }
    if (name === 'employee') await browserTests(output);
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}
