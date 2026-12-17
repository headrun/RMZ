import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Authority, Input, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/content-and-community';
import { withScope, type Pool } from '@rmz/db-core';
import { createPostgresService, schedulePermission, type ContentOptions } from '../src/index.ts';

type Operation = keyof typeof domain.operations;
const site = { tenant: 'synthetic-company', campus: 'campus-A' };
const key = Buffer.alloc(32, 41);
const rights = Object.values(domain.operations).map(op => op.permission);
function actor(role: string, resource: string): Authority {
  return {
    ...site, role, principal: role + '-person', resource, grantVersion: 4, sessionId: role + '-session',
    grantId: role + '-grant', permissions: [...rights],
  };
}
const editor = actor('content', 'marketing');
const worker = { ...actor('content-scheduler', 'marketing'), permissions: [schedulePermission] };
const outlet = actor('outlet', 'kiosk');
const otherOutlet = actor('outlet', 'bistro');
const reader = actor('employee', 'staff');
const news = { title: 'Meet the artists', content: { kind: 'NEWS', body: 'Visit the atrium' } } as const;
const poll = {
  title: 'Next activity', content: {
    kind: 'POLL' as const, question: {
      questionId: 'q1', prompt: 'Choose', choices: [{ choiceId: 'a', label: 'Music' }, { choiceId: 'b', label: 'Art' }],
    },
  },
};

function oneWinner<T>(results: PromiseSettledResult<T>[], code: string) {
  const success = results.filter(r => r.status === 'fulfilled');
  const failure = results.filter(r => r.status === 'rejected');
  assert.equal(success.length, 1);
  assert.equal(failure.length, 1);
  assert.equal(failure[0].reason.code, code);
  return success[0].value;
}

