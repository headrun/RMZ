import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { build, version as esbuild } from 'esbuild';
import ts from 'typescript';

import { runtimeContract } from './contracts.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const source = file => readFile(join(root, file), 'utf8');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const { gateway, services } = JSON.parse(await source('specs/platform/platform.json'));
const domains = services.map(service => service.name);
export const targets = Object.freeze([...domains, gateway]);
if (domains.length !== 13 || new Set(targets).size !== 14 ||
    targets.some(name => !/^[a-z][a-z0-9-]+$/.test(name))) throw new Error('Review platform targets');

let packageManager;
async function toolchain() {
  const pins = JSON.parse(await source('tools/ci/stack.json'));
  const manifest = JSON.parse(await source('package.json'));
  const lock = await source('pnpm-lock.yaml');
  const node = (await source('.node-version')).trim();
  const pnpm = packageManager ??= execFileSync('pnpm', ['--version'], {
    cwd: root, encoding: 'utf8',
    env: { ...process.env, COREPACK_ENABLE_NETWORK: '0', npm_config_offline: 'true' },
  }).trim();
  if (node !== process.versions.node || pins.node !== node || pins.packageManager !== 'pnpm@' + pnpm
      || pins.packageManager !== manifest.packageManager || pins.other.esbuild !== esbuild
      || pins.other.typescript !== ts.version || manifest.devDependencies.typescript !== ts.version
      || manifest.devDependencies.esbuild !== esbuild
      || !lock.includes(`\n      esbuild:\n        specifier: ${esbuild}\n        version: ${esbuild}\n`)) {
    throw new Error('Release toolchain does not match the reviewed workspace');
  }
  return { node, pnpm, esbuild, typescript: ts.version, lockSha256: digest(lock) };
}

export function releasePlugin(target) {
  return {
    name: 'rmz-single-service',
    setup(builder) {
      const registry = join(root, 'packages/platform-runtime/src/registry.ts');
      builder.onLoad({ filter: /\/packages\/contracts\/[a-z-]+\/index\.ts$/ }, async ({ path }) => ({
        contents: runtimeContract(path, await readFile(path, 'utf8')), loader: 'ts',
      }));
      builder.onResolve({ filter: /^@rmz\// }, ({ path, importer, kind }) => {
        // The commerce barrel also exports simulators. Food uses only its contract.
        if (target === 'food-ordering' && path === '@rmz/connector-commerce') {
          return { path: join(root, 'specs/integrations/commerce/contract.ts') };
        }
        if (kind === 'dynamic-import' && importer === registry && domains.includes(path.slice(5))) {
          return path === '@rmz/' + target
            ? { path: 'factory', namespace: 'selected' }
            : { path: 'sibling', namespace: 'excluded' };
        }
      });
      builder.onLoad({ filter: /.*/, namespace: 'selected' }, () => ({
        contents: `export { createPostgresService } from '@rmz/${target}'`, resolveDir: dirname(registry), loader: 'js',
      }));
      builder.onLoad({ filter: /.*/, namespace: 'excluded' }, () => ({
        contents: 'throw new Error("Service unavailable in this image")', loader: 'js',
      }));
    },
  };
}

export function checkInputs(target, paths) {
  const prefix = 'services/' + target + '/src/';
  if (!paths.includes(prefix + 'index.ts')) throw new Error('Missing workload implementation');
  for (const path of paths) {
    if (path === '<stdin>' || path === 'excluded:sibling' || path === 'selected:factory' || path.startsWith('node_modules/')) continue;
    if (/\/(?:__tests__|__mocks__|tests?|fixtures?|demos?|mocks?|samples?|previews?|simulators?)[./]|\.(?:test|spec)\./i.test(path)
        || !((path.startsWith(prefix) && path.endsWith('.ts'))
        || (target === 'food-ordering' && path === 'specs/integrations/commerce/contract.ts')
        || /^packages\/(?:platform-runtime|service-runtime|auth-rbac|db-core|events)\/src\/.+\.ts$/.test(path)
        || /^packages\/contracts\/(?:core|index|[a-z-]+\/index)\.ts$/.test(path)
        || /^tools\/release\/(?:boot|gateway)\.mjs$/.test(path))) {
      throw new Error('Unexpected release input ' + path);
    }
  }
}

