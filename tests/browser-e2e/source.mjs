import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Include local edits and new source files. A commit ID alone misses both.
export function browserSource() {
  const paths = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--',
    'apps', 'packages', 'services', 'tools/headrun', 'tools/assurance/redact-browser-report.mjs', 'tests/browser-e2e', 'specs',
    'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig*.json'], { encoding: 'utf8' });
  const files = [...new Set(paths.split('\0').filter(Boolean))].sort();
  const hash = createHash('sha256');
  for (const path of files) {
    hash.update(path).update('\0').update(createHash('sha256').update(readFileSync(path)).digest());
  }
  return { files: files.length, sha256: hash.digest('hex') };
}
if (import.meta.main) console.log(JSON.stringify(browserSource()));
