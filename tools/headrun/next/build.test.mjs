import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtempDisposable, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspectBundle, selectPortals } from './build.mjs';

test('only the four portals can be selected', () => {
  assert.deepEqual(selectPortals([]), ['admin', 'partner', 'tenant', 'visitor']);
  assert.deepEqual(selectPortals(['visitor', 'partner']), ['visitor', 'partner']);
  for (const input of [['preview'], ['admin', 'admin'], ['../admin'], ['customer'], ['__proto__']]) {
    assert.throws(() => selectPortals(input));
  }
});

const script = 'self.__next_f.push([1,"Hydrate"]);';
const html = `<link rel="stylesheet" href="/tenant/_next/static/main.css">
<script async src="/tenant/_next/static/main.js?v=123"></script><script>${script}</script>`;

async function assets(out) {
  await mkdir(join(out, '_next/static'), { recursive: true });
  await writeFile(join(out, '_next/static/main.css'), 'body {}');
  await writeFile(join(out, '_next/static/main.js'), 'self.__next_f = [];');
  await writeFile(join(out, 'index.html'), html);
}

test('manifest covers each file and hashes exactly the inline script for CSP', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'rmz-next-'));
  await assets(dir.path);
  const report = await inspectBundle(dir.path, 'tenant');
  assert.equal(report.app, 'tenant-portal');
  assert.equal(report.basePath, '/tenant');
  assert.deepEqual(report.inlineScriptHashes, ['sha256-' + createHash('sha256').update(script).digest('base64')]);
  assert.equal(Object.keys(report.files).length, 3);
  assert.deepEqual(report.files['index.html'], {
    bytes: Buffer.byteLength(html), sha256: createHash('sha256').update(html).digest('hex'),
  });
});

test('rejects unscoped or missing assets, preview links and extra pages', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'rmz-next-'));
  await assets(dir.path);
  for (const url of ['/partner/_next/static/main.js', '/_next/static/main.js', '/tenant/_next/static/absent.js',
    'https://example.org/tenant/_next/static/main.js', '/tenant/_next/static/../../index.html']) {
    await writeFile(join(dir.path, 'index.html'), html.replace('/tenant/_next/static/main.js', url));
    await assert.rejects(inspectBundle(dir.path, 'tenant'), /Missing or unscoped asset/);
  }
  await writeFile(join(dir.path, 'index.html'), html + '<a href="/preview">Sample</a>');
  await assert.rejects(inspectBundle(dir.path, 'tenant'), /Preview link/);
  await writeFile(join(dir.path, 'index.html'), html);
  await writeFile(join(dir.path, 'preview.html'), html);
  await assert.rejects(inspectBundle(dir.path, 'tenant'), /preview.html/);
});

test('a symlink in a static export is never included', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'rmz-next-'));
  await assets(dir.path);
  await symlink('main.js', join(dir.path, '_next/static/link.js'));
  await assert.rejects(inspectBundle(dir.path, 'tenant'), /Unexpected non-file/);
});
