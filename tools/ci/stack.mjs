import { readFileSync } from 'node:fs';
import { glob, readdir, readFile } from 'node:fs/promises';
import { dirname, join, matchesGlob } from 'node:path';
import ts from 'typescript';

// A new direct SDK, config plugin or version needs a lead-reviewed policy change.
// The lockfile and Expo compatibility checks run separately.
const policy = JSON.parse(readFileSync(new URL('./stack.json', import.meta.url), 'utf8'));
const pins = new Map(Object.entries({
  ...policy.designSystemPeers, ...policy.mobileDependencies, ...policy.other, ...policy.candidates,
}));
const design = 'packages/mobile-design-system';
const dependencyFields = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));

function checkTypes(file, mobile, report) {
  const diagnostic = (error) => report(ts.flattenDiagnosticMessageText(error.messageText, ' '));
  const project = ts.getParsedCommandLineOfConfigFile(file, {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: diagnostic,
  });
  if (!project) return;
  project.errors.forEach(diagnostic);
  const options = project.options;
  if (options.strict !== true || options.noCheck) report('enable strict TypeScript and remove noCheck');
  for (const key of ['noImplicitAny', 'strictNullChecks', 'strictFunctionTypes', 'strictBindCallApply',
    'strictPropertyInitialization', 'strictBuiltinIteratorReturn', 'noImplicitThis', 'useUnknownInCatchVariables']) {
    if (options[key] === false) report(`remove the ${key} override that weakens strict mode`);
  }
  if (mobile) {
    const route = '.expo/types/router.d.ts';
    const coversRoute = (patterns) => Array.isArray(patterns) && patterns.some((pattern) => {
      if (typeof pattern !== 'string') return false;
      const glob = pattern.replace(/^\.\//, '');
      return matchesGlob(route, glob) || route.startsWith(glob + '/');
    });
    const { include, exclude, files } = project.raw;
    if (!coversRoute(files) && (!coversRoute(include) || coversRoute(exclude))) {
      report('include .expo/types/**/*.ts for typed Expo Router routes');
    }
  }
}

async function checkExpo(directory, resolveExpoConfig, claim, report) {
  if (!resolveExpoConfig && (await readdir(directory)).some((file) => /^app\.config\.[cm]?[jt]s$/.test(file))) {
    return report('dynamic app.config detected, provide the resolved Expo config to checkStack');
  }
  const config = resolveExpoConfig
    ? await resolveExpoConfig(directory)
    : await readJson(join(directory, 'app.json'));
  const expo = config.expo ?? config;
  const sdk = policy.designSystemPeers.expo.split('.')[0];
  if (expo.sdkVersion !== undefined && !String(expo.sdkVersion).startsWith(sdk + '.')) {
    report(`align sdkVersion with Expo SDK ${sdk} or infer it from the installed expo package`);
  }
  if (expo.platforms && !['ios', 'android'].every((os) => expo.platforms.includes(os))) {
    report('support both ios and android in platforms');
  }
  if (expo.experiments?.typedRoutes !== true) report('enable experiments.typedRoutes');
  const plugins = (expo.plugins ?? []).map((plugin) => Array.isArray(plugin) ? plugin[0] : plugin);
  for (const name of ['expo-router', 'expo-dev-client']) {
    if (!plugins.includes(name)) report(`include ${name} in Expo plugins`);
  }
  for (const name of plugins) {
    if (!policy.plugins.includes(name)) report(`Expo plugin ${name} needs lead approval in tools/ci/stack.json`);
  }
  claim('slug', expo.slug);
  claim('ios.bundleIdentifier', expo.ios?.bundleIdentifier);
  claim('android.package', expo.android?.package);
  const schemes = [expo.scheme, expo.ios?.scheme, expo.android?.scheme].flat().filter((v) => v !== undefined);
  if (!schemes.length) report('provide a unique Expo scheme');
  for (const scheme of schemes) claim('scheme', scheme);
  if (expo.extra?.eas?.projectId !== undefined) claim('extra.eas.projectId', expo.extra.eas.projectId);
}

// The optional resolver receives an absolute app path and returns expo config --json.
// Static checks and fixtures never import or run app.config files.
export async function checkStack(root, resolveExpoConfig) {
  const errors = [];
  const ids = new Map();
  const manifests = new Map();
  const directories = new Set(['.', design, 'packages/design-tokens', 'apps/mobile/employee']);
  for await (const directory of glob('apps/{mobile,web}/*/', { cwd: root, exclude: ['**/node_modules'] })) {
    directories.add(directory);
  }
  for await (const file of glob('{apps,packages,services}/**/package.json', {
    cwd: root, exclude: ['**/node_modules/**', '**/dist/**', 'apps/mobile/*/{ios,android}/**', '**/.expo/**'],
  })) directories.add(dirname(file));

  for (const directory of directories) {
    try {
      const pkg = await readJson(join(root, directory, 'package.json'));
      if (!pkg?.name) throw new Error('missing package name');
      if (manifests.has(pkg.name)) throw new Error(`duplicate workspace name ${pkg.name}`);
      manifests.set(pkg.name, { directory, pkg });
    } catch (error) {
      errors.push(`${directory}/package.json: ${error.message}`);
    }
  }

  const node = await readFile(join(root, '.node-version'), 'utf8').catch(() => '');
  if (node.trim() !== policy.node) errors.push(`.node-version: pin Node ${policy.node}`);
  let nativeWind = false;
  const mobileTailwind = new Set();
  for (const { directory, pkg } of manifests.values()) {
    const mobile = directory.startsWith('apps/mobile/');
    const report = (message) => errors.push(`${directory}/package.json: ${message}`);
    if (directory === '.') {
      if (![policy.node, '^' + policy.node].includes(pkg.engines?.node)) report(`align engines.node with ${policy.node}`);
      if (pkg.packageManager !== policy.packageManager) report(`pin packageManager to ${policy.packageManager}`);
    }
    for (const field of dependencyFields) {
      for (const [name, version] of Object.entries(pkg[field] ?? {})) {
        if (name.startsWith('@rmz/') && manifests.has(name)) {
          if (version !== 'workspace:*') report(`use workspace:* for ${name}`);
        } else if (name === 'tailwindcss' && !directory.startsWith('apps/web/')) {
          mobileTailwind.add(version);
        } else if (!pins.has(name)) {
          report(`${field}.${name} needs a workspace package or a lead-approved pin in tools/ci/stack.json`);
        } else if (pins.get(name) !== version) {
          report(`${field}.${name} must be ${pins.get(name)}, found ${version}`);
        }
        if (name === 'nativewind') nativeWind = true;
      }
    }
    if ((directory === design || directory === 'packages/web-ui') && !pkg.dependencies?.['@rmz/design-tokens']) {
      report('consume @rmz/design-tokens via workspace:*');
    }
    if (directory === design) {
      if (pkg.name !== '@rmz/mobile-design-system') report('restore @rmz/mobile-design-system');
      for (const name of Object.keys(policy.designSystemPeers)) {
        if (!pkg.peerDependencies?.[name]) report(`restore peerDependencies.${name}`);
        if (pkg.dependencies?.[name]) report(`move ${name} from dependencies to peerDependencies`);
      }
    }
    if (directory !== '.') {
      const script = pkg.scripts?.typecheck ?? '';
      if (!/^tsc\s+(?:(?:--project|-p)\s+(?:\.\/)?tsconfig\.json\s+)?--noEmit$/.test(script)) {
        report('provide a "typecheck": "tsc --noEmit" script for Turbo');
      }
      checkTypes(join(root, directory, 'tsconfig.json'), mobile,
        (message) => errors.push(`${directory}/tsconfig.json: ${message}`));
    }
    if (!mobile) continue;

    if (pkg.main !== 'expo-router/entry') report('use expo-router/entry as main');
    const start = pkg.scripts?.start ?? '';
    if (!/^expo\s+start\b/.test(start) || !/\s--dev-client(\s|$)/.test(start) || /\s--go\b/.test(start)) {
      report('use expo start --dev-client for start, keep Expo Go in a separate preview script');
    }
    for (const name of ['@rmz/mobile-design-system', ...Object.keys(policy.mobileDependencies),
      ...Object.keys(policy.designSystemPeers)]) {
      if (!pkg.dependencies?.[name]) report(`restore dependencies.${name}`);
    }
    const configError = (message) => errors.push(`${directory}/Expo config: ${message}`);
    function claim(field, value) {
      if (typeof value !== 'string' || !value.trim()) return configError(`provide a unique ${field}`);
      const key = field + ':' + value.trim().toLowerCase();
      const owner = ids.get(key);
      if (owner && owner !== directory) configError(`${field} must be distinct from ${owner}`);
      ids.set(key, directory);
    }
    try {
      await checkExpo(join(root, directory), resolveExpoConfig, claim, configError);
    } catch (error) {
      configError(`cannot read Expo configuration: ${error.message}`);
    }
  }
  if ((nativeWind || mobileTailwind.size) &&
      (mobileTailwind.size !== 1 || !/^3\.4\.\d+$/.test([...mobileTailwind][0]))) {
    errors.push('Pin one exact mobile tailwindcss 3.4.x version for NativeWind');
  }
  for await (const file of glob('tsconfig*.json', { cwd: root })) {
    checkTypes(join(root, file), false, (message) => errors.push(`${file}: ${message}`));
  }
  return errors;
}
