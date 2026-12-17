import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { BrowserContext, TestInfo } from 'playwright/test';

// Every action runs against synthetic data, but a real navigation or input may
// still contain a working bearer link, a session cookie or an MFA credential.
// Rebuild an action timeline from an allowlist before Playwright sees the file.
function project(raw: string, actor: string) {
  const safe: string[] = [];
  for (const row of raw.split('\n').filter(Boolean)) {
    const e = JSON.parse(row);
    const { type, callId } = e;
    if (type === 'context-options') {
      const { version, origin, browserName, playwrightVersion, platform, wallTime, monotonicTime, sdkLanguage } = e;
      safe.push(JSON.stringify({ type, version, origin, browserName, playwrightVersion, platform, wallTime,
        monotonicTime, sdkLanguage, options: { viewport: e.options.viewport }, title: actor }));
    } else if (type === 'before') {
      safe.push(JSON.stringify({ type, callId, startTime: e.startTime, class: e.class, method: e.method,
        apiName: actor + ' · ' + e.method, params: {}, pageId: e.pageId }));
    } else if (type === 'after') {
      safe.push(JSON.stringify({ type, callId, endTime: e.endTime,
        ...(e.error && { error: { name: 'Error', message: 'Browser action failed' } }) }));
    }
  }
  return safe.join('\n') + '\n';
}

export class Traces {
  private readonly recordings = new Map<BrowserContext, string>();
  async start(context: BrowserContext, actor: string) {
    if (process.env.RMZ_TRACE !== '1') return;
    await context.tracing.start({ screenshots: false, snapshots: false, sources: false });
    this.recordings.set(context, actor);
  }
  async attach(info: TestInfo) {
    if (!this.recordings.size) return;
    const dir = await mkdtemp(join(tmpdir(), 'rmz-action-trace-'));
    try {
      const names: string[] = [];
      for (const [context, actor] of this.recordings) {
        const prefix = names.length / 2 + '-trace';
        const path = join(dir, 'input.zip');
        await context.tracing.stop({ path });
        const trace = execFileSync('unzip', ['-p', path, 'trace.trace'], { encoding: 'utf8', maxBuffer: 32_000_000 });
        await rm(path);
        await writeFile(join(dir, prefix + '.trace'), project(trace, actor));
        await writeFile(join(dir, prefix + '.network'), '');
        names.push(prefix + '.trace', prefix + '.network');
      }
      execFileSync('zip', ['-q', 'trace.zip', ...names], { cwd: dir });
      await info.attach('trace', { path: join(dir, 'trace.zip'), contentType: 'application/zip' });
    } finally { await rm(dir, { force: true, recursive: true }); }
  }
}
