// pnpm exec tsx tests/mobile/employee/frame-timing.ts against a running Employee preview.
import { chromium } from 'playwright';

const errors: string[] = [];

function intervals(frames: number[]) {
  const deltas = frames.slice(1).map((time, i) => time - frames[i]).sort((a, b) => a - b);
  const duration = frames[frames.length - 1] - frames[0];
  if (!deltas.length || !duration) throw new Error('No measurable animation frame intervals');
  const percentile = (p: number) => Number(deltas[Math.ceil(p * deltas.length) - 1].toFixed(2));
  return {
    intervalCount: deltas.length, durationMs: Math.round(duration),
    p50Ms: percentile(0.5), p95Ms: percentile(0.95), maxMs: percentile(1),
    over25ms: deltas.filter((delta) => delta > 25).length,
    averageFps: Number((1000 * deltas.length / duration).toFixed(1)),
  };
}

async function measure() {
  const browser = await chromium.launch(process.platform === 'darwin'
    ? { args: ['--enable-gpu', '--use-angle=metal'] } : {});
  try {
    const cdp = await browser.newBrowserCDPSession();
    const { gpu } = await cdp.send('SystemInfo.getInfo');
    const page = await browser.newPage({
      viewport: { width: 393, height: 852 }, deviceScaleFactor: 2,
      isMobile: true, hasTouch: true, timezoneId: 'Asia/Kolkata',
    });
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    const response = await page.goto(process.env.RMZ_URL || 'http://127.0.0.1:8081', {
      waitUntil: 'commit', timeout: 90_000,
    });
    if (!response?.ok()) throw new Error(`Preview returned ${response?.status()}`);
    await page.getByRole('button', { name: 'Show campus pass', exact: true }).waitFor({ timeout: 90_000 });

    // One continuous trace. Adjacent phases share an endpoint so a long frame is never skipped.
    const clock = await page.evaluateHandle(() => {
      const trace = {
        frames: [] as number[], id: 0,
        observe(time: number) {
          trace.frames.push(time);
          trace.id = requestAnimationFrame(trace.observe);
        },
      };
      trace.id = requestAnimationFrame(trace.observe);
      return trace;
    });
    const boundary = async (start: number, duration: number) => {
      const index = await page.waitForFunction(({ clock, start, duration }) => {
        const last = clock.frames.length - 1;
        return clock.frames[last] - clock.frames[start] >= duration ? last : 0;
      }, { clock, start, duration }, { timeout: 90_000 });
      return index.jsonValue();
    };
    const ambient = await boundary(0, 10_000);
    const interaction = await boundary(ambient, 5_000);

    for (const name of ['Campus', 'Activity', 'Me', 'Today']) {
      await page.getByRole('tab', { name, exact: true }).tap();
      await page.getByRole('tab', { name, exact: true, selected: true }).waitFor();
      await page.waitForTimeout(750);
    }
    const sheet = page.getByRole('dialog');
    for (const name of ['Show campus pass', 'Invite', 'Book']) {
      await page.getByRole('button', { name, exact: true }).tap();
      await sheet.waitFor();
      await page.waitForTimeout(750);
      await sheet.getByRole('button', { name: 'Close', exact: true }).tap();
      await sheet.waitFor({ state: 'detached', timeout: 5000 });
      await page.waitForTimeout(220);
    }
    const frames = await clock.evaluate((trace) => new Promise<number[]>((resolve) => {
      requestAnimationFrame(() => {
        cancelAnimationFrame(trace.id);
        resolve(trace.frames);
      });
    }));
    return {
      scope: 'Headless Chromium requestAnimationFrame callback intervals',
      browser: browser.version(), viewport: '393x852 @2',
      gpuCompositing: gpu.featureStatus?.gpu_compositing ?? 'unknown',
      renderer: gpu.auxAttributes?.glRenderer || gpu.devices[0]?.deviceString || 'unknown',
      coldStart: intervals(frames.slice(0, ambient + 1)),
      ambient: intervals(frames.slice(ambient, interaction + 1)),
      interaction: intervals(frames.slice(interaction)),
    };
  } finally {
    await browser.close();
  }
}

measure().catch((error: unknown) => {
  errors.push(String(error));
}).then((result) => {
  console.log(JSON.stringify({ ...result, errors }, null, 2));
  if (errors.length) process.exitCode = 1;
});
