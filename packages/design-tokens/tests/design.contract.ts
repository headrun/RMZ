import assert from 'node:assert/strict';
import test from 'node:test';

import { campusTheme, glassTokens, springs } from '../src';

type Palette = Record<'text' | 'muted' | 'base' | 'solid', string>;

// Photo overlays and individual image crops need additional rendered checks.
function luminance(role: string, hex: string) {
  assert.match(hex, /^#(?:[\da-f]{3}f?|[\da-f]{6}(?:ff)?)$/i, `${role} needs an opaque sRGB hex color`);
  const rgb = hex.length <= 5 ? hex.slice(1, 4).replace(/./g, '$&$&') : hex.slice(1, 7);
  const [r, g, b] = [0, 2, 4].map((offset) => {
    const value = Number.parseInt(rgb.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function checkContrast(colors: Palette) {
  for (const text of ['text', 'muted'] as const) {
    for (const surface of ['base', 'solid'] as const) {
      const a = luminance(text, colors[text]);
      const b = luminance(surface, colors[surface]);
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      assert.ok(ratio >= 4.5, `${text} on ${surface} needs at least 4.5:1 contrast, got ${ratio}:1`);
    }
  }
}

const light = { text: '#132541', muted: '#767676', base: '#fff', solid: '#fefefe' };

test('body and muted text meet 4.5:1 on both opaque surfaces across palettes', () => {
  checkContrast(glassTokens.colors);
  checkContrast(light);
});

test('contrast on each opaque surface must pass before rounding', () => {
  assert.throws(() => checkContrast({ ...light, text: '#777' }), /text on base/);
  assert.throws(() => checkContrast({ ...light, solid: '#fdfdfd' }), /muted on solid/);
  assert.throws(() => checkContrast({ ...light, solid: '#ffffff80' }), /solid needs an opaque/);
});

type Action = Record<'face' | 'label' | 'edge', string>;
type Spring = { stiffness: number; damping: number; mass: number };
type Presets = { snappy: Spring; fluid: Spring; ambient: { duration: number } };

function positive(role: string, value: number) {
  assert.ok(Number.isFinite(value) && value > 0, `${role} must be finite and positive, got ${value}`);
}

function checkAction(action: Action) {
  const face = luminance('face', action.face);
  const label = luminance('label', action.label);
  luminance('edge', action.edge);
  const ratio = (Math.max(face, label) + 0.05) / (Math.min(face, label) + 0.05);
  assert.ok(ratio >= 4.5, `action label needs 4.5:1 contrast, got ${ratio}:1`);
}

test('every action has opaque faces and edges with legible text, including safety and disabled states', () => {
  for (const color of Object.values(campusTheme.colors)) luminance('surface', color);
  for (const action of Object.values(campusTheme.actions)) checkAction(action);
  const alternate = { face: '#211', label: '#fed', edge: '#ace' };
  checkAction(alternate);
  assert.throws(() => checkAction({ ...alternate, face: '#11223380' }), /face needs an opaque/);
  assert.throws(() => checkAction({ ...alternate, edge: '#1230' }), /edge needs an opaque/);
  assert.throws(() => checkAction({ ...alternate, label: '#444' }), /action label/);
  const { colors } = campusTheme;
  checkContrast({ text: colors.danger, muted: colors.muted, base: colors.paper, solid: colors.dangerSoft });
  checkContrast({ text: colors.warning, muted: colors.ink, base: colors.warningSoft, solid: colors.white });
});

function checkGeometry(rule: number, control: number, focus: number, minimum: number, standard: number) {
  positive('stroke.rule', rule);
  positive('stroke.control', control);
  positive('stroke.focus', focus);
  assert.ok(focus > rule, 'focus must be stronger than the separating rule');
  assert.ok(minimum >= 44 && standard >= minimum && Number.isFinite(standard), 'target size');
}

test('opaque controls use distinct focus and separator strokes with accessible targets', () => {
  const { stroke, target, type } = campusTheme;
  checkGeometry(stroke.rule, stroke.control, stroke.focus, target.minimum, target.standard);
  checkGeometry(0.5, 1.5, 3, 48, 56);
  assert.throws(() => checkGeometry(0, 1, 3, 48, 56), /stroke.rule/);
  assert.throws(() => checkGeometry(1, NaN, 3, 48, 56), /stroke.control/);
  assert.throws(() => checkGeometry(1, 1, 1, 48, 56), /focus must be stronger/);
  assert.throws(() => checkGeometry(1, 1, 3, 38, 56), /target size/);
  for (const [role, style] of Object.entries(type)) {
    positive(role, style.fontSize);
    assert.ok(style.lineHeight > style.fontSize, `${role} needs room for ascenders and descenders`);
  }
});

test('legacy consumers resolve to the same opaque campus theme', () => {
  const { actions, colors, interaction, radii, spacing } = campusTheme;
  assert.equal(glassTokens.colors.base, colors.paper);
  assert.equal(glassTokens.colors.solid, colors.white);
  assert.equal(glassTokens.colors.text, colors.ink);
  assert.equal(glassTokens.colors.muted, colors.muted);
  assert.equal(glassTokens.colors.accent, colors.focus);
  assert.equal(glassTokens.button.secondary, actions.secondary.face);
  for (const tone of ['primary', 'danger'] as const) {
    for (const stop of glassTokens.button[tone]) assert.equal(stop, actions[tone].face);
  }
  assert.equal(glassTokens.glass.blur, 0);
  assert.deepEqual(glassTokens.glass.shadow, []);
  assert.equal(glassTokens.interaction, interaction);
  assert.equal(glassTokens.spacing, spacing);
  assert.equal(glassTokens.radii, radii);
});

function checkMotion(pressScale: number, presets: Presets) {
  positive('interaction.pressScale', pressScale);
  assert.notEqual(pressScale, 1, 'interaction.pressScale must differ from the resting scale');
  for (const name of ['snappy', 'fluid'] as const) {
    for (const field of ['stiffness', 'damping', 'mass'] as const) {
      positive(`springs.${name}.${field}`, presets[name][field]);
    }
  }
  positive('springs.ambient.duration', presets.ambient.duration);
}

test('press feedback can grow or shrink the control with different spring settings', () => {
  checkMotion(glassTokens.interaction.pressScale, springs);
  checkMotion(0.93, springs);
  checkMotion(1.03, {
    snappy: { stiffness: 320, damping: 22, mass: 1 },
    fluid: { stiffness: 180, damping: 18, mass: 1.2 },
    ambient: { duration: 6000 },
  });
});

test('disabled scale feedback and invalid spring physics fail by role', () => {
  for (const scale of [1, 0, -1, NaN, Infinity]) {
    assert.throws(() => checkMotion(scale, springs), /interaction\.pressScale/);
  }
  const fluid = { ...springs.fluid, mass: 0 };
  const snappy = { ...springs.snappy, damping: Infinity };
  assert.throws(() => checkMotion(0.93, { ...springs, fluid }), /fluid\.mass/);
  assert.throws(() => checkMotion(0.93, { ...springs, snappy }), /snappy\.damping/);
});
