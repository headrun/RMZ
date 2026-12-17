import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { statusByCode } from '@rmz/contracts/core';

import { campusTheme } from '../../../packages/design-tokens/src';
import { currentEffects, errorIntent, pressFeedback, roles, type Palette } from './presentation';

function luminance(hex: string) {
  assert.match(hex, /^#(?:[a-f\d]{3}f?|[a-f\d]{6}(?:ff)?)$/i, 'expected opaque sRGB');
  const rgb = hex.length <= 5 ? hex.slice(1, 4).replace(/./g, '$&$&') : hex.slice(1, 7);
  const [r, g, b] = [0, 2, 4].map((offset) => {
    const channel = parseInt(rgb.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function checkPalette(palette: Palette) {
  function check(ink: keyof Palette, ground: keyof Palette, minimum = 4.5) {
    const a = luminance(palette[ink]);
    const b = luminance(palette[ground]);
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    assert.ok(ratio >= minimum, `${ink} on ${ground} has contrast ${ratio}`);
  }
  for (const ground of ['canvas', 'panel', 'header'] as const) {
    for (const ink of ['text', 'secondaryText', 'success', 'pending', 'critical'] as const) check(ink, ground);
    check('focus', ground, 3);
    check('fieldBorder', ground, 3);
  }
  check('actionText', 'primaryAction');
  check('secondaryActionText', 'secondaryAction');
  check('criticalActionText', 'criticalAction');
  for (const ink of ['passText', 'passDetail', 'passSignal', 'passSafety'] as const) check(ink, 'pass');
  check('illustration', 'pass', 3);
}

test('opaque roles retain contrast across status, actions, controls and the dark campus pass', () => {
  checkPalette(roles);
  checkPalette({ ...roles, panel: roles.canvas, canvas: roles.panel });
  assert.throws(() => checkPalette({ ...roles, secondaryText: roles.canvas }), /secondaryText on canvas/);
  assert.throws(() => checkPalette({ ...roles, criticalAction: roles.criticalActionText }), /criticalActionText on criticalAction/);
  assert.throws(() => checkPalette({ ...roles, secondaryActionText: roles.secondaryAction }), /secondaryActionText on secondaryAction/);
  assert.throws(() => checkPalette({ ...roles, passSafety: roles.critical }), /passSafety on pass/);
  assert.throws(() => checkPalette({ ...roles, illustration: roles.pass }), /illustration on pass/);
  assert.throws(() => checkPalette({ ...roles, focus: roles.canvas }), /focus on canvas/);
  assert.throws(() => checkPalette({ ...roles, panel: roles.panel + '00' }), /opaque sRGB/);
});

test('the current press contract separates motion, transparency, impact support and availability', () => {
  for (const reduceMotion of [true, false]) for (const reduceTransparency of [true, false]) {
    for (const supported of [true, false]) {
      for (const state of ['ready', 'disabled', 'submitting', 'reconciling'] as const) {
        const feedback = pressFeedback(state, { reduceMotion, reduceTransparency }, supported, currentEffects);
        assert.equal(feedback.disabled, state !== 'ready');
        assert.equal(feedback.busy, ['submitting', 'reconciling'].includes(state));
        assert.equal(feedback.surface, 'opaque');
        assert.equal(feedback.impact, supported && state === 'ready' ? 'light' : 'none');
        if (state === 'ready' && !reduceMotion) {
          assert.equal(feedback.scale, campusTheme.interaction.pressScale);
          assert.equal(feedback.visual, 'scale');
        } else {
          assert.equal(feedback.scale, 1);
          assert.equal(feedback.visual, state === 'ready' ? 'static' : 'none');
        }
      }
    }
  }
});

test('the reduced-transparency override also covers a future sampled surface', () => {
  for (const reduceTransparency of [true, false]) {
    const feedback = pressFeedback('ready', { reduceMotion: false, reduceTransparency }, true,
      { ...currentEffects, surface: 'sampled' });
    assert.equal(feedback.surface, reduceTransparency ? 'opaque' : 'sampled');
  }
});

test('an opaque design can explicitly replace scale and haptics with static feedback', () => {
  const feedback = pressFeedback('ready', { reduceMotion: false, reduceTransparency: false }, true,
    { impact: 'none', surface: 'opaque', pressScale: null });
  assert.deepEqual(feedback, {
    disabled: false, busy: false, impact: 'none', surface: 'opaque', scale: 1, visual: 'static',
  });
});

test('core errors have distinct copy for uncertainty, conflicts and lost access', () => {
  assert.deepEqual(Object.keys(errorIntent).sort(), Object.keys(statusByCode).sort());
  assert.equal(errorIntent.UNKNOWN_OUTCOME, 'check-status');
  assert.equal(errorIntent.IDEMPOTENCY_CONFLICT, 'review-original');
  assert.equal(errorIntent.VERSION_CONFLICT, 'refresh-record');
  assert.equal(errorIntent.FORBIDDEN, 'remove-protected-content');
});

function rows(file: string) {
  return readFileSync(new URL(file, import.meta.url), 'utf8').split('\n')
    .filter((line) => /^\| W-\d+ \|/.test(line))
    .map((line) => line.split('|').slice(1, -1).map((column) => column.trim()));
}

test('all 24 tasks match actor and client assignments in the acceptance register', () => {
  const register = rows('../../../docs/assurance/TRACEABILITY.md');
  const examples = rows('journeys.md');
  const expected = new Map(register.map(([id, , actor, clients]) => [id, [actor, clients]]));
  assert.equal(expected.size, 24);
  assert.equal(examples.length, expected.size);
  const parts = new Set<string>();
  for (const [id, actor, clients, components, observation] of examples) {
    assert.deepEqual([actor, clients], expected.get(id), id);
    expected.delete(id);
    assert.ok(observation?.trim(), id);
    for (const component of components.split(', ')) parts.add(component);
  }
  assert.equal(expected.size, 0);
  assert.deepEqual(parts, new Set(['Action', 'Status', 'Field', 'Panel', 'Queue', 'Pass', 'SOS', 'Scan', 'Handover']));
});
