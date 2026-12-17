import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Input, Output } from '../../packages/contracts/index.ts';
import { createPublisher, type Event } from '../../packages/events/src/index.ts';
import { createPostgresService as createContent } from '../../services/content-and-community/src/index.ts';
import { createPostgresService as createReporting, workerPermissions as permission } from '../../services/reporting/src/index.ts';
import { withDatabases } from '../postgres/harness.ts';
import { analyticsFixture, client, scope } from './analytics-fixtures.ts';

const content = 'content-and-community';
const services = [content, 'reporting'];
const command = () => ({ idempotencyKey: randomUUID() });
type Checkpoint = {
  sink: 'native-bigquery' | 'rmz-consumer'; start: Date; end: Date; expected: number;
  matched: number; duplicates: number; conflicts: number; unexpected: number; version: number;
};

void withDatabases(services, async db => {
  const fixture = analyticsFixture();
  const { verify, worker, editor, relay, native, rmz, clock } = fixture;
  const contentKey = randomBytes(32), reportingKey = randomBytes(32);
  function connect() {
    const posts = createContent({}, { pool: db[content].pool, key: contentKey, verify });
    const proofReads: { ref: Input<'getContentOperation'>; reply: Output<'getContentOperation'> }[] = [];
    let clients: ReturnType<typeof fixture.connect>;
    const reports = createReporting({
      ...fixture.options,
      async readContentOperation(area, ref) {
        assert.deepEqual(area, scope);
        const reply = await clients.author.call('getContentOperation', ref);
        proofReads.push({ ref: structuredClone(ref), reply: structuredClone(reply) });
        return reply;
      },
    }, { pool: db.reporting.pool, key: reportingKey, verify });
    const publisher = createPublisher({ pool: db[content].pool, verify, service: content }, { backoffMs: 1 });
    clients = fixture.connect(posts, reports);
    return { ...clients, proofReads, reports, publisher };
  }
  let app = connect();
  async function restart() {
    await app.close();
    for (const name of services) {
      const previous = db[name].pool;
      assert.notEqual(await db[name].restart(), previous);
      assert.equal(previous.ended, true);
    }
    app = connect();
  }
  const read = (id: string) => app.reports.run(worker, permission.publish, s => s.readPublication(scope, id));
  const consume = (event: Event) => app.reports.run(worker, permission.consume, s => s.consumeEvent(event));
  const reconcile = (target: typeof rmz, window: { start: number; end: number }, receipts = target.receipts) =>
    app.reports.run(worker, permission.reconcile, s => s.reconcileInteractions(scope, target.sink, window, receipts));
  const checkpoints = () => app.reports.run(worker, permission.reconcile, async (_, state) =>
    (await state.client.query<Checkpoint>(`SELECT sink, window_start AS start, window_end AS end,
      expected_unique::int AS expected, matched_unique::int AS matched, duplicates::int, conflicts::int,
      unexpected_unique::int AS unexpected, version::int FROM analytics_checkpoints
      WHERE source='client-interactions' ORDER BY sink`)).rows);
  try {
    const draft = { title: 'Synthetic announcement', content: { kind: 'NEWS', body: 'Synthetic bulletin' } } as const;
    const createKey = command(), scheduleKey = command();
    const created = await app.author.call('createPublication', { draft, publicationKey: randomUUID() }, createKey);
    const { id } = created;
    fixture.bindItem(id);
    const live = await app.author.call('schedulePublication', {
      id, expectedVersion: created.version, startsAt: new Date(clock - 60_000).toISOString(),
      endsAt: new Date(clock + 3600_000).toISOString(),
    }, scheduleKey);
    assert.equal(live.state, 'LIVE');

    const home = await app.reader.call('getHome', {});
    assert.deepEqual(home.items.map(post => post.id), [id]);
    const view: Input<'recordClientInteraction'> = {
      ...client, eventId: randomUUID(), occurredAt: new Date(clock).toISOString(),
      itemId: home.items[0].id, catalogueId: 'content.home.viewed', outcome: 'VIEWED',
    };
    const key = command();
    const record = () => app.reader.call('recordClientInteraction', view, key);
    const [accepted, duplicate] = await Promise.all([record(), app.reader.call('recordClientInteraction', view, command())]);
    assert.equal(accepted.status, 'ACCEPTED');
    assert.deepEqual(accepted, duplicate);
    await assert.rejects(app.reader.call('recordClientInteraction', { ...view, durationMs: 5 }, command()), { code: 'CONFLICT' });
    await assert.rejects(app.reader.call('recordClientInteraction', { ...view, itemId: randomUUID() }, command()), { code: 'FORBIDDEN' });
    const opened = await app.reader.call('getPublication', { id: home.items[0].id });
    assert.equal(opened.title, draft.title);
    const tap: Input<'recordClientInteraction'> = {
      ...client, eventId: randomUUID(), occurredAt: view.occurredAt, itemId: opened.id,
      catalogueId: 'content.detail.opened', outcome: 'SUCCEEDED',
    };
    await app.reader.call('recordClientInteraction', tap, command());

    // The transport sees only the strict interaction, scope and digest, never the article or grant.
    const first = await read(view.eventId);
    const second = await read(tap.eventId);
    assert.deepEqual(first, { scope, event: view, payloadDigest: first.payloadDigest });
    assert.deepEqual(second, { scope, event: tap, payloadDigest: second.payloadDigest });
    assert.equal(await rmz.deliver(first, clock + 100), 'ACK');
    rmz.setAvailable(false);
    await assert.rejects(rmz.deliver(second, clock + 200), /destination unavailable/);
    // Native receives out of order and redelivers the view after an ambiguous acknowledgement.
    await native.deliver(second, clock + 200);
    await native.deliver(first, clock + 300);
    await native.deliver(first, clock + 500);
    const window = { start: clock, end: clock + 60_000 };
    assert.deepEqual(await reconcile(native, window), { sink: native.sink, expected: 2, matched: 2, missing: [],
      conflicts: [], unexpected: [], duplicates: 1, p95Ms: 300 });
    assert.deepEqual(await reconcile(rmz, window), { sink: rmz.sink, expected: 2, matched: 1, missing: [tap.eventId],
      conflicts: [], unexpected: [], duplicates: 0, p95Ms: 100 });
    for (const change of [{ campus: 'other' }, { tenant: 'other' }, { resource: 'other' }]) {
      await assert.rejects(reconcile(rmz, window, [{ ...rmz.receipts[0], scope: { ...scope, ...change } }]),
        { code: 'FORBIDDEN' });
    }
    const before = await checkpoints();
    const base = { start: new Date(window.start), end: new Date(window.end), expected: 2, version: 1, conflicts: 0, unexpected: 0 };
    assert.deepEqual(before, [
      { ...base, sink: native.sink, matched: 2, duplicates: 1 },
      { ...base, sink: rmz.sink, matched: 1, duplicates: 0 },
    ]);

    await restart();
    assert.deepEqual(await record(), accepted);
    assert.deepEqual(await app.reader.call('getClientInteraction', { eventId: view.eventId }), accepted);
    assert.deepEqual(await checkpoints(), before);
    rmz.setAvailable(true);
    // Recover only the missing subscription and event IDs using persisted counts and occurrence bounds.
    const destinations = { 'native-bigquery': native, 'rmz-consumer': rmz };
    for (const row of await checkpoints()) {
      if (row.matched === row.expected) continue;
      const target = destinations[row.sink];
      const bounds = { start: row.start.getTime(), end: row.end.getTime() };
      const pending = await reconcile(target, bounds);
      assert.deepEqual(pending.missing, [tap.eventId]);
      fixture.setConsent(false);
      await assert.rejects(read(pending.missing[0]), { code: 'FORBIDDEN' });
      await assert.rejects(record(), { code: 'FORBIDDEN' });
      await assert.rejects(app.reader.call('recordClientInteraction', { ...view, eventId: randomUUID() }, command()),
        { code: 'FORBIDDEN' });
      assert.equal(target.receipts.length, 1);
      fixture.setConsent(true);
      for (const eventId of pending.missing) await target.deliver(await read(eventId), clock + 45_000);
      assert.deepEqual(await reconcile(target, bounds), { sink: rmz.sink, expected: 2, matched: 2, missing: [],
        conflicts: [], unexpected: [], duplicates: 0, p95Ms: 45_000 });
    }
    assert.equal(native.receipts.length, 3);
    assert.equal(rmz.receipts.length, 2);
    assert.deepEqual(native.interactions, rmz.interactions);
    const selection = fixture.selection(id);
    const report = () => app.author.call('getScopedReport', selection);
    const result = { type: 'CONTENT_ENGAGEMENT', publicationId: id, views: 1, taps: 1, redemptions: 0 };
    assert.equal(await app.reports.refreshSnapshot(worker, editor, selection), 1);
    const snapshot = await report();
    assert.equal(snapshot.freshness, 'CURRENT');
    assert.deepEqual(snapshot.result, result);
    await assert.rejects(app.reader.call('getScopedReport', selection), { code: 'FORBIDDEN' });

    // S09 emits only withdrawal. Version 3 arrives without versions 1 and 2. Preserve this
    // source gap even though every client interaction was matched at both destinations.
    const withdrawKey = command();
    const withdraw = () => app.author.call('withdrawPublication', { id, expectedVersion: live.version }, withdrawKey);
    const withdrawn = await withdraw();
    assert.equal(withdrawn.state, 'WITHDRAWN');
    const attempts: Event[] = [];
    const outcomes: string[] = [];
    async function publish() {
      let failure: unknown;
      const status = await app.publisher.publishNext(relay, async (event, resource) => {
        try {
          assert.equal(resource, scope.resource);
          attempts.push(event);
          outcomes.push(await consume(event));
          await native.business(event);
          await rmz.business(event);
        } catch (error) {
          failure = error;
          throw error;
        }
        if (attempts.length === 1) throw new Error('synthetic ACK lost after durable ingestion');
        return 'ACK';
      });
      if (failure) throw failure;
      return status;
    }
    assert.equal(await publish(), 'RETRY');
    assert.deepEqual(outcomes, ['GAP']);
    const [event] = attempts;
    assert.equal(event.source, '/services/' + content);
    assert.equal(event.subject, id);
    assert.equal(event.causationid, withdrawKey.idempotencyKey);
    assert.equal(event.entityversion, withdrawn.version);
    assert.deepEqual(event.data, { publicationId: id });
    assert.deepEqual(await app.author.call('getScopedReport', selection, { previous: snapshot }),
      { ...snapshot, freshness: 'GAP' });
    await restart();
    assert.deepEqual(await withdraw(), withdrawn);
    assert.deepEqual(await report(), { ...snapshot, freshness: 'GAP' });
    assert.deepEqual((await app.reader.call('getHome', {})).items, []);
    await assert.rejects(app.reader.call('getPublication', { id }), { code: 'NOT_FOUND' });
    assert.equal(await publish(), 'PUBLISHED');
    assert.equal(await publish(), 'IDLE');
    assert.deepEqual(attempts, [event, event]);
    assert.deepEqual(outcomes, ['GAP', 'DUPLICATE']);
    assert.deepEqual(native.changes, new Map([[event.id, event]]));
    assert.deepEqual(rmz.changes, native.changes);
    await assert.rejects(consume({ ...event, tenantid: 'foreign' }), { code: 'FORBIDDEN' });
    await assert.rejects(consume({ ...event, campusid: 'foreign' }), { code: 'FORBIDDEN' });
    await assert.rejects(consume({ ...event, subject: randomUUID() }), { code: 'FORBIDDEN' });
    assert.equal(await app.reports.refreshSnapshot(worker, editor, selection), 2);
    await restart();
    assert.equal(await publish(), 'IDLE');
    assert.deepEqual(await checkpoints(), [before[0], { ...before[1], matched: 2, version: 3 }]);
    const gap = { ...snapshot, version: 2, freshness: 'GAP', result };
    const requestExport = (snapshotVersion: number) => app.author.call('requestReportExport', {
      ...selection, exportId: randomUUID(), snapshotVersion,
    }, command());
    assert.deepEqual(await report(), gap);
    await assert.rejects(requestExport(2), { code: 'CONFLICT' });

    // Never invent create/schedule events. Resolve the two missing versions from
    // S09's original editor-scoped receipts after replacing both service pools.
    const target = {
      source: '/services/content-and-community', subject: id, entityVersion: withdrawn.version, eventId: event.id,
    } as const;
    const createRef = { operation: 'createPublication', id: createKey.idempotencyKey } as const;
    const scheduleRef = { operation: 'schedulePublication', id: scheduleKey.idempotencyKey } as const;
    const proof = [createRef, scheduleRef];
    const repair = (refs = proof) => app.reports.reconcileProjection(worker, target, refs);
    await assert.rejects(app.reports.reconcileProjection({ ...worker, resource: 'other' }, target, proof),
      { code: 'FORBIDDEN' });
    await assert.rejects(app.reports.reconcileProjection(worker, { ...target, eventId: randomUUID() }, proof),
      { code: 'VERSION_CONFLICT' });
    // A caller cannot replace a source lookup with its own claim of a committed receipt.
    const injected = { ...createRef, outcome: { status: 'COMMITTED', id, version: created.version } };
    await assert.rejects(repair([injected, scheduleRef]), { code: 'INVALID_INPUT' });
    assert.equal(app.proofReads.length, 0);
    fixture.setEditorActive(false);
    await assert.rejects(repair(), { code: 'FORBIDDEN' });
    fixture.setEditorActive(true);
    assert.equal(await repair([createRef]), 'GAP');
    assert.equal(await repair([createRef, { ...scheduleRef, id: randomUUID() }]), 'GAP');
    assert.ok(app.proofReads.some(read => read.reply.outcome.status === 'MISSING'));
    const otherKey = command();
    const other = await app.author.call('createPublication', { draft, publicationKey: randomUUID() }, otherKey);
    assert.notEqual(other.id, id);
    await assert.rejects(repair([{ ...createRef, id: otherKey.idempotencyKey }, scheduleRef]), { code: 'FORBIDDEN' });
    assert.ok(app.proofReads.some(({ reply: { outcome } }) => outcome.status === 'COMMITTED' && outcome.id === other.id));
    assert.deepEqual(await report(), gap);
    await assert.rejects(requestExport(2), { code: 'CONFLICT' });

    await restart();
    assert.equal(await repair(), 'APPLIED');
    assert.deepEqual(app.proofReads, [
      { ref: createRef, reply: { outcome: { status: 'COMMITTED', id, version: created.version } } },
      { ref: scheduleRef, reply: { outcome: { status: 'COMMITTED', id, version: live.version } } },
    ]);
    await restart();
    assert.equal(await repair(), 'APPLIED');
    assert.equal(await consume(event), 'DUPLICATE');
    const history = await app.reports.run(worker, permission.reconcile, async (_, state) =>
      (await state.client.query(`SELECT entity_version::int AS version, event_id AS id FROM reporting_event_versions
        WHERE source=$1 AND subject_id=$2 ORDER BY entity_version`, [target.source, id])).rows);
    assert.deepEqual(history, [{ version: withdrawn.version, id: event.id }]);
    await assert.rejects(app.reports.refreshSnapshot(worker, editor, selection), { code: 'CONFLICT' });
    assert.deepEqual(await report(), gap);
    await assert.rejects(requestExport(2), { code: 'CONFLICT' });
    // Rebuilding the curated view is a separate step from repairing the producer cursor.
    fixture.refreshWarehouse();
    assert.equal(await app.reports.refreshSnapshot(worker, editor, selection), 3);
    await restart();
    const fresh = await report();
    assert.deepEqual(fresh, { ...snapshot, version: 3, asOf: new Date(clock + 1000).toISOString() });
    await assert.rejects(requestExport(2), { code: 'VERSION_CONFLICT' });
    const queued = await requestExport(fresh.version);
    assert.equal(queued.state.status, 'QUEUED');
    const { exportId } = queued;
    await app.reports.run(worker, permission.process, s => s.processExport({ ...scope, exportId }));
    await restart();
    assert.equal((await app.author.call('getReportExport', { exportId })).state.status, 'READY');
    assert.equal(await publish(), 'IDLE');
    assert.deepEqual((await app.reader.call('getHome', {})).items, []);
    assert.deepEqual(await checkpoints(), [before[0], { ...before[1], matched: 2, version: 3 }]);
  } finally {
    await app.close();
  }
  console.log('PASS private PostgreSQL 16 · content analytics · two synthetic sinks, replay, checkpoint and receipt-verified gap recovery');
});
