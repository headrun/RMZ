// A single reviewed phase on stdout. Never execute SQL or consult a connection environment.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { freshInstall } from '../../packages/db-core/src/provision.ts';

const hash = value => createHash('sha256').update(value).digest('hex');
const usage = 'Use direct or iam <project>, optionally followed by sql-a or sql-b and bootstrap, activate, create <service> or install <service>.';

export function render(args) {
  const [mode, ...rest] = args;
  if (mode !== 'direct' && mode !== 'iam') throw new Error(usage);
  const plans = freshInstall(mode === 'iam' ? { mode, project: rest.shift() } : { mode });
  if (!rest.length) {
    const report = plans.map(({ primary, bootstrap, databases, activate }) => ({
      primary, bootstrapSha256: hash(bootstrap), activateSha256: hash(activate),
      databases: databases.map(({ install, createDatabase, ...meta }) => ({
        ...meta, createSha256: hash(createDatabase), installSha256: hash(install),
      })),
    }));
    return JSON.stringify({ version: 1, mode, primaries: report }, null, 2) + '\n';
  }
  const [name, phase, service] = rest;
  const plan = plans.find(p => p.primary === name);
  if (!plan) throw new Error(usage);
  if (rest.length === 2 && (phase === 'bootstrap' || phase === 'activate')) return plan[phase];
  const target = plan.databases.find(d => d.service === service);
  if (!target || rest.length !== 3) throw new Error(usage);
  if (phase === 'create') return target.createDatabase;
  if (phase === 'install') return target.install;
  throw new Error(usage);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    process.stdout.write(render(process.argv.slice(2)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
