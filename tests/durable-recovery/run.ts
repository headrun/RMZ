import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { domains } from '@rmz/contracts';
import { withDatabase } from '../postgres/harness.ts';
import { checkTools, endpoint, recover } from './cluster.ts';
import { samples, seed, snapshot, verifyKeys } from './probe.ts';
import { claim } from './runner.ts';

const services = domains.map(domain => domain.name);
const file = (name: string) => new URL('../../' + name, import.meta.url);

function manifest() {
  const extensions = services.filter(name => existsSync(file('services/' + name + '/migrations/003.sql')));
  const files = [
    'packages/db-core/migrations/000.sql', 'packages/db-core/migrations/002.sql',
    ...services.map(name => 'specs/services/' + name + '/001.sql'),
    ...extensions.map(name => 'services/' + name + '/migrations/003.sql'),
    'tests/postgres/harness.ts',
  ];
  const hash = createHash('sha256');
  for (const name of files) hash.update(name).update(readFileSync(file(name)));
  return { extensions, digest: hash.digest('hex') };
}

async function main() {
  checkTools();
  const input = manifest();
  assert.equal(services.length, 13);
  assert.equal(new Set(services).size, 13);
  console.log('Migration set', input);
  const totals = { tables: 0, policies: 0, populated: 0, rows: 0, deniedByAcl: 0 };
  let restoredReads = 0;
  for (const service of services) {
    const key = randomBytes(32);
    const probes = samples();
    let socket = '';
    try {
      await withDatabase(service, async (pool, restart) => {
        socket = await endpoint(pool);
        await seed(pool, service, key, probes);
        const job = service === 'runner-delivery' ? await claim(pool, key) : undefined;
        const fresh = await restart();
        const before = await snapshot(fresh, service, probes);
        await verifyKeys(fresh, service, key, probes);
        await recover(fresh, async restored => {
          const after = await snapshot(restored, service, probes);
          assert.deepEqual(after, before, 'Schema, grants, policies or data changed for ' + service);
          await verifyKeys(restored, service, key, probes);
          restoredReads += probes.length;
          if (job) assert.deepEqual(await claim(restored, key, true), job);
        });
        assert.deepEqual(await snapshot(fresh, service, probes), before, 'Source changed');
        for (const field of Object.keys(totals) as (keyof typeof totals)[]) totals[field] += before[field];
        console.log('PASS', service, input.extensions.includes(service) ? '000–003' : '000–002',
          before.tables, 'tables,', before.policies, 'policies,', before.populated, 'populated');
      });
    } finally {
      key.fill(0);
      if (socket) assert.ok(!existsSync(socket), 'Source cleanup incomplete');
    }
  }
  assert.deepEqual(manifest(), input, 'Migrations or harness changed during the run. Repeat on a stable revision.');
  console.log('PostgreSQL 16.14 · 13 restores, Runner replay and cleanup verified.',
    { ...totals, unseeded: totals.tables - totals.populated, restoredReads });
}

void main();
