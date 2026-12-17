import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkDevices, inspectApps } from './device-evidence.mjs';

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'rmz-device-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, 'repo');
  const directory = join(temp, 'artifacts');
  const write = (path, data) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  };
  for (const file of ['package.json', '.node-version', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) write(file, {});
  const add = (app, extra = {}) => {
    const dependencies = { 'expo': '58.1.3', 'expo-dev-client': '58.0.23', '@rmz/ui': 'workspace:*', ...extra };
    write(`apps/mobile/${app}/package.json`, { dependencies, devDependencies: { 'test-lib': '1' } });
    write(`apps/mobile/${app}/app.json`, { expo: {
      ios: { bundleIdentifier: 'ios.' + app }, android: { package: 'android.' + app },
    } });
  };
  add('employee');
  write('packages/ui/package.json', { name: '@rmz/ui', dependencies: { '@rmz/query-hooks': 'workspace:*' } });
  write('packages/query-hooks/package.json', { name: '@rmz/query-hooks', dependencies: { zod: '1', '@tanstack/react-query': '1' } });
  const save = (evidence) => write('../artifacts/' + evidence.app + '.json', evidence);
  const check = (release = false) => checkDevices(root, inspectApps(root), directory, release);
  const get = (app = 'employee') => inspectApps(root).find((s) => s.app === app);
  return { root, directory, add, write, save, check, get };
}

test('installed pilot evidence follows shared login and platform-specific session code', t => {
  const { write, get } = fixture(t);
  write('apps/mobile/employee/src/entry.ts', "import '../../../../tools/headrun/native/login';");
  write('tools/headrun/native/login.tsx', "import '../client/session';");
  write('tools/headrun/client/session.native.ts', "export const generation = 1;");
  const before = get().fingerprint;
  write('tools/headrun/client/session.native.ts', "export const generation = 2;");
  assert.notEqual(get().fingerprint, before);
});

// Synthetic controls live only in the isolated temporary tree.
function sample(spec, release = true) {
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const records = [];
  for (const platform of ['ios', 'android']) for (const build of ['custom-development', 'release']) {
    const production = build === 'release';
    const tests = production ? spec.release : spec.development;
    if (!tests.length || (production && !release)) continue;
    const tablet = spec.device === 'physical-tablet';
    const key = spec.app + platform + build;
    records.push({
      platform, build, appId: spec.ids[platform], sdk: spec.sdk, device: spec.device,
      model: platform === 'ios' ? (tablet ? 'iPad14,3' : 'iPhone16,2') : (tablet ? 'SM-X910' : 'Pixel-8'),
      os: '18.0', testedAt: new Date().toISOString(), binarySha256: sha(key), reportSha256: sha(key + 'report'),
      checks: Object.fromEntries(tests.map((k) => [k, true])),
      ...(production ? { trace: platform === 'ios' ? 'instruments' : 'android-frame-trace', frameMs: { 60: 16.67, 120: 8.33 } } : {}),
    });
  }
  return { app: spec.app, fingerprint: spec.fingerprint, records };
}

test('ordinary demo has no device claim. Release requires external regular files and no raw fields', (t) => {
  const { root, directory, get, check, write, save } = fixture(t);
  check();
  assert.throws(() => check(true), /RMZ_DEVICE_EVIDENCE_DIR/);
  const valid = sample(get());
  write('employee.json', valid);
  assert.throws(() => checkDevices(root, inspectApps(root), root, true), /outside the checkout/);
  mkdirSync(directory);
  symlinkSync(join(root, 'employee.json'), join(directory, 'employee.json'));
  assert.throws(() => check(true), /regular/);
  rmSync(join(directory, 'employee.json'));
  save({ ...valid, email: 'private' });
  assert.throws(() => check(true), /invalid records/);
  write('../artifacts/employee.json', 'private');
  assert.throws(() => check(true), /^Error: Unreadable or invalid JSON in employee.json$/);
});

test('app, transitive package, test journey and lock changes invalidate evidence, generated outputs do not', (t) => {
  const { write, get, save, check } = fixture(t);
  write('packages/ui/src/ui.test.ts', "import 'test-lib'");
  const initial = get();
  assert.deepEqual(initial.development, []);
  save(sample(initial));
  write('packages/web-ui/package.json', { name: '@rmz/web-ui', dependencies: { next: '1' } });
  write('packages/backend/bridge.swift', 'unrelated');
  for (const folder of ['.expo', 'ios', 'android', 'node_modules', 'dist', '.turbo']) write('apps/mobile/employee/' + folder + '/cache', 'ignored');
  check(true);
  for (const path of ['apps/mobile/employee/main.ts', 'packages/query-hooks/src/value.ts', 'tests/mobile/employee/smoke.yaml', 'pnpm-lock.yaml']) {
    write(path, 'changed');
    assert.throws(() => check(true), /stale fingerprint/);
    save(sample(get()));
    check(true);
  }
});

