import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Playwright's HTML reporter stores field contents in a step title separately
// from the trace. Keep test titles, outcomes, timings and attachments intact.
const digest = input => createHash('sha256').update(input).digest('hex');
const archive = /data:application\/zip;base64,([A-Za-z0-9+/=]+)/g;
const privateInput = /^(?:Fill|Type|Press sequentially|Insert text|Set input files|Set files)\b/i;
const redact = value => value.replace(/[\w.+-]+@(?:[\w.-]+\.)+\w+/g, '[address]')
  .replace(/\b\d{6,8}\b/g, '[code]').replace(/(?:[a-zA-Z0-9_-]){32,}/g, '[reference]')
  .replace(/(\/invitation)[?#][^\s"']+/g, '$1');
const run = process.argv[2] ?? 'verification';
assert(/^[\w-]+$/.test(run));
const folder = fileURLToPath(new URL('../../.local/waves/browser-e2e/' + run + '/', import.meta.url));
const html = join(folder, 'html', 'index.html');
const raw = await readFile(html, 'utf8');
const matched = [...raw.matchAll(archive)];
assert.equal(matched.length, 1, 'Expected one Playwright HTML data archive');
const original = matched[0][1];
const cwd = await mkdtemp(join(folder, 'private-report-'));
const options = { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 };
let inputs = 0;
let changed = 0;
function clean(steps) {
  for (const step of steps) {
    const field = privateInput.test(step.title);
    if (field) inputs++;
    for (const key of ['title', 'subtitle', 'snippet']) {
      if (typeof step[key] !== 'string') continue;
      const label = field && key === 'title' ? 'Enter private input' : redact(step[key]);
      if (step[key] !== label) changed++;
      step[key] = label;
    }
    clean(step.steps ?? []);
  }
}
try {
  await writeFile(join(cwd, 'original.zip'), Buffer.from(original, 'base64'), { mode: 0o600 });
  const names = execFileSync('unzip', ['-Z1', 'original.zip'], options).trim().split('\n');
  assert(names.includes('report.json') && new Set(names).size === names.length);
  assert(names.every(n => /^(?:report|[a-f\d]+)\.json$/.test(n)));
  for (const name of names) {
    const source = execFileSync('unzip', ['-p', 'original.zip', name], options);
    const data = JSON.parse(source);
    if (name !== 'report.json') {
      for (const test of data.tests) for (const attempt of test.results) clean(attempt.steps);
    }
    await writeFile(join(cwd, name), name === 'report.json' ? source : JSON.stringify(data));
  }
  if (changed) {
    execFileSync('zip', ['-Xq', 'masked.zip', ...names], options);
    execFileSync('unzip', ['-tq', 'masked.zip'], options);
    const masked = (await readFile(join(cwd, 'masked.zip'))).toString('base64');
    const output = raw.replace(original, masked);
    await writeFile(join(cwd, 'index.html'), output, { mode: 0o600 });
    await rename(join(cwd, 'index.html'), html);
    console.log('Updated step labels', { inputs, changed, before: digest(raw), after: digest(output) });
  } else console.log('No private input labels found.');
} finally {
  await rm(cwd, { recursive: true, force: true });
}
