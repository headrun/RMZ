// Acceptance catalogue and wire formats only. No web server, policy engine or provider is exercised.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { domains, isBootstrap, operations, type Authority, type Operation } from '@rmz/contracts';
import { createApiClient, type ApiTransport } from '../../../packages/api-clients/src/index.ts';
import * as hooks from '../../../packages/query-hooks/src/index.ts';

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
const shared = read('README.md');
const catalogue = read('journeys.md');
const register = read('../../../docs/assurance/TRACEABILITY.md').split('\n')
  .filter(line => /^\| (W|ACT)-\d+ /.test(line))
  .map(line => line.slice(1, -1).split('|').map(cell => cell.trim()));
const references = (text: string) => Array.from(text.matchAll(/`([a-z][a-zA-Z]+)`/g), m => m[1]);
const cases = catalogue.split(/^### /m).slice(1).map(body => {
  const [id, app, persona] = body.split('\n')[0].split(' · ');
  const actor = 'ACT-' + persona.padStart(2, '0');
  const screens = body.match(/^\*\*Screens\*\* (.+)$/m)?.[1] ?? '';
  const routes = Array.from(screens.matchAll(/`(\/[a-z/-]+)`/g), match => match[1]);
  const prds = Array.from(screens.matchAll(/PRD-(\d+)/g), match => Number(match[1]));
  const operations = references(body.match(/^- \*\*Operations\*\* (.+)$/m)?.[1] ?? '');
  return { id, app, actor, body, routes, operations, prds };
});
const web = /\bA(?:07|08|09|10)\b/;
const expected = register.filter(row => row[0].startsWith('W-') && web.test(row[3]));
const roles = register.filter(row => row[0].startsWith('ACT-') && web.test(row[2]));
const routes = cases.flatMap(c => c.routes.map(route => c.app + route));

test('Four web apps cover the registered journeys, personas and PRD capabilities', t => {
  assert.equal(expected.length, 14);
  assert.equal(roles.length, 10);
  assert.deepEqual(cases.map(c => c.id).sort(), expected.map(row => row[0]).sort());
  assert.equal(new Set(routes).size, routes.length);
  for (const c of cases) {
    const row = expected.find(([id]) => c.id === id);
    assert.ok(row && row[2] === c.actor && row[3].match(web)?.[0] === c.app, c.id);
    assert.ok(c.routes.length && c.operations.length && c.prds.length, c.id);
    for (const section of ['Exercise', 'Boundary', 'Access']) {
      assert.ok(c.body.includes('- **' + section + '** '), c.id + ' ' + section);
    }
    for (const prd of row[4].split(', ').map(Number)) {
      assert.ok([1, 37, ...c.prds].includes(prd), c.id + ' PRD ' + prd);
    }
  }
  for (const [actor, , clients, scope] of roles) {
    const app = clients.match(web)?.[0];
    const duties = cases.filter(c => c.app === app && c.actor === actor);
    const allowed = (scope.split(' / ' + app + ' ').at(-1) ?? '').split(', ').flatMap(range => {
      const [start, end = start] = range.split('–').map(Number);
      return Array.from({ length: end - start + 1 }, (_, index) => start + index);
    });
    assert.deepEqual(new Set([1, 37, ...duties.flatMap(c => c.prds)]), new Set(allowed), actor);
  }
  t.diagnostic(cases.length + ' journeys, ' + roles.length + ' personas, ' + routes.length + ' route targets');
});

test('Web operation references have a single owner, permission and parseable strict examples', t => {
  const common = shared.split('\n').filter(line => /^\*\*(Common|Report) operations\*\*/.test(line));
  assert.equal(common.length, 2);
  const used = new Set([...common.flatMap(references), ...cases.flatMap(c => c.operations)]);
  const owners = new Map<string, string>();
  for (const domain of domains) {
    for (const [key, op] of Object.entries<Operation>(domain.operations)) {
      if (!used.has(key)) continue;
      assert.ok(!owners.has(key), 'Duplicate operation ' + key);
      owners.set(key, domain.name);
      const hook = 'use' + key[0].toUpperCase() + key.slice(1);
      assert.equal(typeof Reflect.get(hooks, hook), 'function', hook);
      const permission = isBootstrap(domain.name, key, op) ? 'bootstrap' : key;
      assert.equal(op.permission, domain.name + '.' + permission, key);
      const input = op.input.parse(op.example.input);
      op.output.parse(op.example.output);
      assert.equal(op.input.safeParse({ ...input, authority: { tenant: 'T2' } }).success, false, key);
    }
  }
  assert.deepEqual(new Set(owners.keys()), used);
  t.diagnostic(used.size + ' distinct operations in ' + new Set(owners.values()).size + ' domains');
});