async function compile(target, pins) {
  const adapter = target === gateway
    ? "import { startGateway as start } from './tools/release/gateway.mjs';"
    : "import { runService as start } from './packages/platform-runtime/src/index.ts'; import { Pool } from 'pg';";
  const result = await build({
    absWorkingDir: root,
    stdin: {
      resolveDir: root,
      contents: `import { boot } from './tools/release/boot.mjs';\n${adapter}\nawait boot(${JSON.stringify(target)},${JSON.stringify(pins.node)},start${target === gateway ? '' : ',Pool'});`,
    },
    bundle: true, write: false, metafile: true, platform: 'node', format: 'esm',
    target: 'node' + pins.node, minify: true, legalComments: 'eof', logLevel: 'silent',
    define: { 'process.env.NODE_PG_FORCE_NATIVE': 'false' },
    banner: { js: 'import {createRequire as load} from "node:module";const require=load(import.meta.url);' },
    plugins: [releasePlugin(target)],
  });
  const inputs = Object.keys(result.metafile.inputs);
  checkInputs(target, inputs);
  const external = Object.values(result.metafile.outputs).flatMap(out => out.imports)
    .filter(item => !isBuiltin(item.path));
  // pg includes an optional, lazy C extension. No native driver ships in the runtime.
  if (external.some(({ path, kind }) => path !== 'pg-native' || kind !== 'require-call')
      || result.outputFiles.length !== 1 || result.warnings.length) {
    throw new Error('Unexpected module or warning in ' + target);
  }
  const file = result.outputFiles[0];
  if (file.text.includes(root) || /sourceMappingURL=|-----BEGIN (?:\w+ )*PRIVATE KEY-----|postgres(?:ql)?:\/\/[^/\s]+@|\b202[67]-\d\d-\d\dT\d\d:|demoRef1|exp_demo_01/.test(file.text)) {
    throw new Error('Review unexpected release contents in ' + target);
  }
  return file.contents;
}

export async function packageTargets(selected, destination) {
  if (!selected.length || new Set(selected).size !== selected.length || selected.some(name => !targets.includes(name))) {
    throw new Error('Select one known workload or all workloads');
  }
  const pins = await toolchain();
  const recipe = await source('tools/release/Dockerfile');
  const output = resolve(destination);
  await mkdir(dirname(output), { recursive: true });
  await mkdir(output, { mode: 0o700 }); // Never merge with a previous release or an existing checkout.
  const artifacts = [];
  try {
    for (const service of selected) {
      const dir = join(output, service);
      const code = await compile(service, pins);
      await mkdir(dir);
      const manifest = {
        service, ...pins, sha256: { 'server.mjs': digest(code), Dockerfile: digest(recipe) },
      };
      await writeFile(join(dir, 'server.mjs'), code);
      await writeFile(join(dir, 'Dockerfile'), recipe);
      await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
      artifacts.push(manifest);
    }
    return artifacts;
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}

export async function verifyPackage(directory, expected) {
  if (!targets.includes(expected)) throw new Error('Unknown release target');
  if (!(await lstat(directory)).isDirectory()) throw new Error('Unexpected package directory');
  const files = await readdir(directory, { withFileTypes: true });
  if (files.some(file => !file.isFile()) || files.map(file => file.name).sort().join() !== 'Dockerfile,manifest.json,server.mjs') {
    throw new Error('Unexpected package files');
  }
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
  const pins = await toolchain();
  if (manifest.service !== expected || Object.entries(pins).some(([key, value]) => value !== manifest[key])) {
    throw new Error('Stale release or wrong workload');
  }
  for (const file of ['Dockerfile', 'server.mjs']) {
    if (digest(await readFile(join(directory, file))) !== manifest.sha256[file]) throw new Error('Package digest mismatch');
  }
  if (manifest.sha256.Dockerfile !== digest(await source('tools/release/Dockerfile'))) throw new Error('Unexpected recipe');
  const { Dockerfile, 'server.mjs': server } = manifest.sha256;
  if (!isDeepStrictEqual(manifest, { service: expected, ...pins, sha256: { Dockerfile, 'server.mjs': server } })) {
    throw new Error('Unexpected release metadata');
  }
  if (server !== digest(await compile(expected, pins))) throw new Error('Package differs from current sources');
  return manifest;
}

if (import.meta.main) {
  const verify = process.argv[2] === '--verify';
  const [target, output, ...extra] = process.argv.slice(verify ? 3 : 2);
  if (!target || !output || extra.length) throw new Error('Usage: node tools/release/build.mjs [--verify] <service|all> <output-directory>');
  const selected = target === 'all' ? targets : [target];
  const artifacts = verify ? [] : await packageTargets(selected, output);
  if (verify) {
    for (const service of selected) artifacts.push(await verifyPackage(join(output, service), service));
  }
  for (const result of artifacts) {
    console.log(result.service, result.sha256['server.mjs']);
  }
}
