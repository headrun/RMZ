import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { domains } from '@rmz/contracts';
import { build } from 'esbuild';
import { requiredCallbacks } from '../../packages/platform-runtime/src/registry.ts';
import { checkInputs, packageTargets, releasePlugin, targets, verifyPackage } from './build.mjs';
import { denialOptions } from './tests/adapter.mjs';

const gateway = 'api-edge-bff';
const sample = 'runner-delivery';
const base = await mkdtemp(join(tmpdir(), 'rmz-release-'));
const output = join(base, 'first');
const adapter = join(base, 'adapter.mjs');
const defaults = {
  NODE_ENV: 'production', RMZ_DEPLOYMENT_MODE: 'active', RMZ_EXPECTED_GENERATION: '1',
  HOST: '127.0.0.1', PORT: '30450',
};
let artifacts;
after(() => rm(base, { recursive: true, force: true }));
before(async () => {
  await copyFile(new URL('./tests/adapter.mjs', import.meta.url), adapter);
  artifacts = await packageTargets(targets, output);
});

test('all and single builds agree, including the lock digest and exact build contexts', async () => {
  assert.deepEqual([...targets].sort(), [...domains.map(d => d.name), gateway].sort());
  assert.equal(artifacts.length, 14);
  for (const artifact of artifacts) {
    const { service } = artifact;
    assert.deepEqual(await verifyPackage(join(output, service), service), artifact);
  }
  const single = await packageTargets([sample], join(base, 'one'));
  assert.deepEqual(single, artifacts.filter(a => a.service === sample));
});

test('unknown, mixed, stale and tampered build contexts fail closed', async () => {
  const prefix = 'services/' + sample + '/src/';
  for (const bad of ['services/bookings/src/index.ts', prefix + 'demo.ts', prefix + 'credentials.json',
    prefix + 'work.test.ts', prefix + 'fixtures/input.ts', 'tools/release/tests/adapter.mjs']) {
    assert.throws(() => checkInputs(sample, [prefix + 'index.ts', bad]), /Unexpected release input/);
  }
  await assert.rejects(packageTargets(['../'], base), /known workload/);
  await assert.rejects(packageTargets([sample], output), { code: 'EEXIST' });
  const context = join(base, 'tamper');
  const [tampered] = await packageTargets([sample], context);
  const folder = join(context, sample);
  await assert.rejects(verifyPackage(folder, gateway), /wrong workload/);
  await appendFile(join(folder, 'server.mjs'), '\n');
  await assert.rejects(verifyPackage(folder, sample), /digest/);
  tampered.sha256['server.mjs'] = createHash('sha256').update(await readFile(join(folder, 'server.mjs'))).digest('hex');
  await writeFile(join(folder, 'manifest.json'), JSON.stringify(tampered));
  await assert.rejects(verifyPackage(folder, sample), /differs from current sources/);
  await writeFile(join(folder, '.env'), 'unexpected');
  await assert.rejects(verifyPackage(folder, sample), /Unexpected package files/);
});

test('release contracts preserve every public operation and event schema while omitting examples', async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../../packages/contracts/index.ts', import.meta.url))],
    bundle: true, write: false, format: 'esm', platform: 'node', plugins: [releasePlugin(gateway)],
  });
  const path = join(base, 'contracts.mjs');
  await writeFile(path, result.outputFiles[0].contents);
  const { domains: stripped } = await import(pathToFileURL(path).href);
  assert.deepEqual(stripped.map(d => d.name), domains.map(d => d.name));
  for (const [index, expected] of domains.entries()) {
    const actual = stripped[index];
    assert.deepEqual(actual.consumes, expected.consumes);
    assert.deepEqual(Object.keys(actual.emits), Object.keys(expected.emits));
    for (const [name, schema] of Object.entries(expected.emits)) {
      assert.deepEqual(actual.emits[name].toJSONSchema(), schema.toJSONSchema());
    }
    assert.deepEqual(Object.keys(actual.operations), Object.keys(expected.operations));
    for (const [name, { input, output, example, ...metadata }] of Object.entries(expected.operations)) {
      const { input: apiInput, output: apiOutput, ...packaged } = actual.operations[name];
      assert.deepEqual(packaged, metadata);
      assert.deepEqual(apiInput.toJSONSchema(), input.toJSONSchema());
      assert.deepEqual(apiOutput.toJSONSchema(), output.toJSONSchema());
      assert.deepEqual(apiInput.parse(example.input), input.parse(example.input));
      assert.deepEqual(apiOutput.parse(example.output), output.parse(example.output));
    }
  }
});

