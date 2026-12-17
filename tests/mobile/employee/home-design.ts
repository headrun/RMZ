import type { Locator, Page } from 'playwright';
import { expect } from 'playwright/test';

import { campusTheme } from '../../../packages/design-tokens/src';

const { colors, type, radii, stroke, target } = campusTheme;

// The photographic Today view has no decorative loops in either preference.
// Press feedback and live changes to reduced motion are exercised in optics.ts.
export async function checkHomeMotion(page: Page, reduceMotion: boolean) {
  await expect.poll(() => page.evaluate(() => ({
    reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
    loops: document.getAnimations().filter((a) => a.effect?.getTiming().iterations === Infinity).length,
  }))).toEqual({ reduced: reduceMotion, loops: 0 });
}

export async function checkHomeSurface(control: Locator, kind: 'shortcut' | 'activity') {
  await expect.poll(() => control.evaluate((root, spec) => {
    const style = getComputedStyle(root);
    const reference = document.createElement('div').style;
    const palette = Object.fromEntries(Object.entries(spec.colors).map(([key, color]) => {
      reference.color = color;
      return [key, reference.color];
    }));
    const layers = [root, ...root.querySelectorAll('*')]
      .filter((node) => node.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
    const faces = layers.map((node) => getComputedStyle(node));
    const text = layers.filter((node) => node.childElementCount === 0 && node.textContent?.trim());
    return {
      solid: style.backgroundColor === palette.paper && style.opacity === '1',
      minTarget: root.clientWidth >= spec.target.minimum && root.clientHeight >= spec.target.minimum,
      flat: faces.every((face) => face.backdropFilter === 'none' && face.maskImage === 'none' &&
        face.boxShadow === 'none' && face.backgroundImage === 'none'),
      labels: text.map((node) => {
        const label = getComputedStyle(node);
        return { ink: label.color === palette.ink, size: parseFloat(label.fontSize) };
      }),
      divider: style.borderBottomColor === palette.rule && style.borderBottomWidth === spec.stroke.rule + 'px',
    };
  }, { colors, stroke, target }), { message: `Rendered ${kind} follows the opaque campus theme` }).toMatchObject({
    solid: true, minTarget: true, flat: true, divider: kind === 'activity',
    labels: expect.arrayContaining([{ ink: true, size: kind === 'shortcut' ? type.detail.fontSize : type.label.fontSize }]),
  });
}

export async function checkPassArtwork(control: Locator, reduced: boolean) {
  await expect.poll(() => control.evaluate((root, spec) => {
    const reference = document.createElement('div').style;
    const palette = Object.fromEntries(Object.entries(spec.colors).map(([key, color]) => {
      reference.color = color;
      return [key, reference.color];
    }));
    const photo = root.querySelector('[data-testid="campus-landscape"]');
    const glyph = root.querySelector('[data-testid="pass-glyph"]');
    const labels = [...root.querySelectorAll('*')].filter((node) => node.childElementCount === 0 &&
      ['Active', 'Campus pass'].includes(node.textContent || ''));
    const shade = [...(photo?.querySelectorAll('*') ?? [])].some((node) => {
      const image = getComputedStyle(node).backgroundImage;
      return image.includes('linear-gradient') && spec.shade.every((color) => {
        reference.color = color;
        return image.includes(reference.color);
      });
    });
    const image = photo?.querySelector('img');
    return {
      loaded: !!image?.complete && image.naturalWidth > 0,
      rounded: getComputedStyle(root).borderRadius === spec.radii.card + 'px',
      spruce: getComputedStyle(root).backgroundColor === palette.ink,
      lime: !!glyph && getComputedStyle(glyph).backgroundColor === palette.lime,
      light: labels.filter((label) => getComputedStyle(label).color === palette.onInk).length,
      solid: labels.filter((label) => getComputedStyle(label.parentElement!).backgroundColor === palette.ink).length,
      shade,
    };
  }, { colors, radii, shade: campusTheme.photoShade })).toEqual({
    loaded: true, rounded: true, spruce: true, lime: true, light: 2, solid: reduced ? 2 : 0, shade: !reduced,
  });
}

export async function checkOpenPass(code: Locator) {
  await expect.poll(() => code.evaluate((root, palette) => {
    const reference = document.createElement('div').style;
    reference.color = palette.white;
    const svg = root.querySelector('svg')!;
    const field = root.getBoundingClientRect();
    const symbol = svg.getBoundingClientRect();
    const quietZone = symbol.width * 4 / 25;
    const white = getComputedStyle(root).backgroundColor === reference.color;
    reference.color = palette.ink;
    return {
      white,
      ink: getComputedStyle(svg.querySelector('path')!).stroke === reference.color,
      square: field.width === field.height && symbol.width === symbol.height && symbol.width > 0,
      quiet: [field.right - symbol.right, field.bottom - symbol.bottom, symbol.left - field.left, symbol.top - field.top]
        .every((space) => Math.round(space) >= quietZone),
    };
  }, colors)).toEqual({ white: true, ink: true, square: true, quiet: true });
}
