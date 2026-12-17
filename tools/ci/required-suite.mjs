import { execFile } from 'node:child_process';
import { normalize } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function runRequiredSuite(root, file, purpose, { env = {}, timeout = 60_000 } = {}) {
  const childEnv = { ...process.env, ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  try {
    const { stdout } = await run(process.execPath,
      ['--import', 'tsx', '--test', '--test-reporter=tap', file],
      { cwd: root, env: childEnv, timeout, encoding: 'utf8' });
    // Node counts an empty file as a passing test named after the file.
    // A skipped or TODO describe() can also leave the summary counts at zero.
    if (!/^# pass [1-9]\d*\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0$/m.test(stdout) ||
        /^ *(?:not )?ok \d+ .* # (?:SKIP|TODO)\b/m.test(stdout) ||
        stdout.includes(`# Subtest: ${normalize(file)}\n`)) {
      throw new Error(`${stdout}Expected passing node:test cases with no skipped, TODO or empty suites.`);
    }
    return stdout;
  } catch (error) {
    throw new Error(`${file}: ${purpose}.\n${error.stdout ?? ''}${error.message}`, { cause: error });
  }
}
