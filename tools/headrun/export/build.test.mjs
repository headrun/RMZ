import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectBundle, publish, selectApps } from './build.mjs';

test('default and targeted builds only accept the six known portal paths', () => {
  assert.deepEqual(selectApps([]), ['customer', 'security', 'parking-valet', 'delivery-runner', 'facilities', 'front-office']);
  assert.deepEqual(selectApps(['security']), ['security']);
  for (const args of [['employee'], ['../admin'], ['security', 'security'], ['toString']]) {
    assert.throws(() => selectApps(args));
  }
});

async function fixture(t) {
  const scratch = await mkdtemp(join(tmpdir(), 'rmz-expo-test-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const dir = join(scratch, 'bundle');
  const scripts = '_expo/static/js/web';
  await mkdir(join(dir, scripts), { recursive: true });
  const html = join(dir, 'index.html');
  const entry = join(dir, scripts, 'entry-main.js');
  const lazy = join(dir, scripts, 'index-lazy.js');
  await writeFile(html, `<script src="/customer/${scripts}/entry-main.js" defer></script>`);
  await writeFile(entry, `const routes = ["./index.tsx", "./_layout.tsx"], chunk = "/customer/${scripts}/index-lazy.js";`);
  await writeFile(lazy, 'export default 1;');
  return { scratch, dir, html, entry, lazy };
}

test('reject missing HTML, entry scripts, lazy chunks, empty assets and unscoped URLs', async t => {
  const { dir, html, entry, lazy } = await fixture(t);
  const inspect = () => inspectBundle(dir, 'customer');
  const report = await inspect();
  assert.equal(report.app, 'employee');
  assert.equal(Object.keys(report.files).length, 3);
  assert.match(report.files['index.html'].sha256, /^[a-f0-9]{64}$/);
  await writeFile(lazy, 'const asset = "/security/assets/badge.png";');
  await assert.rejects(inspect, /unscoped/);
  await writeFile(lazy, '');
  await assert.rejects(inspect, /Empty/);
  await rm(lazy);
  await assert.rejects(inspect, /index-lazy/);
  await writeFile(entry, 'function context() { throw new Error("No modules in context"); }');
  await assert.rejects(inspect, /Missing Expo Router/);
  await rm(entry);
  await assert.rejects(inspect, /entry-main/);
  await writeFile(html, 'No bundle');
  await assert.rejects(inspect, /Missing Expo entry/);
  await rm(html);
  await assert.rejects(inspect, /Missing index/);
});

test('reject symlinked artifacts and local build paths', async t => {
  const { dir, lazy, html } = await fixture(t);
  await writeFile(lazy, 'const path = "/expo-stage-random/app";');
  await assert.rejects(inspectBundle(dir, 'customer'), /Local build path/);
  await rm(lazy);
  await symlink(html, lazy);
  await assert.rejects(inspectBundle(dir, 'customer'), /non-file/);
});

test('replacing a verified app preserves siblings and restores it on failed publication', async t => {
  const { scratch, dir } = await fixture(t);
  const dest = join(scratch, 'result');
  const report = await inspectBundle(dir, 'customer');
  const sibling = join(dest, 'site/admin/index.html');
  await mkdir(join(dest, 'site/admin'), { recursive: true });
  await writeFile(sibling, 'admin');
  await publish(scratch, 'customer', dir, report, dest);
  const verify = async () => {
    assert.equal(await readFile(sibling, 'utf8'), 'admin');
    assert.deepEqual(JSON.parse(await readFile(join(dest, 'manifests/customer.json'), 'utf8')), report);
    assert.deepEqual(await inspectBundle(join(dest, 'site/customer'), 'customer'), report);
  };
  await verify();
  await assert.rejects(publish(scratch, 'customer', dir, report, dest), { code: 'ENOENT' });
  await verify();
});
