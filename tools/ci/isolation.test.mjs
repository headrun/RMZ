import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkIsolation, runIsolationContracts } from './isolation.mjs';

const source = (path, text) => ({ path, text });
const query = text => source('packages/query-hooks/src/visits.ts', text);
const factory = source('packages/query-hooks/src/scopedKey.ts', `
  export function scopedKey(scope: Scope, operation: string, ...args: unknown[]) {
    return [scope.principal, scope.tenant, scope.campus, scope.role, scope.resource, operation, ...args] as const;
  }`);
const session = source('packages/mobile-auth-session/src/index.ts',
  'export function useShiftSession() { return useSessionContext(); }');
const root = text => source('apps/mobile/security/app/_layout.tsx', text);
const layout = root(`
  import { useShiftSession } from '@rmz/mobile-auth-session';
  export default function Layout() {
    const session = useShiftSession();
    return session.locked ? <Lock /> : <Slot />;
  }`);
const employee = text => source('apps/mobile/employee/src/home.tsx', text);

function rejects(files, condition) {
  const errors = checkIsolation(files);
  assert.match(errors.join('\n'), condition, JSON.stringify(files));
}

test('one canonical prefix isolates queries, mutations, invalidations and direct reads', () => {
  const shared = query(`
    import { scopedKey as key } from './scopedKey.js';
    export function useVisit(scope: Scope) {
      const options = { ...defaults, queryKey: key(scope, 'visit'), queryFn: getVisit };
      client.invalidateQueries({ queryKey: key(scope, 'visits') });
      client.getQueryData(key(scope, 'visit', 42));
      return useMutation({ mutationKey: key(scope, 'arrival'), mutationFn: postArrival });
    }
    export function createPerSession() { return new QueryClient(); }
    const staticCodes = new Set();
    class VisitClient { queryFn() { return getVisit(); } }
  `);
  assert.deepEqual(checkIsolation([shared, factory]), []);
  rejects([shared], /export the shared scopedKey/);
  for (const field of ['principal', 'tenant', 'campus', 'role', 'resource', 'operation']) {
    const code = factory.text.replace(field === 'operation' ? 'operation, ...args' : 'scope.' + field, '"all"');
    rejects([source(factory.path, code)], /scope.principal/);
  }
  rejects([factory, query(factory.text)], /define one exported scopedKey/);
});

test('reject unscoped options, spoofed imports, shorthand, overrides and imperative cache access', () => {
  for (const code of [
    "useQuery({ queryKey: ['visit', scope.tenant] })",
    "client.invalidateQueries({ ['queryKey']: key })",
    'useMutation({ mutationFn: submit })',
    'useMutation({ mutationKey, mutationFn })',
    "client.setQueryData(['x'], value)",
    "client['getQueryState'](['x'])",
    'client.getQueriesData({})',
    'client.setQueriesData({}, value)',
    'options.queryKey = ["all"]',
    "options['mutationKey'] ??= []",
    "useQuery({ queryKey: scopedKey(scope, 'x') })",
    "import { scopedKey } from './wrong'; useQuery({ queryKey: scopedKey(scope, 'x') })",
    "import { scopedKey } from './scopedKey'; useQuery({ queryKey: scopedKey({}, 'x') })",
    "import { scopedKey } from './scopedKey'; useQuery({ queryKey: scopedKey(scope, 'x'), ...unsafe })",
    'const options = { queryKeyHashFn: () => "same" }',
  ]) rejects([factory, query(code)], /visits.ts:1:/);
});

test('reject session-bearing globals while allowing local UI state, constants and per-session factories', () => {
  for (const code of [
    'const client = new QueryClient()',
    "import { QueryCache as Cache } from '@tanstack/query-core'; const cache = new Cache()",
    'const c = new MutationCache()',
    'const operatorCache = new Map()',
    'const sessionCache = {}',
    'globalThis.sessions = new Map()',
    'const current = new AuthStore()',
    "import { create as state } from 'zustand'; const useStore = state(() => ({ tenantId: null }))",
    'const auth = createAuthStore()',
  ]) rejects([employee(code)], /per session/);
  assert.deepEqual(checkIsolation([employee(`
    import { create } from 'zustand';
    const usePreferences = create(() => ({ darkMode: true }));
    const palette = new Map(); const choices = new Set();
    export function createSession() { return create(() => ({ tenantId: null })); }
    // const client = new QueryClient();
  `)]), []);
});

