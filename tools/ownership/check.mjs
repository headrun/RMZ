import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const policy = 'tools/ownership/manifest.json';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const contains = (dir, path) => path === dir || path.startsWith(dir + '/');
const fold = (path) => path.normalize('NFD').toLowerCase();

function requireThat(ok, reason) {
  if (!ok) throw new Error(reason);
}

// Do not let path.resolve silently turn a traversal into an allowed write.
// lstat every existing component even for new files and dangling links.
function inspect(path) {
  requireThat(typeof path === 'string' && !/[\\:\p{Cc}]/u.test(path), 'Invalid path ' + JSON.stringify(path));
  const parts = path.split('/');
  requireThat(parts.every((part) => part && part !== '.' && part !== '..' && fold(part) !== '.git'),
    'Invalid path ' + JSON.stringify(path));
  let parent = root;
  let stat;
  for (const part of parts) {
    parent = join(parent, part);
    stat = lstatSync(parent, { throwIfNoEntry: false });
    if (!stat) break;
    requireThat(!stat.isSymbolicLink(), path + ': symlink in path');
    requireThat(stat.isFile() || stat.isDirectory(), path + ': unexpected file type');
  }
  return stat;
}

function validate(manifest) {
  requireThat(manifest.schemaVersion === 1 && manifest.contractVersion === '1.0.0' &&
    Array.isArray(manifest.assignments) && manifest.assignments.length, 'Invalid manifest or contract version');
  const owners = new Map();
  const paths = new Map();
  for (const entry of manifest.assignments) {
    const { owner, status, base, heldBy } = entry;
    requireThat(typeof owner === 'string' && /^[A-Za-z][A-Za-z0-9-]*$/.test(owner) && !owners.has(owner),
      'Invalid or duplicate owner ' + owner);
    requireThat(['planned', 'assigned', 'reserved', 'released'].includes(status) &&
      typeof base === 'string' && /^(?:absent|sha256:[a-f0-9]{64})$/.test(base) &&
      Array.isArray(entry.paths) && entry.paths.length, owner + ': missing paths, status or baseline');
    if (heldBy !== undefined) {
      const holder = manifest.assignments.find((other) => other.owner === heldBy);
      requireThat(status === 'reserved' && holder?.status === 'reserved' && holder.heldBy === undefined,
        owner + ': invalid reservation holder');
    }
    owners.set(owner, entry);
    for (const path of entry.paths) {
      inspect(path);
      for (const [other, name] of paths) {
        requireThat(!contains(fold(path), fold(other)) && !contains(fold(other), fold(path)),
          'Overlap between ' + name + ' (' + other + ') and ' + owner + ' (' + path + ')');
      }
      paths.set(path, heldBy ?? owner);
    }
  }
  return { owners, paths };
}

// The index and untracked files work before the first commit. Compare the
// actual working files, skipping tracked deletions so the diff sees removals.
function snapshot(roots = []) {
  const files = execFileSync('git', ['--literal-pathspecs', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...roots],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
  const entries = [];
  for (const path of new Set(files.sort())) {
    const stat = inspect(path);
    if (!stat) continue;
    requireThat(stat.isFile(), path + ': expected a regular file');
    entries.push([path, (stat.mode & 0o111 ? 'x:' : 'f:') + sha256(readFileSync(join(root, path)))]);
  }
  return Object.fromEntries(entries);
}

function changes(previous, current) {
  requireThat(previous && typeof previous === 'object' && !Array.isArray(previous) &&
    previous[policy] && previous[policy] === current[policy], 'Invalid snapshot or changed ownership manifest');
  const paths = new Set([...Object.keys(previous), ...Object.keys(current)]);
  const changed = [];
  for (const path of paths) {
    if (Object.hasOwn(previous, path)) {
      requireThat(typeof previous[path] === 'string' && /^[fx]:[a-f0-9]{64}$/.test(previous[path]),
        'Invalid snapshot digest for ' + path);
    }
    if (previous[path] !== current[path]) changed.push(path);
  }
  return changed;
}

function checkPaths({ paths }, owner, changed) {
  const issues = [];
  for (const path of changed) {
    inspect(path);
    const reserved = [...paths].find(([dir]) => contains(dir, path))?.[1];
    if (reserved !== owner) issues.push(path + (reserved ? ': owned by ' + reserved : ': unassigned'));
  }
  requireThat(!issues.length, issues.join('\n'));
  console.log(owner + ': checked ' + changed.length + ' changed path(s)');
}

function run(args) {
  inspect(policy);
  const manifest = JSON.parse(readFileSync(join(root, policy), 'utf8'));
  const registry = validate(manifest);
  if (!args.length) {
    console.log(registry.owners.size + ' owners, ' + registry.paths.size +
      ' exclusive paths, contract ' + manifest.contractVersion);
    return;
  }
  if (args.length === 1 && args[0] === '--snapshot') {
    console.log(JSON.stringify(snapshot(), null, 2));
    return;
  }

  const [flag, owner, mode, ...rest] = args;
  requireThat(flag === '--owner' && owner, 'Expected --snapshot or --owner <id> (--base | --since <file> | -- <paths...>)');
  const assignment = registry.owners.get(owner);
  requireThat(assignment && assignment.status !== 'released', 'Unknown or released owner ' + owner);

  if (mode === '--base' && !rest.length) {
    const entries = Object.entries(snapshot(assignment.paths));
    const base = entries.length ? 'sha256:' + sha256(JSON.stringify(entries)) : 'absent';
    requireThat(assignment.base === base, owner + ': baseline changed from ' + assignment.base + ' to ' + base);
    console.log(owner + ': ' + entries.length + ' file(s), base ' + base);
  } else if (mode === '--since' && rest.length === 1) {
    const previous = JSON.parse(readFileSync(rest[0], 'utf8'));
    checkPaths(registry, owner, changes(previous, snapshot()));
  } else {
    requireThat(mode === '--' && rest.length, 'Expected --base, --since <file> or -- <paths...>');
    checkPaths(registry, owner, rest);
  }
}

try {
  run(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
