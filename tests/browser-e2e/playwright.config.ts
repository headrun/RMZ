import { defineConfig } from 'playwright/test';

const run = process.env.RMZ_RUN ?? 'local';
if (!/^[a-z0-9_-]+$/i.test(run)) throw new Error('Invalid run namespace');
const base = '../../.local/waves/browser-e2e/' + run;
export default defineConfig({
  testDir: '.', testMatch: '**/*.e2e.ts', timeout: 240_000, expect: { timeout: 15_000 },
  retries: 0, forbidOnly: true, workers: 2, fullyParallel: false,
  outputDir: base + '/results',
  reporter: [['list'], ['html', { outputFolder: base + '/html', open: 'never' }],
    ['json', { outputFile: base + '/report.json' }]],
  use: { browserName: 'chromium', actionTimeout: 16_000, navigationTimeout: 25_000,
    serviceWorkers: 'block', trace: 'off', screenshot: 'off', video: 'off' },
  projects: [
    { name: 'mobile-phone', grep: /@phone\b/, use: { viewport: { width: 390, height: 844 }, hasTouch: true } },
    { name: 'front-desk-tablet-portrait', grep: /@portrait\b/, use: { viewport: { width: 820, height: 1180 }, hasTouch: true } },
    { name: 'front-desk-tablet-landscape', grep: /@landscape\b/, use: { viewport: { width: 1180, height: 820 }, hasTouch: true } },
    { name: 'desktop', grep: /@desktop\b/, use: { viewport: { width: 1440, height: 900 }, hasTouch: false } },
  ],
});
