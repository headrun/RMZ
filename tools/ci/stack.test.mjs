import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkStack } from './stack.mjs';

const policy = JSON.parse(readFileSync(new URL('./stack.json', import.meta.url), 'utf8'));
const employee = 'apps/mobile/employee';
const design = 'packages/mobile-design-system';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'rmz-stack-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function write(file, value) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), typeof value === 'string' ? value : JSON.stringify(value));
  }
  write('.node-version', policy.node);
  write('package.json', {
    name: 'rmz', engines: { node: '^' + policy.node }, packageManager: policy.packageManager,
    devDependencies: { typescript: policy.other.typescript },
  });
  write('base.json', { compilerOptions: { strict: true } });
  const tsconfig = { include: ['index.ts', '.expo/types/**/*.ts'], extends: '../../../base.json' };
  const peers = { ...policy.designSystemPeers };
  const scripts = { typecheck: 'tsc --noEmit' };
  write('packages/design-tokens/package.json', { name: '@rmz/design-tokens', scripts });
  write('packages/design-tokens/tsconfig.json', { extends: '../../base.json' });
  write('packages/design-tokens/index.ts', '');
  const designManifest = {
    name: '@rmz/mobile-design-system', peerDependencies: peers, scripts,
    dependencies: { '@rmz/design-tokens': 'workspace:*' },
  };
  write(design + '/package.json', designManifest);
  write(design + '/tsconfig.json', { extends: '../../base.json' });
  write(design + '/index.ts', '');
  const manifest = {
    name: '@rmz/employee', main: 'expo-router/entry',
    scripts: { ...scripts, start: 'expo start --dev-client', go: 'expo start --go' },
    dependencies: { ...peers, ...policy.mobileDependencies, '@rmz/mobile-design-system': 'workspace:*' },
  };
  const expo = {
    slug: 'employee', scheme: 'employee', ios: { bundleIdentifier: 'dev.rmz.employee' },
    android: { package: 'dev.rmz.employee' }, plugins: ['expo-dev-client', ['expo-router', {}]],
    experiments: { typedRoutes: true },
  };
  function app(directory, pkg, config) {
    write(directory + '/index.ts', '');
    write(directory + '/package.json', pkg);
    write(directory + '/tsconfig.json', tsconfig);
    write(directory + '/app.json', { expo: config });
  }
  app(employee, manifest, expo);
  return { root, write, manifest, expo, tsconfig, designManifest, app };
}

test('SDK 58, development client, optional Expo Go preview, distinct apps and typed routes pass', async (t) => {
  const { root, manifest, expo, app } = fixture(t);
  app('apps/mobile/security', { ...manifest, name: '@rmz/security' }, {
    ...expo, slug: 'security', scheme: ['security'], ios: { bundleIdentifier: 'dev.rmz.security' },
    android: { package: 'dev.rmz.security' },
  });
  assert.deepEqual(await checkStack(root), []);
});

test('rejects Router 4, ranged versions, mismatched design peers and unapproved native dependencies', async (t) => {
  const { root, write, manifest, designManifest } = fixture(t);
  manifest.dependencies['expo-router'] = '4.0.0';
  manifest.dependencies['react-native'] = '^0.88.2';
  manifest.optionalDependencies = { '@vendor/indoor-sdk': '1.0.0' };
  write(employee + '/package.json', manifest);
  designManifest.peerDependencies['react-native-reanimated'] = '4.7.0';
  delete designManifest.peerDependencies.react;
  delete designManifest.dependencies['@rmz/design-tokens'];
  write(design + '/package.json', designManifest);
  const errors = (await checkStack(root)).join('\n');
  for (const issue of ['expo-router must be 58.1.0', 'react-native must be 0.88.2',
    '@vendor/indoor-sdk', 'react-native-reanimated must be 4.7.1', 'restore peerDependencies.react',
    'consume @rmz/design-tokens']) {
    assert.ok(errors.includes(issue), errors);
  }
});

