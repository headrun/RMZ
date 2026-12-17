// Validate attestations supplied by a trusted runner. The runner/reviewer must
// verify the binaries, physical devices and sanitised reports behind the hashes.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, globSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, isAbsolute, join, sep } from 'node:path';
import ts from 'typescript';

// Deliberately independent of the version allowlist. Approving an SDK pin does
// not waive hardware checks. Unknown dependencies require evidence by default.
const demo = new Set(`
  @tanstack/react-query @tanstack/query-core zod @babel/core @expo/dom-webview @expo/log-box
  @expo/metro-runtime @react-native/metro-config @types/react babel-preset-expo expo expo-blur
  expo-constants expo-dev-client expo-doctor expo-glass-effect expo-haptics expo-linear-gradient
  expo-linking expo-router expo-status-bar expo-system-ui lucide-react-native react react-dom
  react-native react-native-gesture-handler react-native-qrcode-svg react-native-reanimated
  react-native-safe-area-context react-native-screens react-native-svg react-native-web
  react-native-worklets typescript zustand
`.trim().split(/\s+/));
const generated = /^(?:node_modules|\.turbo|\.expo|dist|coverage|\.DS_Store|\.gitignore|expo-env\.d\.ts|.*\.tsbuildinfo)$/;
const platforms = ['ios', 'android'];
const budgets = { 60: 16.67, 120: 8.33 };
const operatorChecks = [
  'cameraDenied', 'handoverIsolation', 'sessionWipe', 'delayedPushCleanup',
  'roleAndCacheSwitch', 'lostAckBeforeReceipt', 'lostAckAfterCommit', 'restartAndReconcile',
  'unauthorisedOperator', 'parcelAndDraftHandover',
];
const releaseChecks = ['scroll', 'quickReversal', 'sheetSwipe', 'haptics', 'reducedMotion',
  'reducedTransparency', 'screenReader', 'textScaling'];

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function* files(root, dir) {
  for (const name of readdirSync(join(root, dir)).sort()) {
    if (generated.test(name) || (/^apps\/mobile\/[^/]+$/.test(dir) && /^(ios|android)$/.test(name))) continue;
    const path = dir + '/' + name;
    const stat = lstatSync(join(root, path));
    if (stat.isDirectory()) yield* files(root, path);
    else {
      requireThat(stat.isFile(), 'Unexpected link or special file in mobile sources');
      yield path;
    }
  }
}

// Traverse runtime links, including undeclared imports of hoisted packages.
// Hash the lockfile in full, but never inspect unrelated workspaces for SDKs.
function inputs(root, app, config, workspaces) {
  // Include effective native config, excluding Expo's machine-specific _internal paths.
  const { ios, android, plugins, runtimeVersion, version } = config;
  const hash = createHash('sha256').update(JSON.stringify({ ios, android, plugins, runtimeVersion, version }));
  function read(path) {
    const bytes = readFileSync(join(root, path));
    hash.update(path + '\0' + bytes.length + '\0').update(bytes);
    return bytes;
  }
  for (const path of ['.node-version', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'package.json']) read(path);
  const journeys = 'tests/mobile/' + app;
  const supplemental = app === 'employee' ? 'tests/mobile/employee-contract' : 'tests/mobile/operations';
  for (const directory of [journeys, supplemental]) {
    if (existsSync(join(root, directory))) for (const path of files(root, directory)) read(path);
  }
  const pending = new Set(['apps/mobile/' + app]);
  let native = false;
  function include(name) {
    if (workspaces.has(name)) pending.add(workspaces.get(name));
    else if (!demo.has(name) && !isBuiltin(name)) native = true;
  }
  for (const dir of pending) for (const path of files(root, dir)) {
    const bytes = read(path);
    if (/\/(?:tests|__tests__|__mocks__)\/|\.(?:test|spec|d)\.[cm]?[jt]sx?$/.test(path)) continue;
    if (/(?:^|\/)(?:app\.config\.|react-native\.config\.|expo-module\.config\.)|\.(?:swift|kt|java|mm?|h|cpp|gradle|podspec|entitlements)$/.test(path)) native = true;
    if (path.endsWith('/package.json')) {
      const pkg = JSON.parse(bytes);
      if (pkg.codegenConfig || pkg.expo?.autolinking) native = true;
      for (const key of ['dependencies', 'peerDependencies', 'optionalDependencies']) Object.keys(pkg[key] ?? {}).forEach(include);
      for (const name of Object.keys(pkg.devDependencies ?? {})) {
        if (/^(?:expo-|react-native-|@react-native-firebase\/|@expo\/)/.test(name)) include(name);
      }
    }
    if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
    const source = bytes.toString();
    if (/\b(?:NativeModules|TurboModuleRegistry|require(?:Optional)?NativeModule|requireNativeComponent|codegenNativeComponent)\b/.test(source)) native = true;
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      if (fileName.startsWith('.')) {
        const target = join(dirname(path), fileName);
        if (target.startsWith('tools/headrun/')) {
          // The installed pilot reaches shared login, duty and journal code
          // outside the Expo workspace. Include platform siblings as well.
          const group = target.split('/').slice(0, 3).join('/');
          if (existsSync(join(root, group))) pending.add(group);
        } else if (target.startsWith('packages/')) {
          // Resolve the actual owning package, even for a file at a package root.
          const owner = [...workspaces.values()].filter(dir => target === dir || target.startsWith(dir + '/'))
            .sort((a, b) => b.length - a.length)[0];
          pending.add(owner ?? target.split('/').slice(0, 2).join('/'));
        }
      } else include(fileName.split('/').slice(0, fileName.startsWith('@') ? 2 : 1).join('/'));
    }
  }
  return { native, fingerprint: hash.digest('hex') };
}