export async function exercise(initial: Pool, restart: () => Promise<Pool>) {
  let pool = initial;
  const revoked = new Set<string>();
  let verifyUntil = Infinity;
  let proofValid = true;
  const options: ContentOptions = {
    publisherActive: p => p.grantVersion === 4 && !revoked.has(p.grantId),
    referencesAllowed: p => p.tenant === site.tenant && p.campus === site.campus,
    evidence: (_, kind, evidenceId) => ({
      ...site, kind, evidenceId, requester: reader.principal, subjectId: outlet.resource,
      status: proofValid ? 'COLLECTED' : 'CANCELLED',
    }),
    target: (_, kind, id) => ({ ...site, kind, id, recipient: outlet.resource }),
  };
  const connect = () => createPostgresService(options, {
    pool, key, verify: (a, permission) =>
      --verifyUntil >= 0 && !revoked.has(a.grantId) && a.permissions.includes(permission),
  });
  function call<K extends Operation>(authority: Authority, operation: K, input: Input<K>, operationId: string = randomUUID()) {
    return connect().dispatch({
      domain: domain.name, operation, authority, tenant: authority.tenant, campus: authority.campus,
      correlationId: randomUUID(), input, ...(domain.operations[operation].method === 'POST' ? { operationId } : {}),
    }) as Promise<Output<K>>;
  }
  const iso = (offset: number) => new Date(Date.now() + offset).toISOString();
  const live = { startsAt: iso(-60_000), endsAt: iso(3600_000) };
  const command = { draft: news, publicationKey: 'one-per-resource' };
  const keys = [randomUUID(), randomUUID()];
  const race = await Promise.allSettled(keys.map(k => call(editor, 'createPublication', command, k)));
  const created = oneWinner(race, 'CONFLICT');
  const operationId = keys[race.findIndex(r => r.status === 'fulfilled')];
  pool = await restart();
  assert.deepEqual(await call(editor, 'createPublication', command, operationId), created);
  await assert.rejects(call(editor, 'createPublication', { ...command, publicationKey: 'different' }, operationId),
    { code: 'IDEMPOTENCY_CONFLICT' });
  assert.deepEqual((await call(editor, 'getContentOperation', { id: operationId, operation: 'createPublication' })).outcome,
    { status: 'COMMITTED', id: created.id, version: 1 });
  const { id } = created;
  assert.deepEqual((await call(editor, 'previewPublication', { id })).draft, news);
  await assert.rejects(call(reader, 'getPublication', { id }), { code: 'NOT_FOUND' });
  for (const outsider of [{ ...editor, tenant: 'other' }, { ...editor, campus: 'south' }, { ...editor, resource: 'wrong' }]) {
    await assert.rejects(call(outsider, 'previewPublication', { id }), { code: 'NOT_FOUND' });
    assert.deepEqual((await call(outsider, 'getContentOperation', { id: operationId, operation: 'createPublication' })).outcome,
      { status: 'MISSING' });
  }
  const update = { ...news, title: 'Updated' };
  const revised = await call(editor, 'revisePublication', { id, expectedVersion: 1, draft: update });
  const publish = { id, ...live, expectedVersion: revised.version };
  assert.equal(oneWinner(await Promise.allSettled([
    call(editor, 'schedulePublication', publish), call(editor, 'schedulePublication', publish),
  ]), 'VERSION_CONFLICT').state, 'LIVE');
  pool = await restart();
  assert.equal((await call(reader, 'getPublication', { id })).title, 'Updated');
  const snapshot = await call(reader, 'getHome', {});
  assert.deepEqual(snapshot.items.map(row => row.id), [id]);
  assert.equal((await call(reader, 'getHome', {})).snapshot, snapshot.snapshot);
  assert.deepEqual((await call({ ...reader, campus: 'south' }, 'getHome', {})).items, []);
  revoked.add(editor.grantId);
  await assert.rejects(call(editor, 'createPublication', command, operationId), { code: 'FORBIDDEN' });
  revoked.clear();
  const lost = randomUUID();
  verifyUntil = 2; // Deny at the final writer check after the domain write, receipt and outbox.
  await assert.rejects(call(editor, 'withdrawPublication', { id, expectedVersion: 3 }, lost), { code: 'FORBIDDEN' });
  verifyUntil = Infinity;
  assert.equal((await call(reader, 'getPublication', { id })).version, 3);
  assert.equal((await call(editor, 'getContentOperation', { id: lost, operation: 'withdrawPublication' })).outcome.status, 'MISSING');
  const withdrawn = await call(editor, 'withdrawPublication', { id, expectedVersion: 3 }, lost);
  assert.equal(withdrawn.state, 'WITHDRAWN');
  assert.deepEqual(await call(editor, 'withdrawPublication', { id, expectedVersion: 3 }, lost), withdrawn);
  await assert.rejects(call(reader, 'getPublication', { id }), { code: 'NOT_FOUND' });
  await withScope(pool, editor, async db => {
    const events = await db.query('SELECT envelope FROM outbox_events WHERE business_key=$1', [id]);
    assert.equal(events.rowCount, 1);
    assert.deepEqual(events.rows[0].envelope.data, { publicationId: id });
    assert.equal(events.rows[0].envelope.entityversion, 4);
    const receipts = await db.query('SELECT outcome FROM idempotency WHERE operation_id=$1', [lost]);
    assert.ok(receipts.rows[0].outcome.ciphertext);
    const audit = await db.query('SELECT outcome FROM audit WHERE action=$1', [domain.operations.withdrawPublication.permission]);
    assert.equal(audit.rows.filter(r => r.outcome === 'ALLOWED').length, 2);
  });

  const offer = await call(outlet, 'createPublication', {
    publicationKey: 'kiosk-deal',
    draft: { title: 'Afternoon', content: { kind: 'OFFER', sponsor: { kind: 'OUTLET', outletId: 'kiosk' }, terms: 'While open' } },
  });
  await call(outlet, 'schedulePublication', { id: offer.id, ...live, expectedVersion: 1 });
  await assert.rejects(call(otherOutlet, 'previewPublication', { id: offer.id }), { code: 'NOT_FOUND' });
  assert.deepEqual((await call(reader, 'listActiveOffers', { outletId: 'kiosk' })).items.map(row => row.id), [offer.id]);
  const listing = await call(editor, 'createPublication', {
    publicationKey: 'retail', draft: { title: 'Shop', content: {
      kind: 'LISTING', format: 'POP_UP', locationId: 'L1', locationLabel: 'Lobby', outletId: 'kiosk', hours: [live],
    } },
  });
  await call(editor, 'schedulePublication', { id: listing.id, ...live, expectedVersion: 1 });
  assert.equal((await call(outlet, 'listRetailListings', {})).items[0].openNow, true);
  assert.deepEqual((await call(otherOutlet, 'listRetailListings', {})).items, []);
  const survey = await call(editor, 'createPublication', { draft: poll, publicationKey: 'poll' });
  await call(editor, 'schedulePublication', { id: survey.id, expectedVersion: 1, ...live });
  const vote = { id: survey.id, expectedVersion: 2, answers: [{ questionId: 'q1', choiceId: 'a' }] };
  oneWinner(await Promise.allSettled([
    call(reader, 'submitSurveyResponse', vote), call(reader, 'submitSurveyResponse', vote),
  ]), 'CONFLICT');
  const score = { kind: 'OUTLET', evidenceId: 'order-1', score: 4 } as const;
  const ratings = await Promise.allSettled(keys.map(k => call(reader, 'submitRating', score, k)));
  const receipt = oneWinner(ratings, 'CONFLICT');
  const ratingId = keys[ratings.findIndex(r => r.status === 'fulfilled')];
  pool = await restart();
  const summary = await call(editor, 'getSurveyResults', { id: survey.id });
  assert.equal(summary.responses, 1);
  assert.deepEqual(summary.counts.map(row => row.count), [1, 0]);
  assert.deepEqual(await call(reader, 'submitRating', score, ratingId), receipt);
  proofValid = false;
  await assert.rejects(call(reader, 'submitRating', score, ratingId), { code: 'CONFLICT' });
  const target = { kind: 'OUTLET', id: 'kiosk' } as const;
  assert.deepEqual(await call(outlet, 'getRatingSummary', target), { ...target, count: 1, scoreSum: 4 });
  await assert.rejects(call(otherOutlet, 'getRatingSummary', target), { code: 'NOT_FOUND' });
  await assert.rejects(call({ ...outlet, tenant: 'foreign' }, 'getRatingSummary', target), { code: 'NOT_FOUND' });

  const timed = await call(editor, 'createPublication', { draft: news, publicationKey: 'timer' });
  const activation = Date.now() + 800;
  const expiry = activation + 1_400;
  await call(editor, 'schedulePublication', {
    id: timed.id, expectedVersion: 1, startsAt: new Date(activation).toISOString(), endsAt: new Date(expiry).toISOString(),
  });
  const run = (who: Authority = worker, targetSite = site) =>
    connect().run(who, schedulePermission, service => service.runDue(targetSite));
  await assert.rejects(run(worker, { ...site, campus: 'south' }), { code: 'FORBIDDEN' });
  await assert.rejects(run({ ...editor, permissions: [schedulePermission] }), { code: 'FORBIDDEN' });
  pool = await restart();
  await delay(Math.max(0, activation - Date.now() + 25));
  revoked.add(editor.grantId);
  assert.deepEqual((await run()).blocked, [timed.id]);
  await assert.rejects(call(reader, 'getPublication', { id: timed.id }), { code: 'NOT_FOUND' });
  revoked.clear();
  await run({ ...worker, resource: 'elsewhere' });
  await assert.rejects(call(reader, 'getPublication', { id: timed.id }), { code: 'NOT_FOUND' });
  await run();
  assert.equal((await call(reader, 'getPublication', { id: timed.id })).version, 3);
  await delay(Math.max(0, expiry - Date.now() + 25));
  await assert.rejects(call(reader, 'getPublication', { id: timed.id }), { code: 'NOT_FOUND' });
  await Promise.all([run(), run()]);
  pool = await restart();
  await withScope(pool, worker, async db => {
    const rows = await db.query('SELECT state, version FROM content_publications WHERE id=$1', [timed.id]);
    assert.deepEqual(rows.rows, [{ state: 'WITHDRAWN', version: '4' }]);
    const events = await db.query('SELECT envelope FROM outbox_events WHERE business_key=$1', [timed.id]);
    assert.equal(events.rowCount, 1);
    assert.equal(events.rows[0].envelope.subject, timed.id);
  });
}