test('native dependencies, imports, bridges and Expo plugins require matching physical development builds', (t) => {
  const { root, add, write, get, save, check } = fixture(t);
  for (const [path, contents] of [
    ['packages/query-hooks/src/demo.ts', "import 'expo-camera'"],
    ['packages/ui/src/Custom.swift', ''],
    ['packages/ui/package.json', { name: '@rmz/ui', devDependencies: { 'expo-camera': '1' } }],
    ['packages/ui/package.json', { name: '@rmz/ui', optionalDependencies: { 'vendor-sdk': '1' } }],
    ['apps/mobile/employee/app.json', { expo: { ios: { bundleIdentifier: 'ios.employee' }, android: { package: 'android.employee' }, plugins: ['vendor'] } }],
  ]) {
    assert.deepEqual(get().development, []);
    write(path, contents);
    assert.throws(() => check(), /RMZ_DEVICE_EVIDENCE_DIR/);
    if (path.endsWith('package.json')) write(path, { name: '@rmz/ui' });
    else rmSync(join(root, path));
  }
  add('employee', { 'expo-camera': '1' });
  const valid = sample(get(), false);
  save(valid);
  check();
  assert.throws(() => check(true), /physical release/);
  save({ ...valid, records: valid.records.slice(0, 1) });
  assert.throws(() => check(), /android custom development/);
  save(sample(get()));
  check(true);
  save({ ...valid, records: sample(get()).records.filter((r) => r.build === 'release') });
  assert.throws(() => check(true), /custom development/);
  for (const change of [{ build: 'expo-go' }, { appId: 'host.exp.Exponent' }, { sdk: '0' }, { device: 'simulator' }]) {
    const data = structuredClone(valid);
    Object.assign(data.records[0], change);
    save(data);
    assert.throws(() => check());
  }
});

test('dynamic Expo configuration needs no app.json and binds both effective IDs', (t) => {
  const { root, write } = fixture(t);
  rmSync(join(root, 'apps/mobile/employee/app.json'));
  write('apps/mobile/employee/app.config.ts', 'export default {}');
  const get = (id, android = 'android.app', internal = '/') => inspectApps(root, () =>
    ({ ios: { bundleIdentifier: id }, android: { package: android }, _internal: { projectRoot: internal } }))[0];
  assert.notEqual(get('ios.first').fingerprint, get('ios.second').fingerprint);
  assert.notEqual(get('ios.first').fingerprint, get('ios.first', 'android.second').fingerprint);
  assert.equal(get('ios.first').fingerprint, get('ios.first', 'android.app', '/tmp').fingerprint);
  assert.ok(get('ios.first').development.includes('nativeIntegrations'));
});

test('every operator requires isolation, scope, delayed push and both recovery scenarios on both builds', (t) => {
  const { add, get, save, check } = fixture(t);
  add('front-office');
  add('delivery-runner');
  assert.equal(get('delivery-runner').device, 'physical-phone');
  assert.equal(get('front-office').device, 'physical-tablet');
  assert.ok(get('front-office').development.includes('tabletRotation'));
  assert.ok(!get('delivery-runner').development.includes('tabletRotation'));
  save(sample(get()));
  save(sample(get('front-office')));
  save(sample(get('delivery-runner')));
  check(true);
  for (const app of ['front-office', 'delivery-runner']) {
    for (const name of ['handoverIsolation', 'sessionWipe', 'roleAndCacheSwitch', 'delayedPushCleanup',
      'lostAckBeforeReceipt', 'lostAckAfterCommit', 'restartAndReconcile', 'unauthorisedOperator']) {
      const bad = sample(get(app));
      delete bad.records[2].checks[name];
      save(bad);
      assert.throws(() => check(), /passing checks/);
      const failed = sample(get(app));
      failed.records[1].checks[name] = false;
      save(failed);
      assert.throws(() => check(true), /passing checks/);
    }
    save(sample(get(app)));
  }
});

test('release requires physical interaction, reduced effects, native traces and both rates for the same binary', (t) => {
  const { get, save, check } = fixture(t);
  const valid = sample(get());
  save(valid);
  check(true);
  for (const change of [
    { device: 'browser' }, { model: 'Android-Emulator-34' }, { trace: 'chromium' }, { reportSha256: 'pass' },
    { testedAt: '2999-01-01T00:00:00.000Z' }, { frameMs: { 60: 16 } }, { frameMs: { 60: 16, 120: 8.34 } },
    { frameMs: { 60: 16.68, 120: 8 } }, { frameMs: { 60: 0, 120: 8 } }, { fullName: 'private' },
  ]) {
    const data = structuredClone(valid);
    Object.assign(data.records[1], change);
    save(data);
    assert.throws(() => check(true));
  }
  for (const name of ['haptics', 'passRotation', 'reducedMotion', 'reducedTransparency']) {
    const data = structuredClone(valid);
    data.records[0].checks[name] = false;
    save(data);
    assert.throws(() => check(true), /passing checks/);
  }
  valid.records[0].frameMs = { 60: 16 };
  valid.records.push({ ...valid.records[0], frameMs: { 120: 8 } });
  save(valid);
  check(true);
  valid.records[2].binarySha256 = valid.records[1].binarySha256;
  save(valid);
  assert.throws(() => check(true), /mixed binaries/);
});

test('fingerprints include the contract barrel, nested files and operational Maestro cases', t => {
  const { root, add, write } = fixture(t);
  add('security', { '@rmz/contracts': 'workspace:*' });
  const current = () => inspectApps(root).find(item => item.app === 'security').fingerprint;
  write('packages/contracts/package.json', { name: '@rmz/contracts' });
  write('packages/contracts/index.ts', "export * from './core.ts'; export * from './visitors/index.ts';");
  write('packages/contracts/core.ts', 'export const version = 1;');
  write('packages/contracts/visitors/index.ts', "export * from '../core.ts';");
  for (const f of ['packages/contracts/core.ts', 'packages/contracts/visitors/index.ts', 'tests/mobile/operations/security.yaml']) {
    const before = current();
    write(f, 'changed');
    assert.notEqual(current(), before);
  }
});
