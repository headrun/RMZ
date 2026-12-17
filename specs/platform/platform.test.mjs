import assert from 'node:assert/strict';
import { test } from 'node:test';
import plan from './platform.json' with { type: 'json' };

// Independent acceptance criteria from MASTER_PLAN §§4, 17, 21 and 25.
// Compare sorted arrays so duplicate entries cannot hide behind a Set.
const mumbai = 'asia-south1';
const delhi = 'asia-south2';
const placement = {
  'sql-a': ['identity-and-tenancy', 'notifications', 'access-and-safety', 'mobility', 'visitors-and-parcels'],
  'sql-b': ['food-ordering', 'runner-delivery', 'payments-and-finance', 'content-and-community',
    'workplace-services', 'bookings', 'events', 'reporting'],
};
const members = (actual, expected) => assert.deepEqual(actual.toSorted(), expected.toSorted());

function checkTopology({ normal, gateway, web, services, sql, backups, analytics }) {
  assert.equal(gateway, 'api-edge-bff');
  members(web, ['rmz-portal', 'tenant-portal', 'partner-portal', 'visitor']);
  members(sql.primaries, Object.keys(placement));
  assert.equal(services.length, 13);
  for (const [id, owners] of Object.entries(placement)) {
    members(services.filter(s => s.primary === id).map(s => s.name), owners);
  }
  for (const { name, database } of services) {
    assert.equal(database, name.replaceAll('-', '_'));
  }
  assert.equal(new Set(services.map(s => s.database)).size, 13);
  assert.equal(sql.engine, 'POSTGRES_16');
  assert.equal(sql.edition, 'ENTERPRISE');
  assert.equal(sql.privateOnly, true);
  assert.deepEqual(sql.shapePerNode, { vcpu: 4, ramGiB: 16, ssdGiB: 256 });
  assert.deepEqual(sql.perPrimary, {
    writerRegion: mumbai, synchronousStandby: 'another-zone-in-writer-region',
    ordinaryAsyncReplicaRegion: delhi, routineReadTarget: 'writer',
  });

  assert.deepEqual(normal.backendRegions, [mumbai]);
  assert.equal(normal.automaticRegionalFailover, false);
  assert.equal(normal.directPublicIngress, false);
  assert.equal(normal.active.region, mumbai);
  assert.equal(normal.active.readPercent, 100);
  assert.equal(normal.active.writePercent, 100);
  assert.deepEqual(normal.active.redis, { tier: 'STANDARD_HA', gib: 2, positiveAuthority: false });
  const critical = [gateway, 'identity-and-tenancy', 'access-and-safety'];
  const workloads = new Set([gateway, ...web, ...services.map(s => s.name)]);
  for (const name of critical) assert.ok(normal.active.warm.includes(name));
  for (const name of normal.active.warm) assert.ok(workloads.has(name));
  assert.deepEqual(normal.standby, {
    region: delhi, readPercent: 0, writePercent: 0, warm: critical,
    sqlPools: 0, publishers: 0, consumers: 0, jobs: 0, dispatch: false, redis: 'bypass',
  });

  const { enhancedDailyInstances, ...policy } = backups;
  members(enhancedDailyInstances, sql.primaries);
  assert.deepEqual(policy, {
    projectRole: 'recovery', planRegion: mumbai, vaultRegion: delhi,
    retentionDays: 35, continuousPitrDaysInWriterRegion: 7, preChangeMinimumDays: 14,
    objectVersionDays: 30, scheduledLogicalExports: [], scheduledOffloadedExports: [],
  });
  members(analytics.independentSubscriptions, ['native-bigquery', 'rmz-consumer']);
  assert.equal(analytics.sourceReplayDays, 7);
  assert.equal(analytics.continuousDataflowWorkers, 0);
}

test('normal operation has 18 independent revisions, 13 private databases and two protected primaries', () => {
  checkTopology(plan);
});

test('customer, internal, stress and recovery budgets remain distinct', () => {
  const t = plan.proposedTargets;
  assert.equal(t.population, 200_000);
  assert.equal(t.stressMultiplier, 1.5);
  assert.deepEqual(t.p95AtMostMs, { gate: 300, routineRead: 500, order: 1000, booking: 1000 });
  assert.deepEqual(t.p95UnderMs, { redisLookup: 2, analyticsDelivery: 60_000 });
  assert.equal(Math.round(30 * 86400 * (1 - t.monthlyAvailabilityPercent / 100)), 43 * 60 + 12);
  const targets = Object.fromEntries(Object.entries(t.regionalRecoveryMinutes)
    .map(([journey, { rto, rpo }]) => [journey, [rto, rpo]]));
  assert.deepEqual(targets, {
    identityAndAccess: [15, 1], sos: [15, 1], parkingAndVisitors: [30, 5], paymentsAndFinance: [30, 1],
    foodAndBookings: [60, 5], administration: [120, 15], analyticsAndReporting: [480, 1440],
  });
});

for (const [fault, inject] of [
  ['Delhi in a shared backend', p => p.normal.backendRegions.push(delhi)],
  ['automatic regional spillover', p => { p.normal.automaticRegionalFailover = true; }],
  ['a live Delhi consumer', p => { p.normal.standby.consumers = 1; }],
  ['a Delhi connection pool', p => { p.normal.standby.sqlPools = 1; }],
  ['no warm SOS revision', p => p.normal.standby.warm.pop()],
  ['a missing service replaced by a duplicate', p => { p.services[0] = p.services[1]; }],
  ['a shared database', p => { p.services[0].database = p.services[1].database; }],
  ['a third primary', p => p.sql.primaries.push('sql-c')],
  ['standby reads', p => { p.sql.perPrimary.routineReadTarget = 'replica'; }],
  ['a second backup of A instead of B', p => { p.backups.enhancedDailyInstances[1] = 'sql-a'; }],
  ['a scheduled dump', p => p.backups.scheduledLogicalExports.push('pg_dump')],
  ['a scheduled offloaded export', p => p.backups.scheduledOffloadedExports.push('sql-a')],
]) {
  test('rejects ' + fault, () => {
    const changed = structuredClone(plan);
    inject(changed);
    assert.throws(() => checkTopology(changed), assert.AssertionError);
  });
}
