import assert from 'node:assert/strict';
import type { PersistenceOptions } from '../../packages/service-runtime/src/index.ts';
import { createPostgresService, workerPermissions } from '../../services/reporting/src/index.ts';
import { permitsSyntheticInteraction } from '../../tools/headrun/options/community/reports.ts';
import { seedActor, seedVerifier, site } from '../../tools/headrun/options/community/scope.ts';

// Reopen encrypted S13 receipts as the resource-specific publisher. Neither
// destination receives the original credential, grant, operator or client input.
export async function publications(db: Pick<PersistenceOptions, 'pool' | 'key'>,
  rows: { resource_id: string; event_id: string }[]) {
  assert(process.env.RMZ_SYNTHETIC_ANALYTICS === '1' && process.env.NODE_ENV === 'test');
  const events = [];
  for (const resource of new Set(rows.map(row => row.resource_id))) {
    const scope = { ...site, resource };
    const owner = seedActor('reporting-worker', resource, workerPermissions.publish, workerPermissions.reconcile);
    const service = createPostgresService({ maxSnapshotAgeMs: 600_000,
      permitsInteraction: permitsSyntheticInteraction }, { ...db, verify: seedVerifier(owner) });
    const deliveries: import('../../services/reporting/src/analytics.ts').Delivery[] = [];
    for (const row of rows.filter(r => r.resource_id === resource)) {
      const publication = await service.run(owner, workerPermissions.publish,
        tx => tx.readPublication(scope, row.event_id));
      assert.deepEqual(publication.scope, scope);
      assert.equal(publication.event.eventId, row.event_id);
      events.push(publication.event);
      deliveries.push({ scope, eventId: row.event_id, payloadDigest: publication.payloadDigest,
        receivedAt: new Date().toISOString() });
    }
    const window = { start: Date.now() - 600_000, end: Date.now() + 1 };
    for (const sink of ['native-bigquery', 'rmz-consumer'] as const) {
      const compare = (receipts: typeof deliveries) => service.run(owner, workerPermissions.reconcile,
        tx => tx.reconcileInteractions(scope, sink, window, receipts));
      const gap = await compare(deliveries.slice(1));
      assert.deepEqual(gap.missing, [deliveries[0].eventId]);
      const retry = await compare([...deliveries, deliveries[0]]);
      assert.equal(retry.duplicates, 1);
      const correct = await compare(deliveries);
      assert.equal(correct.matched, deliveries.length);
      assert.deepEqual(correct.missing, []);
      assert.deepEqual(correct.conflicts, []);
    }
  }
  return events;
}
