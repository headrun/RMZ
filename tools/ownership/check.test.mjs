import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const manifest = JSON.parse(readFileSync(new URL('manifest.json', import.meta.url), 'utf8'));

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rmz-ownership-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  const tool = join(repo, 'tools/ownership');
  mkdirSync(tool, { recursive: true });
  copyFileSync(new URL('check.mjs', import.meta.url), join(tool, 'check.mjs'));
  const save = (data) => writeFileSync(join(tool, 'manifest.json'), JSON.stringify(data));
  save(manifest);
  function run(args = [], failure) {
    const proc = spawnSync(process.execPath, ['tools/ownership/check.mjs', ...args],
      { cwd: repo, encoding: 'utf8', timeout: 10000 });
    assert.equal(proc.status, failure ? 1 : 0, proc.error?.message ?? proc.stderr + proc.stdout);
    if (failure) assert.match(proc.stderr, failure);
    return proc.stdout;
  }
  return { run, repo, save, before: join(dir, 'before.json') };
}

test('all §13 service, client and specification assignments match the master plan', (t) => {
  const { run } = fixture(t);
  assert.match(run(), /exclusive paths, contract 1\.0\.0/);
  const plan = readFileSync(new URL('../../docs/MASTER_PLAN.md', import.meta.url), 'utf8');
  const registry = new Map(manifest.assignments.map((row) => [row.slot ?? row.owner, row]));
  const specs = [...plan.matchAll(/^\| (\d\d) \| `(specs\/[^`]+)`/gm)];
  const components = [...plan.matchAll(/\| ([SA]\d\d) \| `((?:services|apps)\/[^`]+)\/`/g)];
  assert.equal(specs.length, 22);
  assert.equal(components.filter(([, id]) => id.startsWith('S')).length, 13);
  assert.equal(components.filter(([, id]) => id.startsWith('A')).length, 10);
  for (const [, id, path] of specs) assert.deepEqual(registry.get('W' + id).paths, [path]);
  for (const [, id, path] of components) assert.ok(registry.get(id).paths.includes(path), id + ' ' + path);
  assert.equal(registry.get('A01').owner, 'Design');
  assert.equal(registry.get('A01').status, 'reserved');
  for (const id of ['A01', 'S01']) assert.match(registry.get(id).base, /^sha256:[a-f0-9]{64}$/);
});

test('explicit path checks require no Git checkout and protect Employee, both identity roots and lead integration', (t) => {
  const { run } = fixture(t);
  run(['--owner', 'S01', '--', 'services/identity/index.mjs', 'services/identity-and-tenancy/tests/new.test.ts']);
  run(['--owner', 'Design', '--', 'apps/mobile/employee/app/index.tsx',
    'packages/design-tokens/src/index.ts', 'packages/mobile-design-system/src/index.ts']);
  run(['--owner', 'Tokens', '--', 'packages/design-tokens/src/index.ts'], /owned by Design/);
  run(['--owner', 'MobileDesign', '--', 'packages/mobile-design-system/src/index.ts'], /owned by Design/);
  run(['--owner', 'A01', '--', 'apps/mobile/employee/app/index.tsx'], /Unknown or released/);
  run(['--owner', 'W19', '--', 'specs/ui/employee/README.md', 'apps/mobile/employee/src/file.ts'], /owned by Design/);
  run(['--owner', 'S02', '--', 'services/identity/index.mjs'], /owned by S01/);
  run(['--owner', 'Lead', '--', 'tools/ci/stack.json', 'pnpm-lock.yaml', 'packages/contracts/foo/schema.ts',
    'tsconfig.base.json']);
  run(['--owner', 'S01', '--', 'packages/contracts/identity-and-tenancy/index.ts'], /owned by Lead/);
  run(['--owner', 'S01', '--', 'services/identity-alt/x.ts'], /unassigned/);
  run(['--owner', 'S01', '--', 'services'], /unassigned/);
  run(['--owner', 'S01', '--'], /Expected/);
  run(['--owner', 'invalid', '--', 'services/identity/test.ts'], /Unknown or released/);
});

test('duplicate or nested claims fail in either order, including aliases on case-insensitive filesystems', (t) => {
  const { save, run } = fixture(t);
  for (const path of ['services/identity', 'services', 'services/identity/src', 'SERVICES/Identity/src']) {
    const data = structuredClone(manifest);
    data.assignments.push({ owner: 'Extra', base: 'absent', paths: [path], status: 'planned' });
    save(data);
    run([], /Overlap/);
  }
});

