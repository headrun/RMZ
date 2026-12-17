// Run each database exercise in a fresh Node process. Individual scripts build
// private PostgreSQL clusters. Do not pass the user's PG* connection defaults.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { globSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('../../', import.meta.url));
const checks = [
  'packages/db-core/tests/postgres.integration.ts',
  'packages/db-core/tests/provision.integration.ts',
  'packages/events/tests/postgres.integration.ts',
  'packages/service-runtime/tests/postgres.integration.ts',
  'services/identity-and-tenancy/tests/postgres.integration.ts',
  'services/visitors-and-parcels/tests/postgres.integration.ts',
  'services/notifications/tests/postgres.integration.ts',
  'tests/postgres/run.ts',
  'tests/journeys/visitor-durable.integration.ts',
  'tests/journeys/visitor-restart.integration.ts',
  'tests/journeys/access-restart.integration.ts',
  'tests/integration/booking-restart.integration.ts',
  'tests/integration/employee-booking.integration.ts',
  'tests/integration/guest-claim.integration.ts',
  'tests/integration/guest-order.integration.ts',
  'tests/integration/guest-parking.integration.ts',
  'tests/integration/commerce-restart.integration.ts',
  'tests/integration/admission-restart.integration.ts',
  'tests/integration/parking-restart.integration.ts',
  'tests/integration/analytics-restart.integration.ts',
  'tests/migration/identity-restart.integration.ts',
  'tests/platform/boot.integration.ts',
  'tests/recovery/validate.mjs',
  'tests/durable-recovery/run.ts',
];
const all = new Set([...checks, ...globSync('tests/**/*.integration.ts', { cwd: root }).sort()]);
if (process.getuid?.() === 0) throw new Error('Use a non-root local test account');
const bin = process.env.PG16_BIN ?? process.env.RMZ_PG_BIN;
const env = {
  PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC', NODE_ENV: 'test', CI: '1',
  ...(bin ? { PG16_BIN: bin, RMZ_PG_BIN: bin } : {}),
};
let failures = 0;
for (const file of all) {
  if (!existsSync(resolve(root, file))) throw new Error('Missing required database exercise ' + file);
  console.log('\n[postgres] ' + file);
  // Suites own the lifecycle of their local servers. Let them close sockets and
  // remove their temporary data on assertions and database errors.
  const child = spawnSync(process.execPath, file.endsWith('.ts') ? ['--import', 'tsx', file] : [file],
    { cwd: root, stdio: 'inherit', env });
  if (child.error || child.status !== 0) {
    failures++;
    console.error('Failed ' + file + ' (' + (child.error?.message ?? child.signal ?? child.status) + ')');
  }
}
if (failures) throw new Error(failures + ' database suites failed');
console.log('PASS ' + all.size + ' isolated database suites');
