import { readFileSync } from 'node:fs';

import { campusTheme } from '@rmz/design-tokens';
import { chromium } from 'playwright';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import { Action, Card, CardGrid, Detail, Field, ItemList, ListDetail, PortalShell, Status, webTheme } from '../src';

function sample() {
  const children = [
    h(CardGrid, { key: 'cards' },
      h(Card, { title: 'On site', description: 'Arrivals today' }, h(Status, { state: 'success' }, '18 guests checked in')),
      h(Card, { title: 'Upcoming' }, h(Status, { state: 'pending' }, '4 visitors expected')),
      h(Card, { title: 'Parcels' }, h(Action, { tone: 'secondary', busy: true }, 'Checking collection status'))),
    h('dl', { key: 'summary', className: 'rmz-metrics' },
      h('div', null, h('dt', null, 'Guests'), h('dd', null, '18'))),
    h(ListDetail, {
      key: 'visits', list: h(Card, { title: 'Expected guests' },
        h(Field, { label: 'Find an invitation', hint: 'Use the invitation reference' }),
        h(ItemList, null, h('a', { href: '#selected' }, 'Review group arrival'), h('a', { href: '#next' }, 'Next visit'))),
    }, h(Card, { id: 'selected', title: 'Group arrival' },
      h(Detail, { items: [{ label: 'Location', value: 'Welcome desk · North entrance' }, { label: 'Reference', value: 'x'.repeat(52) }] }),
      h(Action, { tone: 'secondary' }, 'View guests'),
      h(Action, { tone: 'danger' }, 'Cancel this invitation'))),
  ];
  return renderToStaticMarkup(h(PortalShell, {
    eyebrow: 'Front office', title: 'Reception', scope: 'Campus A · Tower B',
    description: 'Review arrivals and outstanding collections for this desk.',
    nav: [{ label: 'Visitors', href: '#selected', current: true }, { label: 'Parcels', href: '#next' }],
    actions: h(Action, null, 'Check in a visitor'), children,
  }));
}

