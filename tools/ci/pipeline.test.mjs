import { lanes, verifySoftware } from './software.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

function runner(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'rmz-pipeline-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ['bin', 'scripts', 'tools/ci']) mkdirSync(join(cwd, dir), { recursive: true });
  copyFileSync(new URL('cloud-build.sh', import.meta.url), join(cwd, 'tools/ci/cloud-build.sh'));
  writeFileSync(join(cwd, '.node-version'), process.versions.node);
  writeFileSync(join(cwd, 'package.json'), JSON.stringify(pkg));
  for (const [name, body] of Object.entries(pkg.scripts)) {
    if (!name.includes('/')) writeFileSync(join(cwd, 'scripts', name), body);
  }

  // The isolated PATH has no real package manager. Follow the actual && chains
  // under Bash, tracing leaf commands without invoking installers or test suites.
  const bin = join(cwd, 'bin');
  symlinkSync('/bin/cat', join(bin, 'cat'));
  symlinkSync('/usr/bin/dirname', join(bin, 'dirname'));
  for (const cmd of ['npm', 'pnpm', 'node', 'tsx', 'turbo', 'eslint', 'tsc']) {
    writeFileSync(join(bin, cmd), `#!/bin/bash
tool=${cmd}
if [[ $tool == node && $1 == -p ]]; then exec "$NODE" "$@"; fi
if [[ $tool == pnpm && $1 == --version ]]; then echo "$VERSION"; exit 0; fi
echo "$tool $*"
if [[ -n "$FAIL" && "$tool $*" == "$FAIL"* ]]; then exit 17; fi
if [[ $tool == pnpm ]]; then
  if [[ $1 == run ]]; then shift; fi
  if [[ -f "scripts/$1" ]]; then exec /bin/bash "scripts/$1"; fi
fi
exit 0
`, { mode: 0o755 });
  }
  return (args = [], status = 0, fail = '') => {
    const result = spawnSync('/bin/bash', ['tools/ci/cloud-build.sh', ...args], {
      cwd, encoding: 'utf8', timeout: 10000,
      env: { PATH: bin, NODE: process.execPath, VERSION: pkg.packageManager.split('@')[1], FAIL: fail },
    });
    assert.equal(result.status, status, result.error?.message ?? result.stderr + result.stdout);
    return result.stdout;
  };
}

test('default build uses the frozen install and runs standards, type, lint, service and mobile checks', (t) => {
  const trace = runner(t)();
  assert.ok(trace.split('\n').some((line) => line.startsWith('npm install ') && line.endsWith(pkg.packageManager)));
  assert.match(trace, /^pnpm install --frozen-lockfile$/m);
  for (const command of ['pnpm exec playwright install', 'pnpm run ci:verify', 'node tools/ci/standards.mjs',
    'node tools/ci/device-evidence.mjs', 'node --test tools/ci/*.test.mjs', 'turbo run typecheck',
    'tsc --project tsconfig.journeys.json', 'eslint ', 'tsx --test', 'node tools/ci/mobile.mjs',
    'node tools/ci/database.mjs', 'node packages/api-clients/tests/browser-journal.chromium.mjs',
    'pnpm exec vitest run --coverage --config vitest.pg.config.mts']) {
    assert.ok(trace.includes(command), `Missing ${command}\n${trace}`);
  }
  assert.match(trace, /^node --permission --allow-fs-read=\. --test --test-isolation=none .*services\/.*test\.mjs/m);
  assert.doesNotMatch(trace, /--release/);
});

test('explicit releases and tags both require release evidence and the verification pipeline', (t) => {
  const run = runner(t);
  for (const args of [['release'], ['verify', 'v1.0.0']]) {
    const trace = run(args);
    assert.match(trace, /pnpm run ci:release/);
    assert.match(trace, /node tools\/ci\/device-evidence\.mjs --release/);
    assert.match(trace, /node tools\/ci\/mobile\.mjs/);
  }
});

test('invalid targets stop before installation and failed steps propagate to Cloud Build', (t) => {
  const run = runner(t);
  assert.equal(run(['unknown'], 2), '');
  assert.doesNotMatch(run([], 17, 'pnpm install'), /pnpm run/);
  assert.doesNotMatch(run([], 17, 'eslint '), /node tools\/ci\/mobile\.mjs/);
  assert.doesNotMatch(run(['release'], 17, 'node tools/ci/device-evidence.mjs --release'), /pnpm ci:verify/);
});

test('software checks include every application and SQL lane without a promotion shortcut', (t) => {
  const script = pkg.scripts['ci:software'].split(' && ');
  assert.deepEqual(script, ['node tools/ci/standards.mjs', 'pnpm test:standards', 'pnpm typecheck',
    'pnpm lint', 'pnpm test', 'node tools/ci/software.mjs']);
  assert.deepEqual(lanes, ['ci:components', 'ci:mobile', 'test:postgres']);
  assert.equal(pkg.scripts['ci:applications'], 'pnpm ci:components && pnpm ci:mobile');
  assert.equal(pkg.scripts['ci:verify'], 'pnpm check && pnpm ci:applications && pnpm test:postgres');
  assert.equal(pkg.scripts['ci:components'], 'pnpm test:services && pnpm test:ownership && pnpm contracts:check && pnpm test:specs && pnpm test:coverage && pnpm test:packaging && pnpm test:browser-journal && pnpm build:web');
  assert.equal(pkg.scripts['ci:mobile'], 'node tools/ci/mobile.mjs');
  const run = runner(t);
  assert.equal(run(['software'], 2), '');
  assert.match(run([], 17, 'node tools/ci/database.mjs'), /node tools\/ci\/database.mjs/);
  assert.doesNotMatch(run([], 17, 'node tools/ci/device-evidence.mjs'), /pnpm ci:applications/);
});

test('parallel software verification waits for cleanup and preserves every failed lane', async () => {
  const finished = [];
  await assert.rejects(verifySoftware(async name => {
    if (name !== 'ci:mobile') throw new Error(name);
    await new Promise(resolve => setImmediate(resolve));
    finished.push(name);
  }), error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors.map(e => e.message), ['ci:components', 'test:postgres']);
    assert.deepEqual(finished, ['ci:mobile']);
    return true;
  });
  const ran = [];
  await verifySoftware(async name => { ran.push(name); });
  assert.deepEqual(ran, lanes);
});
