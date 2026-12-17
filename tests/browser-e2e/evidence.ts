import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { operations, type OperationName } from '@rmz/contracts';
import { browserSource } from './source.mjs';

type Request = { actor: string; operation: OperationName; status: number; ms: number };
type Result = { status: string; duration: number; attachments: { name: string; path?: string; body?: string }[] };
type Suite = { suites?: Suite[]; specs: { file: string; title: string; line: number;
  tests: { projectName: string; results: Result[] }[] }[] };
const run = process.env.RMZ_RUN ?? 'verification';
assert(/^[\w-]+$/.test(run));
const folder = '.local/waves/browser-e2e/' + run;
const raw = readFileSync(folder + '/report.json');
const report = JSON.parse(raw.toString());
assert.equal(report.stats.skipped + report.stats.unexpected + report.stats.flaky + report.errors.length, 0);
function flatten(suite: Suite): Suite['specs'] {
  return [...suite.specs, ...(suite.suites ?? []).flatMap(flatten)];
}
const specs: Suite['specs'] = report.suites.flatMap(flatten);
const files = (readdirSync('tests/browser-e2e', { recursive: true, encoding: 'utf8' })).filter(f => f.endsWith('.e2e.ts'));
assert.deepEqual(new Set(specs.map(s => s.file)), new Set(files), 'Entire suite must run');
const trials = specs.flatMap(spec => spec.tests.map(test => {
  assert.equal(test.results.length, 1);
  const result = test.results[0];
  assert.equal(result.status, 'passed');
  const data = (name: string) => JSON.parse(Buffer.from(result.attachments.find(a => a.name === name)!.body!, 'base64').toString());
  const published: string[] = result.attachments.some(a => a.name === 'published-actions') ? data('published-actions') : [];
  const health = Object.values(data('health'));
  assert.equal(health.length, 11);
  assert(health.every(code => code === 200));
  const events: Request[] = data('browser-api');
  const actors = [...new Set(events.filter(e => e.status >= 200 && e.status < 300).map(e => e.actor.split('#')[0]))].sort();
  assert(actors.length >= 2);
  const trace = result.attachments.find(a => a.name === 'trace')!.path!;
  const entries = execFileSync('unzip', ['-Z1', trace], { encoding: 'utf8' }).trim().split('\n');
  assert(entries.length >= 4 && entries.every(e => /^\d+-trace\.(trace|network)$/.test(e)));
  const timeline = execFileSync('unzip', ['-p', trace, '*.trace'], { encoding: 'utf8', maxBuffer: 32_000_000 });
  assert.doesNotMatch(timeline, /"(?:headers|cookies|url|expression|selector|value|text|messageBody)":|@(?:headrun\.com|example\.invalid)/i);
  assert(timeline.includes('"method":"click"'));
  const profiles = timeline.trim().split('\n').map(line => JSON.parse(line))
    .filter(e => e.type === 'context-options').map(e => ({ actor: e.title, viewport: e.options.viewport }));
  assert.equal(profiles.length * 2, entries.length);
  return { file: spec.file, line: spec.line, title: spec.title, project: test.projectName, profiles,
    durationMs: result.duration, actors, events, published, traceSha256: createHash('sha256').update(readFileSync(trace)).digest('hex') };
}));
assert.equal(trials.length, report.stats.expected);
assert.equal(new Set(trials.flatMap(t => t.actors)).size, 10);
assert.equal(new Set(trials.map(t => t.project)).size, 4);
const publishedActions = [...new Set(trials.flatMap(t => t.published))].sort();
assert.equal(new Set(publishedActions.map(action => action.split('.')[0])).size, 10, 'Action receipt per app');
const all = trials.flatMap(t => t.events.map(e => ({ ...e, file: t.file })));
const passed = all.filter(r => r.status >= 200 && r.status < 300 && Number.isFinite(r.ms) && r.ms > 0);
function latency(filter: (row: Request & { file: string }) => boolean) {
  const values = passed.filter(filter).map(r => r.ms).sort((a, b) => a - b);
  const p = (n: number) => values.length ? Number(values[Math.ceil(n * values.length) - 1].toFixed(2)) : null;
  return { count: values.length, p50: p(0.50), p95: p(0.95), max: p(1) };
}
const performance = {
  gate: latency(r => r.actor.startsWith('security#') && r.operation === 'validateCampusPass'),
  routineReads: latency(r => operations[r.operation]?.method === 'GET'),
  bookingPayment: latency(r => r.file.endsWith('/bookings.e2e.ts') && r.operation === 'startPaymentAttempt'),
  foodPayment: latency(r => r.file.startsWith('m3-commerce-delivery/') && !r.file.endsWith('/organiser.e2e.ts')
    && r.operation === 'startPaymentAttempt'),
  ...Object.fromEntries(['validateCampusPass', 'placeFoodOrder', 'createBookingHold', 'startPaymentAttempt']
    .map(name => [name, latency(r => r.operation === name)])) };
const channels = new Set<string>();
for (const spec of specs) for (const test of spec.tests) {
  const record = test.results[0].attachments.find(a => a.name === 'simulated-dispatch');
  for (const entry of JSON.parse(Buffer.from(record!.body!, 'base64').toString())) {
    assert.equal(entry.accepted, 1);
    assert.equal(entry.effects, 1);
    channels.add(entry.channel);
  }
}
assert.deepEqual([...channels].sort(), ['EMAIL', 'PUSH', 'SMS', 'WHATSAPP']);
const statuses = Object.fromEntries([...new Set(all.map(r => r.status))].sort().map(code => [code, all.filter(r => r.status === code).length]));
const summary = { source: browserSource(), reportSha256: createHash('sha256').update(raw).digest('hex'), ...report.stats,
  files: files.length, publishedActions, messaging: [...channels].sort(), requests: all.length, statuses, performance, trials: trials.map(({ events, ...row }) => ({
    ...row, operations: [...new Set(events.map(e => e.operation))].sort(),
  })) };
writeFileSync(folder + '/evidence.json', JSON.stringify(summary, null, 2) + '\n');
console.table(performance);
console.log(trials.length, 'passed in', files.length, 'spec files. Open with pnpm browser:report');
