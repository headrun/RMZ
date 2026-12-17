import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, readdir, rmdir, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { browserSource } from './source.mjs';

process.chdir(fileURLToPath(new URL('../../', import.meta.url)));
process.umask(0o077);
const root = '.local/waves/browser-e2e';
const lock = root + '/active.lock';
await mkdir(root, { recursive: true });
await mkdir(lock); // A second build must not remove files served by the first.
const env = { ...process.env, RMZ_TRACE: '1', RMZ_RUN: 'verification' };
const active = new Set();
function track(child) {
  active.add(child);
  child.once('exit', () => active.delete(child));
  return child;
}
async function run(argv, test = false) {
  const child = track(spawn(process.execPath, argv, { stdio: 'inherit',
    env: test ? { ...env, NODE_ENV: 'test' } : env }));
  const [code, signal] = await once(child, 'close');
  assert.equal(code, 0, argv.join(' ') + ' ended ' + (signal ?? code));
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  for (const child of active) child.kill('SIGTERM');
  process.exitCode = 1;
});
try {
  const flags = process.argv.slice(2);
  assert(flags.length === 0 || (flags.length === 1 && /^--workers=[1-9]\d*$/.test(flags[0])),
    'The full verification accepts only --workers=N');
  const initial = browserSource();
  console.log('Browser input', initial);
  const files = await readdir('tests/browser-e2e', { recursive: true });
  for (const file of files.filter(f => f.endsWith('.ts'))) {
    const content = await readFile('tests/browser-e2e/' + file, 'utf8');
    assert.doesNotMatch(content, /\b(?:test|describe)\.(?:only|skip|fixme|fail)\b|\.route(?:FromHAR)?\s*\(/, file);
  }
  await run(['node_modules/typescript/bin/tsc', '-p', 'tests/browser-e2e']);
  await run(['tools/headrun/export/build.mjs']);
  await run(['tests/browser-e2e/build.mjs']);
  const portals = track(fork('tests/browser-e2e/servers.mjs', [], { env }));
  const stopped = once(portals, 'exit');
  try {
    const [status] = await Promise.race([once(portals, 'message'), stopped]);
    assert.equal(status, 'ready', 'Next server startup');
    await run(['--import', 'tsx', 'tests/browser-e2e/probe.ts'], true);
    try {
      await run(['node_modules/playwright/cli.js', 'test', '-c', 'tests/browser-e2e/playwright.config.ts', ...flags], true);
    } finally {
      const report = root + '/' + env.RMZ_RUN + '/html/index.html';
      if ((await stat(report).catch(() => null))?.isFile()) {
        await run(['tools/assurance/redact-browser-report.mjs', env.RMZ_RUN]);
      }
    }
    assert.deepEqual(browserSource(), initial, 'Browser input changed during the run');
    await run(['--import', 'tsx', 'tests/browser-e2e/evidence.ts'], true);
  } finally {
    if (active.has(portals)) portals.kill('SIGTERM');
    await stopped;
  }
} finally { await rmdir(lock); }