export function inspectApps(root, resolveExpoConfig) {
  const workspaces = new Map();
  for (const path of globSync(['packages/*/package.json', 'packages/contracts/*/package.json'], { cwd: root })) {
    workspaces.set(JSON.parse(readFileSync(join(root, path))).name, dirname(path));
  }
  const apps = readdirSync(join(root, 'apps/mobile'), { withFileTypes: true });
  requireThat(apps.some((d) => d.name === 'employee' && d.isDirectory()), 'Missing Employee app');
  return apps.filter((d) => !generated.test(d.name) && !d.isFile()).map(({ name: app }) => {
    const dir = 'apps/mobile/' + app;
    requireThat(/^[a-z][a-z0-9-]*$/.test(app) && lstatSync(join(root, dir)).isDirectory(), 'Invalid mobile app directory');
    const pkg = JSON.parse(readFileSync(join(root, dir, 'package.json')));
    const resolved = resolveExpoConfig ? resolveExpoConfig(join(root, dir)) : JSON.parse(readFileSync(join(root, dir, 'app.json')));
    const config = resolved.expo ?? resolved;
    const ids = { ios: config.ios?.bundleIdentifier, android: config.android?.package };
    const sdk = pkg.dependencies?.expo;
    requireThat(sdk && pkg.dependencies?.['expo-dev-client'] && platforms.every((p) =>
      typeof ids[p] === 'string' && ids[p] && ids[p].toLowerCase() !== 'host.exp.exponent'),
      app + ': expected pinned Expo, dev client and both app IDs');
    const operations = app !== 'employee';
    const tablet = operations && app !== 'delivery-runner';
    const source = inputs(root, app, config, workspaces);
    const native = operations || source.native || config.plugins?.some((p) => !['expo-router', 'expo-dev-client'].includes(p)) ||
      Object.keys(config.android).some((k) => k !== 'package') ||
      Object.keys(config.ios).some((k) => !['bundleIdentifier', 'infoPlist'].includes(k)) ||
      Object.keys(config.ios.infoPlist ?? {}).some((k) => k !== 'CADisableMinimumFrameDurationOnPhone');
    const checks = ['maestro', ...(native ? ['nativeIntegrations'] : []), ...(operations ? operatorChecks : []),
      ...(tablet ? ['tabletRotation'] : [])];
    return { app, fingerprint: source.fingerprint, ids, sdk, device: tablet ? 'physical-tablet' : 'physical-phone',
      development: native ? checks : [], release: [...checks, ...releaseChecks, ...(operations ? [] : ['passRotation', 'slowNetwork'])] };
  });
}

function exactKeys(value, names) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every((key) => Object.hasOwn(value, key));
}

function digest(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) && new Set(value).size > 1;
}

