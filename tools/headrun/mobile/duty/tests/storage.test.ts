import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import type * as Storage from '../storage';

test('late cleanup cannot erase a replacement duty or its pending work', async context => {
  const bundle = await build({
    entryPoints: ['tools/headrun/mobile/duty/storage.ts'], bundle: true, platform: 'browser',
    format: 'iife', globalName: 'DutyStorage', target: 'es2022', write: false,
  });
  const browser = await chromium.launch();
  context.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await page.goto('https://pilot.invalid');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const result = await page.evaluate(async () => {
    const library = (window as Window & { DutyStorage?: typeof Storage }).DutyStorage;
    if (!library) throw new Error('The test bundle did not load');
    const { browserShiftStorage } = library;
    const old = browserShiftStorage('security');
    const next = browserShiftStorage('security');
    const first = { sessionId: crypto.randomUUID(), version: 1, bindingId: 'gate-a' };
    const second = { ...first, sessionId: crypto.randomUUID() };
    await old.rememberRevocation(first);
    await old.saveSlot(0, 'original');
    await next.readRevocation();
    await next.forgetRevocation();
    await next.rememberRevocation(second);
    await next.readSlots();
    await next.clearSlot(0);
    await next.saveSlot(0, 'replacement');
    const outcomes = await Promise.allSettled([
      old.rememberRevocation(first), old.clearSlot(0), old.saveSlot(0, 'conflicting'),
    ]);
    const removal = await Promise.allSettled([old.forgetRevocation()]);
    const separate = browserShiftStorage('front-office');
    return {
      failed: [...outcomes, ...removal].map(item => item.status),
      retained: (await next.readRevocation())?.sessionId === second.sessionId,
      pending: (await next.readSlots())[0],
      isolated: await separate.readRevocation() === null && (await separate.readSlots())[0] === null,
    };
  });
  assert.deepEqual(result, {
    failed: ['rejected', 'rejected', 'rejected', 'rejected'], retained: true, pending: 'replacement', isolated: true,
  });
});
