import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { domain } from '@rmz/contracts/reporting';
import type { Authority, Output } from '@rmz/contracts';
import type { Pool } from '@rmz/db-core';
import { createPostgresService, workerPermissions as permissions } from '../src/index.ts';
import { actor, benefits, benefitsInput, benefitView, claim, event, initial, ref, request, scope, selection, start } from './fixtures.ts';

export async function exercise(pool: Pool, restart: () => Promise<Pool>) {
  const worker = {
    ...actor, role: 'reporting-worker', principal: 'worker', grantId: 'worker-grant',
    sessionId: 'worker-session', permissions: Object.values(permissions),
  };
  const key = randomBytes(32);
  let now = start;
  let permitted = true, consent = true, active = true;
  let warehouseReads = 0;
  const report = structuredClone(initial);
  const make = (pool: Pool) => createPostgresService({
    now: () => now, maxSnapshotAgeMs: 30 * 60_000, maximumBytesBilled: 1024,
    canAccessReport: async owner => permitted && owner.resource === scope.resource && owner.grantId === actor.grantId,
    permitsInteraction: async (owner, input) => consent && owner.principal === actor.principal && input.catalogueId === event.catalogueId,
    ownsEvent: async (location, item) => location.resource === scope.resource &&
      (item.subject === 'booking1' || (item.type === 'content.withdrawn' && item.subject === 'article')),
    readContentOperation: async (location, ref) => {
      assert.deepEqual(location, scope);
      if (ref.id === 'pending') return { outcome: { status: 'PENDING' } };
      return { outcome: { status: 'COMMITTED', id: ref.id === 'foreign' ? 'foreign' : 'article',
        version: ref.id === 'draft' ? 1 : 2 } };
    },
    bigQuery: {
      readOutletBenefits: async () => ({ ...benefitView, version: report.version }),
      read: async () => {
        warehouseReads++;
        return { ...scope, role: 'outlet', report, bytesProcessed: 10 };
      },
    },
  }, { pool, key, verify: (grant, permission) => (grant.role === worker.role || active) && grant.permissions.includes(permission) });
  let db = make(pool);
  const cold = async () => { db = make(await restart()); };
  const call = async <K extends keyof typeof domain.operations>(
    operation: K, input: Record<string, unknown>, operationId: string = randomUUID(), authority: Authority = actor,
  ) => await db.dispatch({ operation, domain: domain.name, tenant: authority.tenant, campus: authority.campus,
    authority, input, operationId, correlationId: randomUUID() }) as Output<K>;
  const status = (exportId = ref.exportId, user = actor) => call('getReportExport', { exportId }, undefined, user);
  const process = (exportId = ref.exportId) => db.run(worker, permissions.process,
    tx => tx.processExport({ ...scope, exportId }));
  const inspect = async <T extends Record<string, unknown>>(sql: string) =>
    db.run(worker, permissions.reconcile, async (_, state) => (await state.client.query<T>(sql)).rows);

  await assert.rejects(call('getScopedReport', selection), { code: 'UNAVAILABLE' });
  await assert.rejects(db.refreshSnapshot({ ...worker, resource: 'other' }, actor, selection), { code: 'FORBIDDEN' });
  await assert.rejects(db.refreshSnapshot(worker, { ...actor, permissions: [] }, selection), { code: 'FORBIDDEN' });
  active = false;
  await assert.rejects(db.refreshSnapshot(worker, actor, selection), { code: 'FORBIDDEN' });
  active = true;
  assert.equal(warehouseReads, 0);
  assert.equal(await db.refreshSnapshot(worker, actor, selection), 11);
  assert.equal(await db.refreshSnapshot(worker, actor, selection), 11);
  assert.deepEqual(await call('getScopedReport', selection), initial);
  const createKey = randomUUID();
  const create = () => call('requestReportExport', request, createKey);
  const queued = await create();
  assert.equal(queued.state.status, 'QUEUED');
  await cold();
  assert.deepEqual(await status(), queued);
  assert.deepEqual(await call('getOutletBenefits', benefitsInput), benefits);
  await assert.rejects(call('getOutletBenefits', { ...benefitsInput, id: 'foreign' }), { code: 'FORBIDDEN' });
  await assert.rejects(call('getOutletBenefits', { ...benefitsInput, snapshotVersion: 1 }), { code: 'VERSION_CONFLICT' });
  assert.deepEqual(await create(), queued);
  await assert.rejects(call('requestReportExport', { ...request, snapshotVersion: 3 }, createKey), { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(call('requestReportExport', request), { code: 'CONFLICT' });
  await assert.rejects(db.run({ ...worker, role: 'employee' }, permissions.process, tx => tx.processExport(ref)),
    { code: 'FORBIDDEN' });
  await Promise.all([process(), process()]);
  assert.equal(warehouseReads, 2);
  await cold();
  assert.equal((await status()).state.status, 'READY');
  const keys = [randomUUID(), randomUUID()];
  const claims = await Promise.allSettled(keys.map(k => call('claimReportDownload', claim, k)));
  assert.equal(claims.filter(r => r.status === 'fulfilled').length, 1);
  const first = claims.findIndex(r => r.status === 'fulfilled');
  const claimed = await call('claimReportDownload', claim, keys[first]);
  const file = { exportId: ref.exportId, downloadId: claimed.downloadId };
  await cold();
  const stored = await inspect<{ download_id: string; object_ref: string }>('SELECT download_id,object_ref FROM report_exports');
  assert.notEqual(stored[0].download_id, claimed.downloadId);
  assert.ok(!stored[0].object_ref.includes('salesPaise'));
  for (const other of [{ tenant: 'foreign' }, { campus: 'foreign' }, { principal: 'foreign' }, { resource: 'r2' },
    { shiftId: 'other' }, { grantId: 'other' }, { grantVersion: 8 }, { role: 'organiser' }]) {
    await assert.rejects(status(ref.exportId, { ...actor, ...other }), { code: 'NOT_FOUND' });
    await assert.rejects(call('downloadReportExport', file, undefined, { ...actor, ...other }), { code: 'NOT_FOUND' });
  }
  active = false;
  await assert.rejects(create(), { code: 'FORBIDDEN' });
  active = true;
  permitted = false;
  await assert.rejects(create(), { code: 'FORBIDDEN' });
  await assert.rejects(call('downloadReportExport', file), { code: 'FORBIDDEN' });
  permitted = true;
  const downloads = await Promise.allSettled([call('downloadReportExport', file), call('downloadReportExport', file)]);
  assert.equal(downloads.filter(r => r.status === 'fulfilled' && r.value.csv.includes('22000')).length, 1);
  await cold();
  assert.equal((await status()).state.status, 'ACCESSED');
  await assert.rejects(call('claimReportDownload', claim, keys[first]), { code: 'EXPIRED' });
  await assert.rejects(call('downloadReportExport', file), { code: 'EXPIRED' });
  assert.deepEqual(await inspect('SELECT object_ref,download_id FROM report_exports'), [{ object_ref: null, download_id: null }]);

  for (const exportId of ['expire', 'blocked']) {
    await call('requestReportExport', { ...request, exportId });
    permitted = exportId !== 'blocked';
    await process(exportId);
  }
  permitted = true;
  assert.equal((await status('blocked')).state.status, 'EXPIRED');
  now += 15 * 60_000;
  assert.equal(await db.run(worker, permissions.expire, tx => tx.sweepExpiredExports()), 1);
  assert.equal((await status('expire')).state.status, 'EXPIRED');

  const eventKey = randomUUID();
  const record = () => call('recordClientInteraction', event, eventKey);
  const [receipt, again] = await Promise.all([record(), call('recordClientInteraction', event)]);
  assert.deepEqual(receipt, again);
  await cold();
  assert.deepEqual(await record(), receipt);
  assert.deepEqual(await call('getClientInteraction', { eventId: event.eventId }), receipt);
  await assert.rejects(call('recordClientInteraction', { ...event, durationMs: 50 }), { code: 'CONFLICT' });
  const publication = () => db.run(worker, permissions.publish, tx => tx.readPublication(scope, event.eventId));
  const data = await publication();
  assert.deepEqual(data.event, event);
  assert.ok(!JSON.stringify(data).includes(actor.grantId));
  const receiptRow = await inspect<{encrypted_event: string}>('SELECT encrypted_event FROM interaction_receipts');
  assert.equal(receiptRow.length, 1);
  assert.ok(!receiptRow[0].encrypted_event.includes(event.catalogueId));
  consent = false;
  await assert.rejects(record(), { code: 'FORBIDDEN' });
  await assert.rejects(publication(), { code: 'FORBIDDEN' });
  consent = true;
  const delivery = { scope, eventId: event.eventId, payloadDigest: data.payloadDigest, receivedAt: new Date(now).toISOString() };
  const reconcile = (sink: 'native-bigquery' | 'rmz-consumer', delivered: boolean) =>
    db.run(worker, permissions.reconcile, tx => tx.reconcileInteractions(scope, sink, { start, end: now }, delivered ? [delivery, delivery] : []));
  assert.deepEqual((await reconcile('native-bigquery', false)).missing, [event.eventId]);
  assert.equal((await reconcile('rmz-consumer', true)).duplicates, 1);
  await cold();
  assert.equal((await reconcile('native-bigquery', true)).matched, 1);
  assert.deepEqual(await inspect('SELECT sink, version::int AS version FROM analytics_checkpoints ORDER BY sink'),
    [{ sink: 'native-bigquery', version: 2 }, { sink: 'rmz-consumer', version: 1 }]);
  const perRelease = (release: string) =>
    db.run(worker, permissions.reconcile, tx => tx.reconcileInteractions(
      scope, 'native-bigquery', { start, end: now, catalogue: { ...event, release } }, [delivery]));
  assert.equal((await perRelease(event.release)).matched, 1);
  assert.equal((await perRelease('other')).expected, 0);
  assert.equal((await inspect('SELECT source FROM analytics_checkpoints')).length, 4);

  const business = {
    specversion: '1.0', source: '/services/bookings', type: 'booking.confirmed', subject: 'booking1',
    time: new Date(start).toISOString(), datacontenttype: 'application/json', tenantid: scope.tenant,
    campusid: scope.campus, correlationid: 'trace', causationid: 'prior', schemaversion: '1.0.0',
    data: { bookingId: 'booking1', obligationId: 'obligation1' }, id: 'notice2', entityversion: 2,
  };
  const consume = (value: unknown) => db.run(worker, permissions.consume, tx => tx.consumeEvent(value));
  await assert.rejects(consume({ ...business, tenantid: 'another' }), { code: 'FORBIDDEN' });
  await assert.rejects(consume({ ...business, subject: 'another' }), { code: 'FORBIDDEN' });
  await assert.rejects(consume({ ...business, data: { private: 'forbidden' } }), { code: 'INVALID_INPUT' });
  assert.equal(await consume(business), 'GAP');
  await cold();
  assert.equal((await call('getScopedReport', selection)).freshness, 'GAP');
  await assert.rejects(call('getOutletBenefits', benefitsInput), { code: 'CONFLICT' });
  await assert.rejects(call('requestReportExport', { ...request, exportId: 'pending-gap' }), { code: 'CONFLICT' });
  assert.equal(await consume(business), 'DUPLICATE');
  assert.equal(await consume({ ...business, id: 'notice1', entityversion: 1 }), 'APPLIED');
  assert.deepEqual(await call('getScopedReport', selection), initial);
  const target = { source: '/services/content-and-community', subject: 'article', eventId: 'withdrawn', entityVersion: 3 };
  const withdrawal = { ...business, type: 'content.withdrawn', source: target.source, subject: target.subject,
    id: target.eventId, entityversion: target.entityVersion, data: { publicationId: target.subject } };
  const refs = [{ operation: 'createPublication', id: 'draft' }, { operation: 'schedulePublication', id: 'publication' }] as const;
  assert.equal(await consume(withdrawal), 'GAP');
  await assert.rejects(db.reconcileProjection(worker, { ...target, entityVersion: 4 }, refs), { code: 'VERSION_CONFLICT' });
  assert.equal(await db.reconcileProjection(worker, target, refs.slice(0, 1)), 'GAP');
  assert.equal(await db.reconcileProjection(worker, target, [refs[0], { ...refs[1], id: 'pending' }]), 'GAP');
  await assert.rejects(db.reconcileProjection(worker, target, [refs[0], { ...refs[1], id: 'foreign' }]), { code: 'FORBIDDEN' });
  assert.equal((await call('getScopedReport', selection)).freshness, 'GAP');
  assert.deepEqual(await Promise.all([db.reconcileProjection(worker, target, refs), db.reconcileProjection(worker, target, refs)]),
    ['APPLIED', 'APPLIED']);
  await cold();
  assert.equal(await db.reconcileProjection(worker, target, refs), 'APPLIED');
  assert.equal((await call('getScopedReport', selection)).freshness, 'GAP');
  await assert.rejects(db.refreshSnapshot(worker, actor, selection), { code: 'CONFLICT' });
  report.version++;
  await db.refreshSnapshot(worker, actor, selection);
  assert.deepEqual(await call('getScopedReport', selection), report);
  assert.deepEqual(await inspect("SELECT verified_prefix::int,seen_versions::int FROM reporting_projections WHERE subject_id='article'"),
    [{ verified_prefix: 2, seen_versions: 1 }]);
  now += 15 * 60_000;
  assert.equal((await call('getScopedReport', selection)).freshness, 'DELAYED');
  await assert.rejects(call('getOutletBenefits', { ...benefitsInput, snapshotVersion: report.version }), { code: 'CONFLICT' });
  await assert.rejects(call('requestReportExport', { ...request, exportId: 'over-age', snapshotVersion: report.version }), { code: 'CONFLICT' });
  assert.equal(await consume({ ...business, data: { ...business.data, obligationId: 'changed' } }), 'QUARANTINED');
  assert.deepEqual(await inspect("SELECT entity_version::int AS watermark, state FROM reporting_projections WHERE subject_id='booking1'"),
    [{ watermark: 2, state: 'QUARANTINED' }]);
  report.version++;
  await db.refreshSnapshot(worker, actor, selection);
  assert.equal((await call('getScopedReport', selection)).freshness, 'GAP');
  await assert.rejects(call('getOutletBenefits', { ...benefitsInput, snapshotVersion: report.version }), { code: 'CONFLICT' });
  await assert.rejects(call('requestReportExport', { ...request, exportId: 'gap', snapshotVersion: report.version }), { code: 'CONFLICT' });
}
