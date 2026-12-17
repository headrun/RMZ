import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import type * as Reader from '../reader';

test('local image reader accepts a single pilot result and disposes pending images on lock', async context => {
  const bundle = await build({
    entryPoints: ['tools/headrun/mobile/duty/reader.ts'], bundle: true, platform: 'browser',
    format: 'iife', globalName: 'ImageReader', target: 'es2022', write: false,
  });
  const browser = await chromium.launch();
  context.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const requests: string[] = [];
  await page.route('**/*', route => {
    requests.push(route.request().url());
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
  });
  await page.goto('https://pilot.invalid');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const result = await page.evaluate(async () => {
    const library = (window as Window & { ImageReader?: typeof Reader }).ImageReader;
    if (!library) throw new Error('The test bundle did not load');
    Object.defineProperty(window, 'BarcodeDetector', { configurable: true, value: undefined });
    const bitmapFactory = window.createImageBitmap;
    Object.defineProperty(window, 'createImageBitmap', { configurable: true, value: undefined });
    const unsupported = library.pilotReader().scan === undefined;
    Object.defineProperty(window, 'createImageBitmap', { value: bitmapFactory });
    const fallback = library.pilotReader().scan;
    if (!fallback) throw new Error('Expected local decoding without BarcodeDetector');
    // Exercise the browser File and ImageBitmap APIs. Only the picker and
    // decoder results are synthetic. The reader never receives a typed code.
    const canvas = document.createElement('canvas');
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(body => body ? resolve(body) : reject(new Error('Image missing'))));
    const file = new File([blob], 'test.png', { type: 'image/png' });
    HTMLInputElement.prototype.click = function () {
      const source = new DataTransfer();
      source.items.add(file);
      this.files = source.files;
      this.dispatchEvent(new Event('change'));
    };
    const credential = 'pilot-' + crypto.randomUUID();
    const blankRejected = await fallback('desk-a', new AbortController().signal).then(() => false, () => true);
    const bitmaps: ImageBitmap[] = [];
    let codes = [credential];
    let suspended = false;
    let resume!: () => void;
    let begin!: () => void;
    const decoder = new Promise<void>(resolve => { resume = resolve; });
    const started = new Promise<void>(resolve => { begin = resolve; });
    const detector = {
      async detect(image: ImageBitmap) {
        bitmaps.push(image);
        if (suspended) {
          begin();
          await decoder;
        }
        return codes.map(rawValue => ({ rawValue }));
      }
    };
    Object.defineProperty(window, 'BarcodeDetector', { value: new Proxy(Object, {
      construct() { return detector; },
    }) });
    const { scan, drain } = library.pilotReader();
    if (!scan) throw new Error('Expected a supported decoder');
    const session = new AbortController();
    const first = await scan('desk-a', session.signal);
    const next = await scan('gate-a', session.signal);
    const rejected: boolean[] = [];
    for (const values of [[], [credential, credential], ['external-' + crypto.randomUUID()]]) {
      codes = values;
      rejected.push(await scan('desk-a', session.signal).then(() => false, () => true));
    }
    codes = [credential];
    suspended = true;
    const pending = scan('gate-a', session.signal).then(() => false, () => true);
    await started;
    session.abort();
    let drained = false;
    const draining = drain().then(() => { drained = true; });
    await new Promise(resolve => setTimeout(resolve, 0));
    const waited = !drained;
    resume();
    await draining;
    return {
      unsupported, blankRejected, rejected, waited, cancelled: await pending,
      scoped: first.readerId === 'desk-a' && next.readerId === 'gate-a' && first.scanId !== next.scanId &&
        first.presentationRef === credential && next.presentationRef === credential,
      disposed: bitmaps.length === 6 && bitmaps.every(image => image.width === 0),
    };
  });
  assert.deepEqual(result, {
    unsupported: true, blankRejected: true, rejected: [true, true, true], waited: true, cancelled: true, scoped: true, disposed: true,
  });
  assert.deepEqual(requests, ['https://pilot.invalid/']);
});
