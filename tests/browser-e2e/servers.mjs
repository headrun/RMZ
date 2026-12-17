import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { selectPortals } from '../../tools/headrun/next/build.mjs';

const children = [];
let stopping = false;
async function stop(code) {
  if (stopping) return;
  stopping = true;
  await Promise.all(children.map(async child => {
    if (child.exitCode === null && !child.signalCode) {
      const closed = once(child, 'exit');
      child.kill('SIGTERM');
      await closed;
    }
  }));
  process.exitCode = code;
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void stop(0));
try {
  for (const [index, slug] of selectPortals([]).entries()) {
    const { cwd } = JSON.parse(await readFile('.local/waves/browser-e2e/next/' + slug + '.json', 'utf8'));
    assert(cwd.startsWith('.local/waves/browser-e2e/next/' + slug + '-') && !cwd.includes('..'));
    const port = 41930 + index;
    const child = spawn(process.execPath, [resolve('node_modules/next/dist/bin/next'), 'start',
      '--hostname', '127.0.0.1', '--port', String(port)], {
      cwd, stdio: 'inherit', env: { PATH: process.env.PATH, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1' },
    });
    children.push(child);
    child.once('exit', () => { if (!stopping) void stop(1); });
    for (let n = 0; ; n++) {
      const probe = await fetch('http://127.0.0.1:' + port + '/' + slug, { redirect: 'error', signal: AbortSignal.timeout(5000) })
        .catch(() => null);
      if (probe?.status === 200 && (await probe.text()).includes('/' + slug + '/_next/static/')) break;
      assert(!stopping && n < 100, 'Cannot start ' + slug);
      await pause(150);
    }
    console.log('Ready', slug, port);
  }
} catch (e) { await stop(1); throw e; }

if (!stopping) process.send?.('ready');
