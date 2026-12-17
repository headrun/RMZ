import { execFileSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBoundaries } from './boundaries.mjs';
import { checkIsolation, runIsolationContracts } from './isolation.mjs';
import { checkPresentation } from './presentation.mjs';
import { runRequiredSuite } from './required-suite.mjs';
import { checkStack } from './stack.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const excluded = new Set(['node_modules', 'dist', '.turbo', '.next', '.expo', 'coverage',
  '__tests__', 'tests', '__mocks__']);

// Inspect the working tree, including new files before the first commit. Exclude
// only generated native roots, so e.g. src/ios/ adapters are still checked.
async function collect(dir, files) {
  for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
    const path = dir + '/' + entry.name;
    if (excluded.has(entry.name) || /^apps\/mobile\/[^/]+\/(?:ios|android)$/.test(path)) continue;
    if (entry.isSymbolicLink()) throw new Error(path + ': source links bypass workspace ownership');
    if (entry.isDirectory()) await collect(path, files);
    else if (/\.(?:[cm]?[jt]sx?|css)$/i.test(path) && !/\.(?:test|spec|d)\.[cm]?[jt]sx?$/i.test(path)) {
      files.push({ path, text: await readFile(join(root, path), 'utf8') });
    }
  }
}

const files = [];
for (const tree of ['apps', 'packages', 'services']) await collect(tree, files);
const code = files.filter(({ path }) => !path.endsWith('.css'));
const issues = [
  ...await checkStack(root, (cwd) => JSON.parse(execFileSync(
    join(root, 'node_modules/.bin/expo'), ['config', '--json'],
    { cwd, encoding: 'utf8', timeout: 60_000, env: { ...process.env, EXPO_NO_TELEMETRY: '1' } },
  ))),
  ...checkBoundaries(code),
  ...checkPresentation(files),
  ...checkIsolation(code),
];
if (issues.length) {
  console.error(issues.sort().join('\n'));
  process.exitCode = 1;
} else {
  // The active theme can change. Require a working design contract for every revision.
  process.stdout.write(await runRequiredSuite(root, 'packages/design-tokens/tests/design.contract.ts',
    'verify accessible tokens and feedback for the selected design'));
  await runIsolationContracts(root, code);
  console.log(`RMZ workspace, ownership, isolation and presentation checks passed (${files.length} files).`);
}