test('reject invalid metadata, invalid reserved paths, duplicate and released owners', (t) => {
  const { save, run } = fixture(t);
  for (const [change, error] of [
    [{ status: 'in-review' }, /status/], [{ base: 'fixture' }, /baseline/],
    [{ paths: [] }, /paths/], [{ paths: ['../external'] }, /Invalid path/],
    [{ owner: 'S02' }, /duplicate owner/], [{ status: 'reserved', heldBy: 'Missing' }, /invalid reservation holder/],
  ]) {
    const data = structuredClone(manifest);
    Object.assign(data.assignments[0], change);
    save(data);
    run([], error);
  }
  save({ ...manifest, contractVersion: '0.1.0' });
  run([], /contract version/);
  const data = structuredClone(manifest);
  data.assignments.find(({ owner }) => owner === 'S01').status = 'released';
  save(data);
  run(['--owner', 'S01', '--', 'services/identity/index.mjs'], /released/);
});

test('do not normalize absolute, ambiguous or traversing paths into an allowed edit', (t) => {
  const { run } = fixture(t);
  for (const path of ['.', '/services/identity/x', 'C:/services/identity/x', 'services/identity/../notifications/x',
    'services/identity/./x', 'services/identity//x', 'services/identity/..\\x', 'services/identity/x\ny']) {
    run(['--owner', 'S01', '--', path], /Invalid path/);
  }
});

test('symlinked parents, dangling leaves and linked reservations fail closed', (t) => {
  const { run, repo } = fixture(t);
  mkdirSync(join(repo, 'services/identity'), { recursive: true });
  symlinkSync('../notifications', join(repo, 'services/identity/link'));
  run(['--owner', 'S01', '--', 'services/identity/link'], /symlink/);
  run(['--owner', 'S01', '--', 'services/identity/link/new.ts'], /symlink/);
  symlinkSync('identity', join(repo, 'services/notifications'));
  run([], /symlink/);
});

test('on an unborn Git branch, hash comparisons see new, modified, executable, deleted and moved files', (t) => {
  const { run, repo, before } = fixture(t);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  for (const dir of ['services/notifications', 'services/mobility']) mkdirSync(join(repo, dir), { recursive: true });
  const owner = ['--owner', 'S02'];
  run([...owner, '--base']);
  const owned = join(repo, 'services/notifications/test.ts');
  const other = join(repo, 'services/mobility/test.ts');
  writeFileSync(other, 'original');
  execFileSync('git', ['add', 'services/mobility/test.ts'], { cwd: repo });
  writeFileSync(before, run(['--snapshot']));
  const check = [...owner, '--since', before];
  assert.match(run(check), /checked 0 /);
  writeFileSync(owned, 'new');
  assert.match(run(check), /checked 1 /);
  run([...owner, '--base'], /baseline changed/);
  writeFileSync(other, 'changed');
  run(check, /mobility\/test.ts: owned by S04/);
  writeFileSync(other, 'original');
  chmodSync(other, 0o755);
  run(check, /owned by S04/);
  chmodSync(other, 0o644);
  renameSync(other, join(repo, 'services/notifications/moved.ts'));
  run(check, /mobility\/test.ts: owned by S04/);
  rmSync(owned);
  writeFileSync(before, run(['--snapshot']));
  writeFileSync(join(repo, 'unexpected.txt'), 'unknown');
  run(check, /unexpected.txt: unassigned/);
});

test('snapshot comparison rejects a changed policy, a bad digest or an unreadable baseline', (t) => {
  const { run, repo, before, save } = fixture(t);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  const check = ['--owner', 'Ownership', '--since', before];
  const snapshot = run(['--snapshot']);
  writeFileSync(before, '{}');
  run(check, /Invalid snapshot/);
  writeFileSync(before, JSON.stringify({ ...JSON.parse(snapshot), 'tools/ownership/check.mjs': 'forged' }));
  run(check, /Invalid snapshot digest/);
  writeFileSync(before, snapshot);
  save({ ...manifest, assignments: [...manifest.assignments].reverse() });
  run(check, /changed ownership manifest/);
});