test('Expo Go as default, missing runtime APIs and disabled typed navigation each fail', async (t) => {
  const { root, write, manifest, expo } = fixture(t);
  manifest.scripts.start = 'expo start --go';
  delete manifest.dependencies['expo-dev-client'];
  delete manifest.dependencies['react-native-worklets'];
  manifest.main = 'index.js';
  write(employee + '/package.json', manifest);
  expo.plugins = ['new-sdk'];
  expo.experiments.typedRoutes = false;
  write(employee + '/app.json', { expo });
  const errors = (await checkStack(root)).join('\n');
  for (const issue of ['expo start --dev-client', 'dependencies.expo-dev-client', 'dependencies.react-native-worklets',
    'expo-router/entry', 'include expo-router', 'include expo-dev-client', 'new-sdk', 'typedRoutes']) {
    assert.ok(errors.includes(issue), errors);
  }
});

test('validates resolved dynamic config without executing fixture code or trusting stale app.json', async (t) => {
  const { root, write, expo } = fixture(t);
  write(employee + '/app.config.ts', 'throw new Error("never run this fixture")');
  assert.match((await checkStack(root)).join('\n'), /provide the resolved Expo config/);
  assert.deepEqual(await checkStack(root, (dir) => {
    assert.equal(dir, join(root, employee));
    return expo;
  }), []);
  const errors = await checkStack(root, async () => ({ ...expo, android: {}, sdkVersion: '57.0.0', platforms: ['web'] }));
  assert.match(errors.join('\n'), /android.package/);
  assert.match(errors.join('\n'), /SDK 58/);
  assert.match(errors.join('\n'), /ios and android/);
});

test('catches reused identities, inherited strictness overrides and missing generated types', async (t) => {
  const { root, app, manifest, expo, write, tsconfig } = fixture(t);
  app('apps/mobile/security', { ...manifest, name: '@rmz/security' }, expo);
  write(employee + '/tsconfig.json', {
    ...tsconfig, include: ['index.ts'], compilerOptions: { noImplicitAny: false },
  });
  write(design + '/tsconfig.json', { compilerOptions: { strict: false } });
  const errors = (await checkStack(root)).join('\n');
  for (const issue of ['ios.bundleIdentifier', 'android.package', 'scheme', 'slug',
    'noImplicitAny', 'strict TypeScript', '.expo/types/']) assert.ok(errors.includes(issue), errors);
});

test('rejects app folders without workspaces and missing or ineffective Turbo typechecks', async (t) => {
  const { root, write, manifest } = fixture(t);
  write('apps/web/portal/index.ts', '');
  write('apps/mobile/security/index.ts', '');
  delete manifest.scripts.typecheck;
  write(employee + '/package.json', manifest);
  const errors = (await checkStack(root)).join('\n');
  assert.match(errors, /apps\/web\/portal\/package.json/);
  assert.match(errors, /apps\/mobile\/security\/package.json/);
  assert.match(errors, /apps\/mobile\/employee\/package.json: .*tsc --noEmit/);
  manifest.scripts.typecheck = 'echo tsc --noEmit';
  write(employee + '/package.json', manifest);
  assert.match((await checkStack(root)).join('\n'), /provide a "typecheck"/);
});

test('NativeWind and FlashList are optional and use the reviewed candidate versions when present', async (t) => {
  const { root, write, manifest } = fixture(t);
  Object.assign(manifest.dependencies, { nativewind: '5.0.0', '@shopify/flash-list': '2.0.0' });
  write(employee + '/package.json', manifest);
  const errors = (await checkStack(root)).join('\n');
  assert.match(errors, /nativewind must be 4\.2\.7/);
  assert.match(errors, /flash-list must be 2\.3\.3/);
  assert.match(errors, /tailwindcss 3\.4\.x/);
  Object.assign(manifest.dependencies, { nativewind: '4.2.7', '@shopify/flash-list': '2.3.3' });
  manifest.devDependencies = { tailwindcss: '3.4.17' };
  write(employee + '/package.json', manifest);
  assert.deepEqual(await checkStack(root), []);
});