function assertDenied(service, extra, expectedCleanup = '') {
  const child = spawnSync(process.execPath, ['server.mjs'], {
    cwd: join(output, service), env: { ...defaults, ...extra }, encoding: 'utf8', timeout: 8000,
  });
  assert.equal(child.status, 1, service);
  assert.equal(child.stdout, expectedCleanup);
  assert.equal(child.stderr, 'Runtime startup denied\n');
}

test('each package refuses to listen without a deployment adapter', () => {
  for (const service of targets) assertDenied(service);
});

const deniedLookups = [
  ['identity-and-tenancy', 'employeeResources', []],
  ['identity-and-tenancy', 'visitorActive', false],
  ['mobility', 'visitorAccess', undefined],
  ['food-ordering', 'visit', null],
  ['payments-and-finance', 'visitorPayment', undefined],
  ['payments-and-finance', 'source', undefined],
];

test('synthetic employee and visitor lookups synchronously deny access across scope changes', () => {
  for (const [service, name, expected] of deniedLookups) {
    const options = denialOptions(service, requiredCallbacks[service]);
    for (const scope of [
      { tenant: 'first', campus: 'east', principal: 'one' },
      { tenant: 'first', campus: 'west', principal: 'one' },
      { tenant: 'second', campus: 'west', principal: 'two' },
    ]) {
      const result = options[name](Object.freeze(scope));
      assert.deepEqual(result, expected, service + '.' + name);
      if (Array.isArray(result)) result.push('prior scope');
    }
  }
});

for (const [service, lookup] of deniedLookups) {
  test(service + ' refuses a missing ' + lookup + ' callback and releases the deployment', () => {
    assert.ok(requiredCallbacks[service].includes(lookup));
    const remaining = requiredCallbacks[service].filter(name => name !== lookup);
    assert.equal(Object.hasOwn(denialOptions(service, remaining), lookup), false);
    assertDenied(service, {
      RMZ_ADAPTER: adapter, TEST_CALLBACKS: JSON.stringify({ ...requiredCallbacks, [service]: remaining }),
    }, 'pool closed\nadapter closed\n');
  });
}

test('the image fixes the service, validates the active writer and hides adapter errors', async () => {
  const fail = join(base, 'fail.mjs');
  await writeFile(fail, 'export function createDeployment(){throw new Error("private diagnostic")}');
  for (const service of [sample, gateway]) {
    assertDenied(service, { RMZ_ADAPTER: fail });
    assertDenied(service, { RMZ_ADAPTER: 'https://example.invalid/module.mjs' });
    assertDenied(service, { RMZ_ADAPTER: '../adapter.mjs' });
    for (const invalid of [{ RMZ_DEPLOYMENT_MODE: 'standby' }, { RMZ_EXPECTED_GENERATION: '0' },
      { RMZ_SERVICE: 'events' }, { NODE_ENV: 'development' }, { PORT: '65536' }]) {
      assertDenied(service, { RMZ_ADAPTER: adapter, TEST_CALLBACKS: JSON.stringify(requiredCallbacks), ...invalid });
    }
  }
});

async function loopbackPort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return String(port);
}

for (const service of targets) {
  test(service + ' binds only with provisioned adapters, denies stale authority and drains', async () => {
    const port = await loopbackPort();
    const child = spawn(process.execPath, ['server.mjs'], {
      cwd: join(output, service), timeout: 15000, killSignal: 'SIGKILL',
      env: { ...defaults, PORT: port, RMZ_ADAPTER: adapter, TEST_CALLBACKS: JSON.stringify(requiredCallbacks) },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    const closed = once(child, 'close');
    try {
      await Promise.race([once(child.stdout, 'data'), closed]);
      assert.equal(stdout, 'Runtime listening ' + service + '\n', stderr);
      const edge = service === gateway;
      const url = 'http://127.0.0.1:' + port + (edge ? '/api/v1/deliveries' : '/readyz');
      const headers = edge
        ? { 'x-tenant-id': 'test', 'x-campus-id': 'test', 'x-correlation-id': 'probe', authorization: 'Bearer probe' }
        : { authorization: 'Bearer probe' };
      const probe = () => fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(4000) });
      const current = await probe();
      assert.equal(current.status, edge ? 401 : 200);
      if (edge) assert.equal((await current.json()).code, 'UNAUTHENTICATED');
      else assert.deepEqual(await current.json(), { ready: true });
      const stale = await probe();
      assert.equal(stale.status, 503);
      assert.match(stale.headers.get('cache-control'), /no-store/);
      assert.equal((await stale.json()).code, 'UNAVAILABLE');
      child.kill('SIGTERM');
      assert.deepEqual(await closed, [0, null]);
      assert.equal(stderr, '');
      assert.equal(stdout, 'Runtime listening ' + service + '\n' + (edge ? '' : 'pool closed\n') + 'adapter closed\n');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    }
  });
}
