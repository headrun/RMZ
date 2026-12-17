import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { render } from './database-plan.mjs';

for (const args of [['direct'], ['iam', 'synthetic-rmz']]) {
  test(args[0] + ' rehearsal identifies the exact SQL bytes for every phase and database', () => {
    const report = JSON.parse(render(args));
    assert.deepEqual(report.primaries.map(plan => plan.databases.length), [5, 8]);
    const seen = new Set();
    const digest = (...params) => createHash('sha256').update(render([...args, ...params])).digest('hex');
    for (const { primary, bootstrapSha256, activateSha256, databases } of report.primaries) {
      assert.equal(digest(primary, 'bootstrap'), bootstrapSha256);
      assert.equal(digest(primary, 'activate'), activateSha256);
      for (const { service, createSha256, installSha256, login } of databases) {
        assert.equal(digest(primary, 'create', service), createSha256);
        assert.equal(digest(primary, 'install', service), installSha256);
        assert.equal(seen.has(login), false);
        seen.add(login);
      }
    }
    assert.equal(seen.size, 13);
  });
}
test('invalid selection or wrong primary never yields a partial plan', () => {
  for (const args of [[], ['iam'], ['iam', 'invalid project'], ['apply'], ['direct', 'all'],
    ['direct', 'sql-a', 'install', 'bookings'], ['direct', 'sql-b', 'install', 'api-edge-bff'],
    ['direct', 'sql-a', 'activate', 'extra'], ['direct', 'sql-a', 'install']]) {
    assert.throws(() => render(args));
  }
});
