import assert from 'node:assert/strict';
import { operations } from '@rmz/contracts';
import type { BrowserContext, Page, TestInfo } from 'playwright/test';

const routes = Object.entries(operations).map(([name, op]) => ({
  name, method: op.method, path: new RegExp('^' + op.path.replace(/\{\w+\}/g, '[^/]+') + '$'),
}));

export class Sensors {
  private readonly faults = new Set<string>();
  private readonly events: { actor: string; operation: string; status: number; ms: number }[] = [];
  private readonly pages = new Map<Page, string>();
  private readonly exceptions: { pages: readonly Page[]; page?: Page; status: number; path: RegExp; consumed: boolean }[] = [];
  private readonly errors: { page: Page; status: number; url: string }[] = [];

  expectHTTP(page: Page | readonly Page[], status: number, path: RegExp) {
    assert(status >= 400 && status < 500 && !path.global);
    this.exceptions.push({ pages: Array.isArray(page) ? page : [page], status, path, consumed: false });
  }

  async install(context: BrowserContext, actor: string) {
    await context.exposeBinding('__rmzAudit', ({ page }, problem: string) => {
      this.faults.add((this.pages.get(page) ?? actor) + ' ' + problem);
    });
    await context.addInitScript(() => {
      const problems = new Set<string>();
      const warn = (message: string) => {
        if (!problems.has(message)) {
          problems.add(message);
          void (window as unknown as { __rmzAudit(message: string): Promise<void> }).__rmzAudit(message);
        }
      };
      const check = () => {
        const width = document.documentElement.scrollWidth;
        if (width > window.innerWidth + 2) warn('overflow ' + width + '/' + window.innerWidth);
        if (/\b(?:TypeError|RangeError|ReferenceError|SyntaxError|Error):[^\n]*\n\s*at\s|\n\s*at [^\n]+:\d+:\d+\)?\s*\n\s*at /.test(document.body?.innerText ?? '')) {
          warn('visible stack trace');
        }
      };
      addEventListener('DOMContentLoaded', () => {
        let queued = false;
        const queue = () => {
          if (queued) return;
          queued = true;
          requestAnimationFrame(() => { queued = false; check(); });
        };
        new MutationObserver(queue).observe(document.documentElement, {
          childList: true, subtree: true, attributes: true, characterData: true,
        });
        new ResizeObserver(queue).observe(document.documentElement);
        addEventListener('resize', queue);
        queue();
      });
    });
    context.on('page', page => {
      this.pages.set(page, actor);
      page.on('pageerror', error => this.faults.add(actor + ' uncaught ' + error.name + ' ' + error.message.slice(0, 90)));
      page.on('console', msg => {
        if (msg.type() !== 'error') return;
        const status = /^Failed to load resource: the server responded with a status of (4\d\d)/.exec(msg.text());
        if (status) this.errors.push({ page, status: Number(status[1]), url: msg.location().url });
        else this.faults.add(actor + ' console.error ' + msg.text().slice(0, 160).replace(/[\w-]{24,}|\d{6,}/g, '[redacted]'));
      });
    });
    context.on('response', response => {
      const path = new URL(response.url()).pathname;
      if (response.status() >= 500) this.faults.add(actor + ' HTTP ' + response.status());
      if (response.status() >= 400 && response.status() < 500) {
        const page = response.request().frame().page();
        const expected = this.exceptions.find(row => row.pages.includes(page) && !row.consumed &&
          row.status === response.status() && row.path.test(path));
        if (expected) { expected.consumed = true; expected.page = page; }
        else this.faults.add(actor + ' unexpected HTTP ' + response.status() + ' ' + path);
      }
    });
    context.on('requestfinished', request => {
      const path = new URL(request.url()).pathname.replace(/^\/_pilot\/[^/]+/, '');
      if (!path.startsWith('/api/')) return;
      const route = routes.find(r => request.method() === r.method && r.path.test(path));
      const ms = request.timing().responseEnd;
      const response = request.existingResponse();
      this.events.push({ actor, operation: route?.name ?? 'unrecognised', status: response?.status() ?? 0, ms });
    });
  }

  async finish(info: TestInfo) {
    for (const [page, actor] of this.pages) {
      if (page.isClosed()) continue;
      const delta = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      if (delta > 2) this.faults.add(actor + ' final overflow +' + delta);
    }
    for (const { page, status, url } of this.errors) {
      if (!this.exceptions.some(row => row.page === page && row.status === status && row.consumed &&
        url && row.path.test(new URL(url).pathname))) this.faults.add(this.pages.get(page) + ' console HTTP ' + status);
    }
    for (const row of this.exceptions) if (!row.consumed) this.faults.add('Expected HTTP ' + row.status + ' was absent');
    await info.attach('browser-api', { body: JSON.stringify(this.events), contentType: 'application/json' });
    assert.deepEqual([...this.faults], [], 'Browser failures: ' + [...this.faults].join(' | '));
    assert(new Set(this.events.filter(r => r.status === 200).map(r => r.actor.split('#')[0])).size >= 2,
      'Expected successful domain API responses in at least two applications');
  }
}
