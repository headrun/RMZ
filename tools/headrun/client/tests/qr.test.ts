/// <reference path="../../portals/visitor/qrcode.d.ts" />
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { create } from 'qrcode';
import type * as Decoder from '../qr';

const employee = 'pilot-' + randomUUID();
const visitor = 'pilot-' + randomUUID();
const unrelated = 'https://pilot.invalid/unrelated';
const malformed = 'pilot-' + '-'.repeat(36);
const rejected = 'Present a single pilot pass';

function symbol(text: string) {
  const { size, data } = create(text).modules;
  return { size, data: Array.from(data) };
}

test('pilot QR image decoding stays local and scoped to the active scan', async t => {
  const bundle = await build({
    entryPoints: ['tools/headrun/client/qr.ts'], bundle: true, platform: 'browser',
    format: 'iife', globalName: 'PilotQR', target: 'es2022', write: false,
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const requests: string[] = [];
  await page.route('**/*', route => {
    requests.push(route.request().url());
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
  });
  await page.goto('https://pilot.invalid');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });

  await t.test('real QR pixels decode without a native reader, rejecting additional symbols', async () => {
    const scenarios = {
      single: [employee], large: [visitor], rotated: [employee], unsupported: [visitor],
      blank: [], foreign: [unrelated], malformed: [malformed], duplicate: [employee, employee],
      distinct: [visitor, employee], mixed: [employee, unrelated], cancelled: [visitor],
    };
    const frames = Object.entries(scenarios).map(([name, texts]) => ({ name, symbols: texts.map(symbol) }));
    const results = await page.evaluate(async frames => {
      const { decodePilotQR } = (window as Window & { PilotQR?: typeof Decoder }).PilotQR!;
      const outcomes: Record<string, string> = {};
      for (const { name, symbols } of frames) {
        Object.defineProperty(window, 'BarcodeDetector', { configurable: true,
          value: name === 'unsupported' ? class {
            constructor() { throw new DOMException('Unavailable format', 'NotSupportedError'); }
          } : undefined,
        });
        const canvas = document.createElement('canvas');
        const cell = name === 'large' ? 56 : 6;
        canvas.height = 44 * cell;
        canvas.width = Math.max(1, symbols.length) * canvas.height;
        const context = canvas.getContext('2d')!;
        context.fillStyle = 'white';
        context.fillRect(0, 0, canvas.width, canvas.height);
        if (name === 'rotated') {
          context.translate(canvas.width, 0);
          context.rotate(Math.PI / 2);
        }
        context.fillStyle = 'black';
        symbols.forEach(({ size, data }, index) => {
          data.forEach((dark, i) => {
            if (dark) context.fillRect(index * canvas.height + (4 + i % size) * cell,
              (4 + Math.floor(i / size)) * cell, cell, cell);
          });
        });
        const bitmap = await createImageBitmap(canvas);
        const controller = new AbortController();
        try {
          const reading = decodePilotQR(bitmap, controller.signal);
          if (name === 'cancelled') controller.abort();
          outcomes[name] = await reading;
        } catch (error) {
          outcomes[name] = error instanceof DOMException ? error.name : (error as Error).message;
        } finally {
          bitmap.close();
        }
      }
      return outcomes;
    }, frames);
    assert.deepEqual(results, {
      single: employee, large: visitor, rotated: employee, unsupported: visitor,
      blank: rejected, foreign: rejected, malformed: rejected, duplicate: rejected,
      distinct: rejected, mixed: rejected, cancelled: 'AbortError',
    });
  });

  await t.test('native results must be unique, well formed, within bounds and current', async () => {
    const results = await page.evaluate(async ({ employee, unrelated, malformed }) => {
      const { decodePilotQR } = (window as Window & { PilotQR?: typeof Decoder }).PilotQR!;
      const outcomes: Record<string, string> = {};
      const formats: string[][] = [];
      const scenarios: Record<string, unknown[]> = {
        valid: [employee], blank: [], duplicate: [employee, employee], mixed: [employee, unrelated],
        malformed: [malformed], trailing: [employee + '\n'], nonText: [[employee]],
        before: [employee], late: [employee],
        closed: [employee], wide: [employee], oversized: [employee],
      };
      for (const [name, values] of Object.entries(scenarios)) {
        Object.defineProperty(window, 'BarcodeDetector', { configurable: true, value: new Proxy(Object, {
          construct(_target, [options]) {
            formats.push(options.formats);
            return { async detect() { return values.map(rawValue => ({ rawValue })); } };
          },
        }) });
        const canvas = document.createElement('canvas');
        canvas.width = name === 'wide' ? 4097 : name === 'oversized' ? 4096 : 64;
        canvas.height = name === 'oversized' ? 3073 : 64;
        const bitmap = await createImageBitmap(canvas);
        const controller = new AbortController();
        try {
          if (name === 'closed') bitmap.close();
          if (name === 'before') controller.abort();
          const reading = decodePilotQR(bitmap, controller.signal);
          if (name === 'late') controller.abort();
          outcomes[name] = await reading;
        } catch (error) {
          outcomes[name] = error instanceof DOMException ? error.name : (error as Error).message;
        } finally {
          bitmap.close();
        }
      }
      return { outcomes, formats };
    }, { employee, unrelated, malformed });
    assert.deepEqual(results.outcomes, {
      valid: employee, blank: rejected, duplicate: rejected, mixed: rejected,
      malformed: rejected, trailing: rejected, nonText: rejected, before: 'AbortError', late: 'AbortError',
      closed: rejected, wide: rejected, oversized: rejected,
    });
    assert.deepEqual(results.formats, Array(8).fill(['qr_code']));
  });

  assert.deepEqual(requests, ['https://pilot.invalid/']);
  assert.deepEqual(await page.context().storageState({ indexedDB: true }), { cookies: [], origins: [] });
  assert.equal(await page.evaluate(() => sessionStorage.length), 0);
});