test('W-06 and W-07 use the issued guest proof and only the four outstanding kinds', () => {
  const { issueVisitorHandoff, verifySignIn } = operations;
  const { invitationId, proof } = issueVisitorHandoff.output.parse(issueVisitorHandoff.example.output);
  verifySignIn.input.parse({ proof: { kind: 'VISITOR', invitationId, proof } });
  assert.equal(verifySignIn.input.safeParse({ proof: { kind: 'VISITOR', invitationId } }).success, false);
  const check = operations.getOutstandingVisitService;
  const kinds = Array.from(shared.matchAll(/^\| ([A-Z_]+) \|/gm), m => m[1]);
  assert.deepEqual(kinds, ['ORDER', 'PARKING_PAYMENT', 'RETURN', 'CLAIM']);
  assert.deepEqual(new Set(check.input.shape.kind.options), new Set(kinds));
  for (const kind of kinds) {
    const input = check.input.parse({ ...check.example.input, kind });
    check.output.parse({ ...check.example.output, kind, resourceId: input.resourceId });
    assert.equal(check.input.safeParse({ ...input, resourceId: '' }).success, false);
  }
  assert.equal(check.input.safeParse({ ...check.example.input, kind: 'PASS' }).success, false);
});

test('W-06 and W-07 link payment enquiries to parking and food references', () => {
  const { getParkingSession } = operations;
  const { settlement } = getParkingSession.output.parse(getParkingSession.example.output);
  operations.getPaymentIntent.input.parse({ id: settlement.obligationId });
  const { quoteFoodCart, placeFoodOrder } = operations;
  const cart = quoteFoodCart.output.parse(quoteFoodCart.example.output);
  placeFoodOrder.input.parse({
    cartId: cart.cartId, expectedVersion: cart.version, fulfilment: { mode: 'PICKUP' },
  });
  const order = placeFoodOrder.output.parse(placeFoodOrder.example.output);
  const intent = { sourceType: 'FOOD', sourceId: order.orderId };
  operations.createPaymentIntent.input.parse(intent);
  assert.equal(operations.createPaymentIntent.input.safeParse({ ...intent, amountPaise: 1 }).success, false);
});

test('W-08 accepts 4,000 preview rows, correction and code-only input without personal fields', () => {
  const { importEmployees, resolveImportRow } = operations;
  const rows = Array.from({ length: 4000 }, (_, i) => ({
    employeeNumber: 'synthetic-' + i, name: 'Synthetic', workEmail: i < 12 ? '' : i + '@example.invalid',
  }));
  const batchRef = 'batch';
  importEmployees.input.parse({ batchRef, source: { kind: 'BULK', rows } });
  const correct = (employee: typeof rows[number]) => resolveImportRow.input.safeParse({
    id: batchRef, rowId: employee.employeeNumber, expectedVersion: 1, resolution: { action: 'CORRECT', employee },
  }).success;
  assert.equal(rows.filter(correct).length, 3988);
  assert.ok(correct({ ...rows[0], workEmail: 'fixed@example.invalid' }));
  const source = { kind: 'CODES', count: rows.length };
  importEmployees.input.parse({ batchRef, source });
  assert.equal(importEmployees.input.safeParse({ batchRef, source: { ...source, rows } }).success, false);
});

