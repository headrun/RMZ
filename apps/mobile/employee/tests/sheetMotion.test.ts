import assert from 'node:assert/strict';
import test from 'node:test';

import { sheetDragY, shouldDismissSheet } from '../src/components/sheetMotion';

test('sheet follows downward pulls and resists travel above its resting position', () => {
  assert.equal(sheetDragY(0, 500), 0);
  assert.equal(sheetDragY(92, 500), 92);
  assert.equal(sheetDragY(720, 500), 500);
  assert.equal(sheetDragY(-72, 500), -9);
  assert.ok(sheetDragY(-1000, 500) > -18);
});

test('compact and tall sheets use bounded drag thresholds and respect directional velocity', () => {
  assert.equal(shouldDismissSheet(50, 0, 140, false), false);
  assert.equal(shouldDismissSheet(55, 0, 140, false), true);
  assert.equal(shouldDismissSheet(110, 0, 720, false), false);
  assert.equal(shouldDismissSheet(155, 0, 720, false), true);
  assert.equal(shouldDismissSheet(35, 920, 720, false), true);
  assert.equal(shouldDismissSheet(165, -500, 720, false), false);
});

test('interrupted gestures and tiny movements never dismiss a sheet', () => {
  assert.equal(shouldDismissSheet(230, 1600, 450, true), false);
  assert.equal(shouldDismissSheet(8, 2200, 450, false), false);
  assert.equal(shouldDismissSheet(-30, 1800, 450, false), false);
});