test('all operations apps must bind the shared hook in each root, including platform overrides', () => {
  const second = source('apps/mobile/parking/src/app/_layout.tsx', layout.text);
  assert.deepEqual(checkIsolation([layout, session, second, employee(''), source('apps/web/portal/app/page.tsx', '')]), []);
  assert.deepEqual(checkIsolation([root(layout.text.replace('const session', 'const { locked }').replace('session.locked', 'locked')), session]), []);
  rejects([layout], /export exactly one useShiftSession/);
  rejects([layout, session, source('apps/mobile/parking/app/index.tsx', '')], /parking: add app\/_layout/);
  rejects([layout, session, source('apps/mobile/security/app/_layout.ios.tsx', '')], /_layout.ios.tsx/);
  for (const text of [
    layout.text.replace('@rmz/mobile-auth-session', './copy'),
    layout.text.replace('import {', 'import type {'),
    layout.text.replace('const session = useShiftSession();', '/* const session = useShiftSession(); */'),
    layout.text.replace('const session = useShiftSession();', 'if (open) { const session = useShiftSession(); }'),
    layout.text.replace('const session = useShiftSession();', 'useShiftSession();'),
    layout.text.replace('session.locked', 'false'),
    layout.text.replace('const session', 'if (ready) return <Slot />; const session'),
    layout.text.replace('const session = useShiftSession();', 'const session = () => useShiftSession();'),
    layout.text.replace('export default', 'export'),
  ]) rejects([root(text), session], /bind useShiftSession/);
});

test('a named re-export must point to the only implementation, with no app-local copies', () => {
  const entry = source(session.path, "export { useShiftSession } from './handover';");
  const implementation = source('packages/mobile-auth-session/src/handover.ts',
    'export const useShiftSession = () => useSessionContext();');
  assert.deepEqual(checkIsolation([entry, implementation, layout]), []);
  rejects([source(session.path, entry.text.replace('handover', 'other')), implementation], /export exactly one/);
  rejects([session, implementation], /export exactly one/);
  rejects([employee(implementation.text)], /define useShiftSession once/);
  rejects([session, root('export function useShiftSession() {}')], /define useShiftSession once/);
});

test('run active contracts independently and reject missing, empty, skipped, TODO and failing cases', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'rmz-isolation-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  symlinkSync(join(import.meta.dirname, '../../node_modules'), join(directory, 'node_modules'), 'dir');
  const cacheFile = 'packages/query-hooks/tests/isolation.test.ts';
  const shiftFile = 'packages/mobile-auth-session/tests/handover.test.ts';
  function write(file, body) {
    mkdirSync(dirname(join(directory, file)), { recursive: true });
    writeFileSync(join(directory, file), `import test from 'node:test';\n${body}`);
  }
  await runIsolationContracts(directory, [employee('')]);
  await assert.rejects(runIsolationContracts(directory, [factory]), /isolation.test.ts/);
  for (const code of ['', "test.skip('skip', () => {})", "test.todo('later')", "test('fails', () => {throw Error('bad')})"]) {
    write(cacheFile, code);
    await assert.rejects(runIsolationContracts(directory, [factory]), /isolation.test.ts/);
  }
  write(cacheFile, "test('cache', () => { process.env.RMZ_TEST_USER = 'one'; })");
  await assert.rejects(runIsolationContracts(directory, [factory, layout]), /handover.test.ts/);
  write(shiftFile, "test('handover', () => { if (process.env.RMZ_TEST_USER === 'one') throw Error('leak'); })");
  await runIsolationContracts(directory, [factory, session]);
});