function verify(spec, evidence, release) {
  requireThat(exactKeys(evidence, ['app', 'fingerprint', 'records']) && evidence.app === spec.app &&
    evidence.fingerprint === spec.fingerprint && Array.isArray(evidence.records), 'wrong app, stale fingerprint or invalid records');
  const builds = new Map();
  for (const record of evidence.records) {
    const production = record?.build === 'release';
    requireThat(exactKeys(record, ['platform', 'build', 'appId', 'sdk', 'device', 'model', 'os', 'testedAt',
      'binarySha256', 'reportSha256', 'checks', ...(production ? ['trace', 'frameMs'] : [])]), 'invalid evidence fields');
    const { platform, build, model, testedAt, binarySha256, reportSha256, checks, frameMs } = record;
    const key = platform + '/' + build;
    requireThat(platforms.includes(platform) && (production || build === 'custom-development') &&
      record.appId === spec.ids[platform] && record.sdk === spec.sdk, 'wrong platform, build, app ID or Expo SDK');
    const hardware = platform === 'ios'
      ? (spec.device === 'physical-tablet' ? /^iPad\d+,\d+$/ : /^iPhone\d+,\d+$/)
      : /^(?!.*(?:simulator|emulator|browser|expo.?go|virtual|sdk|generic|x86|chrome|avd|qemu|playwright|web|ipad|iphone))(?=.*\d)[a-z][a-z0-9._-]{2,39}$/i;
    requireThat(record.device === spec.device && typeof model === 'string' && hardware.test(model) &&
      typeof record.os === 'string' && /^\d{1,3}(?:\.\d{1,3}){0,3}$/.test(record.os),
      'expected a physical device model code and numeric OS version');
    requireThat(typeof testedAt === 'string' && Date.parse(testedAt) <= Date.now() &&
      new Date(testedAt).toISOString() === testedAt, 'expected a non-future UTC test timestamp');
    requireThat(digest(binarySha256) && digest(reportSha256) && binarySha256 !== reportSha256, 'missing binary or report SHA-256');
    const expected = production ? spec.release : spec.development;
    requireThat(expected.length && exactKeys(checks, expected) && expected.every((k) => checks[k] === true),
      key + ' requires all passing checks: ' + expected.join(', '));
    if (!builds.has(key)) {
      requireThat(![...builds.values()].some((b) => b.binary === binarySha256), 'same binary across different builds');
      builds.set(key, { binary: binarySha256, rates: new Set() });
    }
    const entry = builds.get(key);
    requireThat(entry.binary === binarySha256, 'mixed binaries for ' + key);
    if (!production) continue;
    requireThat(record.trace === (platform === 'ios' ? 'instruments' : 'android-frame-trace') &&
      frameMs && typeof frameMs === 'object' && Object.keys(frameMs).length, 'missing physical frame trace');
    for (const [rate, ms] of Object.entries(frameMs)) {
      requireThat(Object.hasOwn(budgets, rate) && Number.isFinite(ms) && ms > 0 && ms <= budgets[rate],
        key + ' requires 60 Hz ≤ 16.67 ms and 120 Hz ≤ 8.33 ms');
      entry.rates.add(rate);
    }
  }
  for (const platform of platforms) {
    if (spec.development.length) requireThat(builds.has(platform + '/custom-development'), platform + ' custom development build required');
    if (release) requireThat(Object.keys(budgets).every((hz) => builds.get(platform + '/release')?.rates.has(hz)),
      platform + ' physical release build required at 60 and 120 Hz');
  }
}

export function checkDevices(root, specs, directory, release) {
  for (const spec of specs) {
    if (!release && !spec.development.length) continue;
    const name = spec.app + '.json';
    requireThat(directory && isAbsolute(directory) && existsSync(directory),
      'Set RMZ_DEVICE_EVIDENCE_DIR to an absolute trusted artifact directory with ' + name);
    const path = join(realpathSync(directory), name);
    requireThat(!path.startsWith(realpathSync(root) + sep) && lstatSync(path, { throwIfNoEntry: false })?.isFile(),
      'Expected a regular ' + name + ' file outside the checkout');
    let data;
    try { data = JSON.parse(readFileSync(path)); } catch { throw new Error('Unreadable or invalid JSON in ' + name); }
    try { verify(spec, data, release); } catch (error) { throw new Error(name + ': ' + error.message); }
  }
}

if (import.meta.main) {
  try {
    const [flag, ...extra] = process.argv.slice(2);
    requireThat(!extra.length && [undefined, '--fingerprint', '--release'].includes(flag),
      'Usage: node tools/ci/device-evidence.mjs [--fingerprint|--release]');
    const root = process.cwd();
    const specs = inspectApps(root, (cwd) => {
      try {
        return JSON.parse(execFileSync(join(root, 'node_modules/.bin/expo'), ['config', '--json'],
          { cwd, stdio: 'pipe', timeout: 60_000, env: { ...process.env, EXPO_NO_TELEMETRY: '1', EXPO_OFFLINE: '1' } }));
      } catch { throw new Error('Failed to resolve Expo config for ' + cwd); }
    });
    if (flag === '--fingerprint') console.log(JSON.stringify(specs, null, 2));
    else {
      checkDevices(root, specs, process.env.RMZ_DEVICE_EVIDENCE_DIR, flag === '--release');
      for (const spec of specs) console.log(spec.app + (flag === '--release' ? ': release evidence checked'
        : spec.development.length ? ': development evidence checked' : ': demo only, no hardware sign-off'));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