test('server HTML supports keyboard skip, token colours, reduced motion and responsive reflow in Chromium', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1280, height: 900 } });
    const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
    await page.setContent(`<!doctype html><html lang="en"><style>${css}</style><body>${sample()}</body></html>`);
    await page.keyboard.press('Tab');
    expect(await page.getByRole('link', { name: 'Skip to content' }).evaluate((a) => document.activeElement === a)).toBe(true);
    await page.keyboard.press('Enter');
    expect(await page.getByRole('main').evaluate((node) => document.activeElement === node)).toBe(true);
    await page.keyboard.press('Tab');
    const button = page.getByRole('button', { name: 'Check in a visitor' });
    const feedback = await button.evaluate((el, palette) => {
      const css = getComputedStyle(el);
      const probe = document.createElement('span');
      document.body.append(probe);
      function asComputed(value: string) {
        probe.style.color = value;
        return getComputedStyle(probe).color;
      }
      const result = {
        focused: document.activeElement === el && el.matches(':focus-visible') && css.outlineStyle !== 'none',
        accent: css.outlineColor === asComputed(palette.colors.focus),
        fill: css.backgroundColor === asComputed(palette.actions.primary.face),
        label: css.color === asComputed(palette.actions.primary.label),
        radius: parseFloat(css.borderTopLeftRadius) === palette.radii.button,
        target: el.getBoundingClientRect().height >= palette.target.standard,
        transition: css.transitionDuration,
      };
      probe.remove();
      return result;
    }, campusTheme);
    expect(feedback).toEqual({ focused: true, accent: true, fill: true, label: true, radius: true, target: true, transition: '0s' });
    await page.keyboard.down('Space');
    expect(await button.evaluate(el => getComputedStyle(el).boxShadow)).not.toBe('none');
    await page.keyboard.up('Space');
    expect(await button.evaluate(el => getComputedStyle(el).boxShadow)).toBe('none');
    for (const value of ['no-preference', 'reduce']) {
      const client = await page.context().newCDPSession(page);
      await client.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-transparency', value }] });
      expect(await page.evaluate((mode) => matchMedia(`(prefers-reduced-transparency: ${mode})`).matches, value)).toBe(true);
      const mismatch = await page.evaluate(({ colors, actions }) => {
        const failures: string[] = [];
        const probe = document.createElement('span');
        document.body.append(probe);
        function check(selector: string, key: 'backgroundColor' | 'color' | 'borderTopColor', token: string) {
          probe.style.color = token;
          const style = getComputedStyle(document.querySelector(selector)!);
          if (style[key] !== getComputedStyle(probe).color) failures.push(selector + ' ' + key);
        }
        check('.rmz-shell', 'backgroundColor', colors.paper);
        check('header', 'backgroundColor', colors.paper);
        check('h1', 'color', colors.ink);
        check('.rmz-description', 'color', colors.muted);
        check('.rmz-input', 'backgroundColor', colors.white);
        check('.rmz-input', 'borderTopColor', colors.border);
        check('.rmz-metrics', 'backgroundColor', colors.ink);
        check('.rmz-metrics dd', 'color', colors.lime);
        check('.rmz-metrics dt', 'color', colors.mutedOnInk);
        check('.rmz-list li + li', 'borderTopColor', colors.rule);
        check('[data-state="success"] svg', 'color', colors.success);
        check('[data-state="pending"] svg', 'color', colors.warning);
        for (const tone of ['primary', 'secondary', 'danger', 'disabled'] as const) {
          const selector = tone === 'disabled' ? 'button:disabled' : `button[data-tone="${tone}"]:enabled`;
          check(selector, 'backgroundColor', actions[tone].face);
          check(selector, 'color', actions[tone].label);
        }
        probe.remove();
        return failures;
      }, campusTheme);
      expect(mismatch, 'prefers-reduced-transparency: ' + value).toEqual([]);
      await client.detach();
    }
    expect(await page.getByRole('button', { name: 'Checking collection status' }).isDisabled()).toBe(true);
    expect(await page.getByLabel('Find an invitation').count()).toBe(1);
    for (const [width, zoom] of [[1280, 1], [768, 1], [320, 1], [320, 2]]) {
      await page.setViewportSize({ width, height: 820 });
      const measurements = await page.evaluate((scale) => {
        document.documentElement.style.fontSize = `${scale * 100}%`;
        const nodes = document.querySelectorAll<HTMLElement>('html, main, header, nav, section, button, ul, dl, dd');
        const detail = document.querySelector('.rmz-list-detail')!;
        return {
          overflow: Array.from(nodes).filter((n) => n.scrollWidth > n.clientWidth + 1).map((n) => n.tagName),
          sideBySide: detail.children[0].getBoundingClientRect().y === detail.children[1].getBoundingClientRect().y,
        };
      }, zoom);
      expect(measurements.overflow, `width ${width}, scale ${zoom}`).toEqual([]);
      expect(measurements.sideBySide).toBe(width > 750);
    }
  } finally {
    await browser.close();
  }
}, 30000);

test('portal text, controls, focus and visitor codes have sufficient contrast on their own surfaces', () => {
  const { colors, actions } = campusTheme;
  function luminance(hex: string) {
    expect(hex).toMatch(/^#[0-9a-f]{6}$/i);
    const [r, g, b] = [1, 3, 5].map(offset => {
      const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255;
      return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
    });
    return .2126 * r + .7152 * g + .0722 * b;
  }
  function contrast(foreground: string, background: string, minimum = 4.5) {
    const values = [luminance(foreground), luminance(background)];
    expect((Math.max(...values) + .05) / (Math.min(...values) + .05), foreground + ' on ' + background)
      .toBeGreaterThanOrEqual(minimum);
  }
  for (const surface of [colors.paper, colors.white, colors.subtle]) {
    for (const text of [colors.ink, colors.muted, colors.success, colors.warning, colors.danger]) contrast(text, surface);
    contrast(colors.focus, surface, 3);
    contrast(colors.border, surface, 3);
  }
  for (const text of [colors.onInk, colors.mutedOnInk, colors.lime]) contrast(text, colors.ink);
  for (const { label, face } of Object.values(actions)) contrast(label, face);
  contrast(colors.ink, colors.dangerSoft);
  contrast(colors.danger, colors.dangerSoft);
  contrast(webTheme['--rmz-qr-ink'], webTheme['--rmz-qr-paper'], 7);
});
