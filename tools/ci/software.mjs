// Each lane owns distinct output paths. Mobile and web builds use disposable
// copies, only the component tests write coverage, SQL suites own their sockets.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

export const lanes = ['ci:components', 'ci:mobile', 'test:postgres'];

async function run(script) {
  const child = spawn('pnpm', ['run', script], { stdio: 'inherit' });
  const [code, signal] = await once(child, 'close');
  if (code !== 0) throw new Error(script + ' failed (' + (signal ?? code) + ')');
}

export async function verifySoftware(execute = run) {
  // Wait for all children to close, including teardown after a sibling failed.
  const results = await Promise.allSettled(lanes.map(async name => execute(name)));
  const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
  if (errors.length) throw new AggregateError(errors, 'Software verification failed');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await verifySoftware();
  console.log('PASS software verification. Device reports and promotion are separate gates.');
}
