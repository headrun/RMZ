import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { assess, checkConnectorSources } from './coverage.mjs';

test('a covered product cannot subsidise another or conceal an unexecuted source', () => {
  const a = resolve('a.ts');
  const b = resolve('b.ts');
  const report = { [a]: { lines: { covered: 1000, total: 1000 } }, [b]: { lines: { covered: 79, total: 100 } } };
  assert.equal(assess('first', report, [a]).percent, '100.00');
  assert.throws(() => assess('second', report, [b]), /79\/100/);
  assert.throws(() => assess('second', report, [a, 'unrun.ts']), /Missing/);
  assert.throws(() => assess('second', report, []), /Empty/);
  report[b].lines.covered = 80;
  assert.equal(assess('second', report, [b]).percent, '80.00');
});

test('independent transports cannot hide behind the connector package average', () => {
  const [a, b, barrel] = ['payment.ts', 'pos.ts', 'index.ts'].map(file => resolve(file));
  const report = {
    [a]: { lines: { covered: 1000, total: 1000 } },
    [b]: { lines: { covered: 79, total: 100 } },
    [barrel]: { lines: { covered: 0, total: 0 } },
  };
  assert.ok(assess('commerce', report, [a, b, barrel]));
  assert.throws(() => checkConnectorSources(report, [a, b, barrel]), /pos\.ts: 79/);
  assert.throws(() => checkConnectorSources(report, ['missing.ts']), /Missing/);
  report[b].lines.covered = 80;
  checkConnectorSources(report, [a, b, barrel]);
});
