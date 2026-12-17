import type { Page } from 'playwright/test';
import { expect, type Device, type MultiActorWorld, type Slug } from '../world.ts';

const sizes = {
  phone: [390, 844], portrait: [820, 1180], landscape: [1180, 820], desktop: [1440, 900],
} satisfies Record<Device, [number, number]>;

export async function layout(world: MultiActorWorld, page: Page, app: Slug, state: string) {
  const results = [];
  for (const [device, [width, height]] of Object.entries(sizes)) {
    await page.setViewportSize({ width, height });
    const dimension = await page.evaluate(async slug => {
      await document.fonts.ready;
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const failures: string[] = [];
      const root = document.documentElement;
      if (root.scrollWidth > innerWidth + 2) failures.push('page wider than viewport');
      const controls = Array.from(document.querySelectorAll<HTMLElement>(
        'button, a, input, textarea, select, summary, [role="button"], [role="tab"], [role="radio"]',
      )).filter(node => {
        if (!node.checkVisibility({ checkVisibilityCSS: true }) || node.closest('[aria-hidden="true"],[inert]')) return false;
        const { width, height } = node.getBoundingClientRect();
        return width > 1 && height > 1;
      });
      let links = 0;
      // Report only structure and ordinal. Labels, URLs, codes and rendered
      // business data must not be written to the diagnostics attachment.
      for (const [position, node] of controls.entries()) {
        const id = node.tagName + '[' + position + ']';
        if (node instanceof HTMLAnchorElement) {
          links++;
          const href = node.getAttribute('href');
          if (!href || href === '#' || !(node.textContent?.trim() || node.ariaLabel)) failures.push(id + ' missing destination or label');
          else if (href.startsWith('#')) {
            const route = slug === 'tenant' && ['#departures', '#onboarding', '#settings'].includes(href);
            if (!route && !document.getElementById(href.slice(1))) failures.push(id + ' missing target');
          } else if (!(node.origin === location.origin && ['/', '/customer'].includes(node.pathname)) &&
              !(node.download && href.startsWith('data:text/csv'))) failures.push(id + ' unverified destination');
        }
        let bounds = node.getBoundingClientRect();
        // Native segmented inputs include a trailing letter-space after
        // the last character. Measure all six actual glyph cells against
        // the visible editor, then check the editor against its ancestors.
        if (node instanceof HTMLInputElement && node.autocomplete === 'one-time-code' &&
          node.parentElement?.matches('.digits') && getComputedStyle(node.parentElement).overflowX === 'clip') {
          const visual = node.parentElement.getBoundingClientRect();
          const cells = node.parentElement.querySelectorAll('[aria-hidden] span');
          const style = getComputedStyle(node);
          const pen = document.createElement('canvas').getContext('2d')!;
          pen.font = style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;
          const digit = pen.measureText('0').width;
          if (cells.length !== 6 || node.scrollLeft !== 0 || bounds.width < visual.width ||
            bounds.top !== visual.top || bounds.height !== visual.height) failures.push(id + ' incomplete code editor');
          cells.forEach((cell, i) => {
            const slot = cell.getBoundingClientRect();
            const left = bounds.left + parseFloat(style.paddingLeft) + i * (digit + parseFloat(style.letterSpacing));
            if (slot.left < visual.left - 1 || slot.right > visual.right + 1 || left < slot.left ||
                left + digit > slot.right || slot.width <= digit) failures.push(id + ' clipped code cell ' + i);
          });
          bounds = visual;
        }
        let scrollableX = false;
        let scrollableY = false;
        for (let parent = node.parentElement; parent; parent = parent.parentElement) {
          const { overflowX, overflowY } = getComputedStyle(parent);
          const clip = parent.getBoundingClientRect();
          // Off-screen content in a scrollport remains reachable. Clipping
          // before reaching any such scrollport leaves the control unusable.
          if (!scrollableX && /hidden|clip/.test(overflowX) &&
            (bounds.left < clip.left - 2 || bounds.right > clip.right + 2)) failures.push(id + ' clipped horizontally');
          if (!scrollableY && /hidden|clip/.test(overflowY) &&
            (bounds.top < clip.top - 2 || bounds.bottom > clip.bottom + 2)) failures.push(id + ' clipped vertically');
          scrollableX ||= /auto|scroll/.test(overflowX);
          scrollableY ||= /auto|scroll/.test(overflowY);
        }
        if (!scrollableX && (bounds.left < -2 || bounds.right > innerWidth + 2)) failures.push(id + ' outside viewport');
      }
      return { width: innerWidth, height: innerHeight, actions: controls.length, links, failures };
    }, app);
    const checks = { device, ...dimension };
    results.push(checks);
    expect.soft(checks, app + ' ' + state + ' ' + device).toMatchObject({ width, height, failures: [] });
    expect.soft(checks.actions, app + ' ' + state + ' ' + device).toBeGreaterThan(0);
  }
  await world.info.attach(app + '-' + state, { body: JSON.stringify(results), contentType: 'application/json' });
}
