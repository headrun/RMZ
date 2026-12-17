import { cp, mkdtemp, rm, symlink, readdir, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const root = fileURLToPath(new URL('../../', import.meta.url));
const products = ['rmz-portal', 'tenant-portal', 'partner-portal', 'visitor'];
const args = process.argv.slice(2);
const preview = args[0] === '--preview';
if (args.length && (!preview || args.length !== 2 || !products.includes(args[1]))) {
  throw new Error('Use pnpm preview:web ' + products.join(' | '));
}
const actual = (await readdir(join(root, 'apps/web'), { withFileTypes: true }))
  .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
  .map(entry => entry.name);
if (actual.sort().join() !== [...products].sort().join()) throw new Error('Review expected portal list');
// Keep generated tsconfig changes, type declarations and production assets separate
// from the active design work and from the next portal in the queue.
const scratch = await mkdtemp(join(tmpdir(), 'rmz-web-'));
try {
  await symlink(resolve(root, 'node_modules'), join(scratch, 'node_modules'), 'dir');
  await cp(join(root, 'tsconfig.base.json'), join(scratch, 'tsconfig.base.json'));
  for (const app of preview ? [args[1]] : products) {
    const path = 'apps/web/' + app;
    const cwd = join(scratch, path);
    const skip = new Set(['.next', '.turbo', 'node_modules', 'coverage', 'dist']);
    await cp(join(root, path), cwd, { recursive: true, filter: file =>
      !skip.has(file.split('/').at(-1)) && !file.split('/').at(-1).startsWith('.env') && !file.endsWith('.tsbuildinfo') });
    await symlink(join(root, path, 'node_modules'), join(cwd, 'node_modules'), 'dir');
    const port = String(3100 + products.indexOf(app));
    console.log(preview ? 'Synthetic ' + app + ' preview at http://127.0.0.1:' + port + '/preview' : 'Building ' + app);
    const command = preview ? ['dev', '--webpack', '--hostname', '127.0.0.1', '--port', port] : ['build', '--webpack'];
    const child = spawn(join(root, 'node_modules/.bin/next'), command, {
      cwd, stdio: 'inherit', env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', CI: '1' },
    });
    let stopping = false;
    const stop = () => {
      stopping = true;
      child.kill('SIGTERM');
    };
    if (preview) {
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    }
    const [code, signal] = await once(child, 'close');
    if (stopping) break;
    if (code !== 0) throw new Error(app + ' failed (' + (signal ?? code) + ')');
    if (!preview) await access(join(cwd, '.next/BUILD_ID'));
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