test('W-13 consumes a validated reception scan and W-15 accepts SOS without a location', () => {
  const { validateCampusPass, createIncident } = operations;
  const { resolveVisitorScan, checkInVisitor } = operations;
  const scan = validateCampusPass.output.parse({
    ...validateCampusPass.example.output, purpose: 'RECEPTION', kind: 'VISITOR',
  });
  resolveVisitorScan.input.parse({ id: scan.validationId });
  const { target } = resolveVisitorScan.output.parse(resolveVisitorScan.example.output);
  assert.equal(target.kind, 'VISITOR');
  checkInVisitor.input.parse({
    id: target.id, memberId: target.memberId, expectedVersion: target.version, validationId: scan.validationId,
  });
  assert.equal(checkInVisitor.input.safeParse({ ...checkInVisitor.example.input, validationId: '' }).success, false);
  createIncident.input.parse({ signalId: 'synthetic-help' });
});

test('All six scoped report types have distinct web journeys', () => {
  const report = operations.getScopedReport;
  const types = report.input.shape.type.options;
  const mapped = cases.filter(c => c.operations.includes('getScopedReport')).flatMap(c => {
    const matches = types.filter(type => c.body.includes(type));
    assert.equal(matches.length, 1, c.id);
    return matches;
  });
  assert.deepEqual(mapped.sort(), [...types].sort());
});

const outlet: Authority = {
  principal: 'owner-1', tenant: 'tenant-1', campus: 'campus-1', role: 'outlet', resource: 'outlet-1',
  grantId: 'grant-1', grantVersion: 1, sessionId: 'session-1', permissions: ['reporting.getScopedReport'],
};
const day = { type: 'OUTLET_DAILY', day: '2026-12-15' } as const;

function delayedReply() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

// Both server requests use the same report path. Authority, never the query string, selects the outlet.
function reportRequest(scope: Authority, salesPaise: number, wait: Promise<void>) {
  const transport: ApiTransport = async ({ headers }) => {
    await wait;
    const example = operations.getScopedReport.example.output;
    return {
      status: 200,
      headers: { 'x-correlation-id': headers['x-correlation-id'] },
      body: { ...example, result: { ...example.result, salesPaise } },
    };
  };
  return hooks.createQuerySession(scope, createApiClient({ authority: scope, transport }));
}

test('WEB-02 independent request sessions resolve identical URLs in reverse order', { timeout: 3000 }, async () => {
  const gate = delayedReply();
  const a = reportRequest(outlet, 100, gate.promise);
  const b = reportRequest({ ...outlet, resource: 'outlet-2', sessionId: 'session-2' }, 200, Promise.resolve());
  try {
    const pending = a.read('getScopedReport', day);
    const second = await b.read('getScopedReport', day);
    gate.resolve();
    const first = await pending;
    assert.equal(second.result.type, 'OUTLET_DAILY');
    assert.equal(first.result.type, 'OUTLET_DAILY');
    assert.deepEqual([first.result.salesPaise, second.result.salesPaise], [100, 200]);
  } finally {
    gate.resolve();
    a.close();
    b.close();
  }
});

test('WEB-01 and WEB-03 reject client reuse across scope changes and suppress late results', async () => {
  const api = createApiClient({ authority: outlet, transport: async () => { throw new Error('No request expected'); } });
  for (const change of [
    { principal: 'owner-2' }, { tenant: 'tenant-2' }, { campus: 'campus-2' }, { role: 'organiser' },
    { resource: 'outlet-2' }, { grantVersion: 2 }, { sessionId: 'session-2' }, { permissions: [] },
  ]) {
    assert.throws(() => hooks.createQuerySession({ ...outlet, ...change }, api), hooks.InactiveSessionError);
  }
  api.close();
  const gate = delayedReply();
  const session = reportRequest(outlet, 100, gate.promise);
  const hint = session.guard(() => 'old report');
  const pending = session.read('getScopedReport', day);
  session.suspend();
  gate.resolve();
  await assert.rejects(pending, hooks.InactiveSessionError);
  assert.equal(hint(), undefined);
  await assert.rejects(session.resume(async () => ({ ...outlet, grantVersion: 2 })), hooks.InactiveSessionError);
  assert.throws(() => session.read('getScopedReport', day), hooks.InactiveSessionError);
  session.close();
});
